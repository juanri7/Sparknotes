/** capture.html entry — the F2 hot path. Imports ONLY the tiny capture view. */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { CaptureRoot } from "@neutron/ui-capture";
import type { CaptureHost } from "@neutron/ui-capture";
import {
  captureToEventChannel,
  createCaptureInvoke,
  summonOf,
} from "./capture-transport.js";

/**
 * Minimal capture transport: mirrors what `createIpcClient` does on the
 * wire (handler-name mapping, versioned envelope under `{ args }`, and
 * unwrapping the `{ ok, value | error }` result, which throws on failure)
 * without response validation — `validateResponses` is a dev-only concern.
 * The pure protocol pieces live in `capture-transport.ts` (zero runtime
 * deps, drift-guarded by `capture-transport.test.ts`); the contract
 * package stays the source of truth.
 */
const captureInvoke = createCaptureInvoke((command, args) =>
  invoke(command, args),
);

/** Subscribe to a host event; returns unsubscribe (safe before `listen` settles). */
function subscribe(name: string, handler: (payload: unknown) => void) {
  let unlisten: (() => void) | undefined;
  let cancelled = false;
  listen(captureToEventChannel(name), (event) => {
    handler(event.payload);
  }).then(
    (stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    },
    (err: unknown) => {
      console.error(`listen ${name} failed`, err);
    },
  );
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

interface BenchWindow {
  __NEUTRON_BENCH__?: unknown;
  location?: { search?: string };
}

/**
 * True only when benchmarking is explicitly enabled for this webview:
 * - `window.__NEUTRON_BENCH__ === true` (host init flag / test override),
 * - `VITE_BENCH_MARKERS=1` build-time flag, or
 * - `?bench` query parameter on `capture.html`.
 *
 * Production runs without these flags skip bench marking synchronously.
 */
export function isBenchEnabled(
  win: BenchWindow | undefined = typeof window !== "undefined"
    ? window
    : undefined,
  env: Record<string, unknown> = import.meta.env,
): boolean {
  if (win?.__NEUTRON_BENCH__ === true) return true;
  if (env["VITE_BENCH_MARKERS"] === "1") return true;
  const search = win?.location?.search ?? "";
  if (search !== "" && new URLSearchParams(search).has("bench")) return true;
  return false;
}

/**
 * Task 18: raw bench marker command — outside the typed contract by design
 * (bench is observability, not product surface). Returns `undefined` when
 * benchmarking is disabled so `<CaptureRoot>` treats marking as a synchronous
 * JS no-op with zero IPC and zero `requestAnimationFrame` work.
 */
export function createBenchMark(
  enabled: boolean,
  send: (event: string) => Promise<unknown> = (event) =>
    invoke("bench_marker", { event }),
): ((event: string) => void) | undefined {
  if (!enabled) return undefined;
  return (event: string) => {
    void send(event).catch(() => {});
  };
}

interface TauriInternalsWindow {
  __TAURI_INTERNALS__?: {
    metadata?: {
      currentWindow?: {
        label?: string;
      };
    };
  };
}

function currentWindowLabel(): string {
  const win =
    typeof window !== "undefined"
      ? (window as unknown as TauriInternalsWindow)
      : undefined;
  return win?.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "capture";
}

/**
 * Host binding: the view stays platform-free; this entry owns every Tauri
 * primitive. Showing and hiding are the host's (`capture.tuck`).
 */
const host: CaptureHost = {
  invoke: captureInvoke,
  onSummoned: (handler) =>
    subscribe("capture.summoned", (payload) => {
      const summon = summonOf(payload);
      if (summon !== null) handler(summon.source, summon.seq);
    }),
  onSettingsChanged: (handler) => subscribe("settings.changed", handler),
  setSize: (width, height) => {
    // Direct plugin:window|set_size avoids bundling @tauri-apps/api/window's
    // full Window class into the F2 capture hot path (wire shape matches
    // Window.setSize(new LogicalSize(width, height))).
    void invoke("plugin:window|set_size", {
      label: currentWindowLabel(),
      value: { Logical: { width, height } },
    }).catch(() => {});
  },
  get benchMark() {
    return createBenchMark(isBenchEnabled());
  },
};

const rootEl =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <CaptureRoot host={host} />
    </StrictMode>,
  );
} else if (import.meta.env.MODE !== "test") {
  throw new Error("missing #root");
}
