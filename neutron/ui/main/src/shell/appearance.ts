/**
 * Appearance in the web layer (CAP-19, AD-18). The host owns it: it is stored
 * in settings, applied to the main window by the host's initialization script
 * (same mapping as `settings.rs` `appearance_attrs`), and applied again here
 * from `settings.get` so a change takes effect on the next frame. Components
 * read tokens only; this module just sets the `data-*` attributes on <html>
 * that `ui/tokens/gallery.css` and `ui/motion` key off.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CommandError,
  type CommandRequest,
  type Settings,
} from "@neutron/contracts/lite";
import type { ShellHost } from "../host.js";
import type { Density } from "./rows.js";
import { textStep, type TextStep } from "./textSteps.js";

export type Theme = "light" | "dark" | "system";
export type MotionPreference = "system" | "reduced";
export type SettingsPatch = CommandRequest<"settings.update">["patch"];

export interface ResolvedAppearance {
  textStep: TextStep;
  density: Density;
  theme: Theme;
  motion: MotionPreference;
  /**
   * Stable draws Mur only, and Mur wears Gallery: a stored Instrument skin
   * (beta's Tally) stays in settings but is not painted (`settings.rs`).
   */
  skin: "gallery";
}

/** A missing field is the design default: step M, comfortable, light, Gallery, motion follows the OS. */
export function resolveAppearance(
  settings: Pick<Settings, "appearance" | "motion"> | null,
): ResolvedAppearance {
  const a = settings?.appearance;
  return {
    textStep: textStep(a?.textStep),
    density: a?.density ?? "comfortable",
    theme: a?.theme ?? "light",
    motion: settings?.motion ?? "system",
    skin: "gallery",
  };
}

/** Sets only what changed, so unchanged attributes cause no style or observer work. */
export function applyAppearance(
  root: HTMLElement,
  r: ResolvedAppearance,
): void {
  const want = {
    textStep: r.textStep.attr,
    density: r.density,
    theme: r.theme,
    skin: r.skin,
    motion: r.motion,
  };
  for (const [key, value] of Object.entries(want)) {
    if (root.dataset[key] !== value) root.dataset[key] = value;
  }
}

export interface SettingsStore {
  /** The settings document; null until the first `settings.get` lands. */
  settings: Settings | null;
  /**
   * Applies the patch to `settings` at once, then persists it with
   * `settings.update {rev, patch}`. Writes go one at a time, each with the
   * latest rev; a stale rev re-reads and retries once. If the host refuses,
   * `onError` hears about it and `settings` goes back to the host's copy.
   */
  update: (patch: SettingsPatch) => Promise<void>;
}

type Source = Pick<ShellHost, "invoke" | "onSettingsChanged">;

const isStale = (e: unknown): boolean =>
  e instanceof CommandError && e.error.class === "stale_proposal";

export function useSettings(
  host: Source,
  onError?: (kind: "read" | "write", e: unknown) => void,
): SettingsStore {
  const [settings, setSettings] = useState<Settings | null>(null);
  // Monotonic highest rev observed from the host (-1 before the first read).
  const revRef = useRef(-1);
  // Highest rev announced by `settings.changed` while local writes were in flight.
  const deferredRevRef = useRef(-1);
  const hostRef = useRef(host);
  if (hostRef.current !== host) {
    hostRef.current = host;
    revRef.current = -1;
    deferredRevRef.current = -1;
  }
  // Writes queued or in flight. While any exist, a read must not overwrite
  // the optimistic copy; the last write to land sets the host's truth.
  const pending = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const fail = useRef(onError);
  fail.current = onError;
  const alive = useRef(true);

  const read = useCallback(async () => {
    const s = await host.invoke("settings.get", {});
    if (!alive.current || s.rev < revRef.current) return null;
    revRef.current = s.rev;
    if (pending.current === 0) setSettings(s);
    return s;
  }, [host]);

  // Initial read, then re-read when something else moved the rev
  // (`hotkey.rebind`, carry-over, another window).
  useEffect(() => {
    alive.current = true;
    const reread = () => {
      read().catch((e: unknown) => {
        if (alive.current) fail.current?.("read", e);
      });
    };
    reread();
    const stop = host.onSettingsChanged(({ rev: r }) => {
      if (r <= revRef.current) return;
      if (pending.current > 0) {
        if (r > deferredRevRef.current) deferredRevRef.current = r;
        return;
      }
      reread();
    });
    return () => {
      alive.current = false;
      stop();
    };
  }, [host, read]);

  const update = useCallback(
    (patch: SettingsPatch): Promise<void> => {
      // Only appearance, motion, Mur's look and the color names (Wave 2: a
      // rename shows everywhere as it is typed) are applied ahead of the host;
      // anything else in a patch shows up through the re-read on
      // `settings.changed`.
      setSettings(
        (s) =>
          s && {
            ...s,
            appearance: { ...s.appearance, ...patch.appearance },
            ...(patch.motion && { motion: patch.motion }),
            ...(patch.murLook && { murLook: patch.murLook }),
            ...(patch.colorNames && {
              colorNames: { ...s.colorNames, ...patch.colorNames },
            }),
          },
      );
      pending.current += 1;
      const write = async () => {
        let failed = false;
        try {
          const send = (r: number) =>
            host.invoke("settings.update", { rev: r, patch });
          let saved: Settings;
          try {
            saved = await send(Math.max(0, revRef.current));
          } catch (e) {
            if (!isStale(e)) throw e;
            const fresh = await host.invoke("settings.get", {});
            if (fresh.rev > revRef.current) revRef.current = fresh.rev;
            saved = await send(fresh.rev);
          }
          if (saved.rev >= revRef.current) {
            revRef.current = saved.rev;
            if (alive.current && pending.current === 1) setSettings(saved);
          }
        } catch (e) {
          failed = true;
          if (alive.current) fail.current?.("write", e);
        } finally {
          pending.current -= 1;
        }
        if (pending.current === 0) {
          const wantRev = deferredRevRef.current;
          deferredRevRef.current = -1;
          if (failed) {
            await read().catch(() => {});
          } else if (wantRev > revRef.current) {
            await read().catch((e: unknown) => {
              if (alive.current) fail.current?.("read", e);
            });
          }
        }
      };
      chain.current = chain.current.then(write);
      return chain.current;
    },
    [host, read],
  );

  return { settings, update };
}
