/**
 * The signed-feed updater as a hook (task 17, CAP-18), feeding Settings →
 * General. It was the update banner: the logic is the same, the surface is
 * not. An update shows as a tray row and a dot on the Settings button, never
 * as a banner over the work (EXPERIENCE.md Updates).
 *
 * It reads `update.status` once and again on every `update.*` event, and
 * drives the consent flow:
 *
 * - `check` only checks; it never downloads on its own;
 * - `download` is the consent to fetch (verify-before-stage); `later` snoozes
 *   the offer for 24 h (host side);
 * - `restart` applies a staged update. It never runs without the user's click,
 *   and it flushes the editor's autosave first: the host flushes settings, but
 *   note text younger than the autosave debounce lives in the renderer, so a
 *   restart must never drop keystrokes. A soft `update_busy` refusal
 *   (`applied: false` + `deferredReason`) is reported and the status is read
 *   again in 30 s, so the pane can offer it once the app is idle.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CommandValue } from "@neutron/contracts";
import type { MainHost, UpdateEvent } from "../host.js";

export type UpdateStatus = CommandValue<"update.status">;

/** How long a refused restart waits before the status is read again. */
const REPOLL_MS = 30_000;

export const UNHEALTHY_UPDATE_NOTE =
  "The new version reported a problem. You can roll back to the one before it.";

export interface UseUpdate {
  /** The host's status; null until the first read (or when the host can't be reached). */
  status: UpdateStatus | null;
  /** Download progress, 0 to 1, from `update.progress`; null when none is running. */
  progress: number | null;
  /** A command is in flight. */
  busy: boolean;
  /** Why the last command didn't finish, or what needs a look (an unhealthy update). */
  note: string | null;
  /** The update that just applied reported a problem: rollback is the next step. */
  unhealthy: boolean;
  check: () => Promise<void>;
  download: () => Promise<void>;
  later: () => Promise<void>;
  restart: () => Promise<void>;
  rollback: () => Promise<void>;
}

export interface UseUpdateOptions {
  /**
   * Already-lifted `UseUpdate` state owned by an ancestor (e.g. `MainRootV2`).
   * When provided, `useUpdate` returns it without opening a second
   * `onUpdateEvent` subscription or issuing a duplicate `update.status`.
   */
  lifted?: UseUpdate | undefined;
  /**
   * Set to `false` when an ancestor owns `host.onUpdateEvent` and forwards
   * events via `event`. Defaults to `true`.
   */
  subscribe?: boolean | undefined;
  /** Latest lifted `UpdateEvent` forwarded from an ancestor subscription. */
  event?: UpdateEvent | null | undefined;
  /** Preserve an unhealthy `update.applied` notification observed before mount. */
  initialUnhealthy?: boolean | undefined;
}

export function useUpdate(
  host: Pick<MainHost, "invoke" | "onUpdateEvent">,
  /** Saves what is typed before a restart. */
  flushEditor?: () => Promise<void>,
  options?: UseUpdateOptions,
): UseUpdate {
  const lifted = options?.lifted;
  const subscribe = options?.subscribe ?? true;
  const forwardedEvent = options?.event;

  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(
    options?.initialUnhealthy ? UNHEALTHY_UPDATE_NOTE : null,
  );
  const [unhealthy, setUnhealthy] = useState<boolean>(
    Boolean(options?.initialUnhealthy),
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const flush = useRef(flushEditor);
  flush.current = flushEditor;

  const refresh = useCallback(async () => {
    try {
      const s = await host.invoke("update.status", {});
      if (alive.current) setStatus(s);
    } catch {
      // Host unreachable: keep what we have; the next event will wake us.
    }
  }, [host]);

  const handleEvent = useCallback(
    (event: UpdateEvent) => {
      if (event.name === "update.progress") {
        // Update progress locally without flooding `update.status` IPCs.
        setProgress(event.payload.progress);
        setStatus((prev) =>
          prev === null || prev.state === "downloading"
            ? prev
            : {
                ...prev,
                state: "downloading",
                latestVersion: event.payload.version,
              },
        );
        return;
      }
      setProgress(null);
      if (event.name === "update.applied" && !event.payload.healthy) {
        setUnhealthy(true);
        setNote(UNHEALTHY_UPDATE_NOTE);
      }
      void refresh();
    },
    [refresh],
  );

  useEffect(() => {
    alive.current = true;
    if (lifted !== undefined) {
      return () => {
        alive.current = false;
      };
    }
    void refresh();
    const stop = subscribe ? host.onUpdateEvent(handleEvent) : undefined;
    return () => {
      alive.current = false;
      stop?.();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [host, refresh, handleEvent, lifted, subscribe]);

  const lastForwardedRef = useRef<UpdateEvent | null | undefined>(undefined);
  useEffect(() => {
    if (lifted !== undefined || !forwardedEvent) return;
    if (forwardedEvent === lastForwardedRef.current) return;
    lastForwardedRef.current = forwardedEvent;
    handleEvent(forwardedEvent);
  }, [lifted, forwardedEvent, handleEvent]);

  const run = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      setNote(null);
      setUnhealthy(false);
      try {
        await fn();
      } catch (e) {
        if (alive.current) {
          setNote(e instanceof Error ? e.message : "Update command failed.");
        }
      } finally {
        if (alive.current) setBusy(false);
        await refresh();
      }
    },
    [refresh],
  );

  const check = useCallback(
    () =>
      run(async () => {
        const s = await host.invoke("update.check", {});
        if (alive.current) setStatus(s);
      }),
    [host, run],
  );

  const download = useCallback(
    () =>
      run(async () => {
        await host.invoke("update.download", {});
      }),
    [host, run],
  );

  const later = useCallback(
    () =>
      run(async () => {
        await host.invoke("update.defer", {});
      }),
    [host, run],
  );

  const rollback = useCallback(
    () =>
      run(async () => {
        await host.invoke("update.rollback", {});
      }),
    [host, run],
  );

  const restart = useCallback(
    () =>
      run(async () => {
        await flush.current?.();
        const result = await host.invoke("update.apply", {});
        if (!result.applied && alive.current) {
          setNote(
            result.deferredReason ??
              "Spark is busy right now. Restart once it's idle.",
          );
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            void refresh();
          }, REPOLL_MS);
        }
      }),
    [host, run, refresh],
  );

  if (lifted !== undefined) return lifted;

  return {
    status,
    progress,
    busy,
    note,
    unhealthy,
    check,
    download,
    later,
    restart,
    rollback,
  };
}
