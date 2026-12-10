/**
 * Capture IPC transport — pure protocol mirrors (task 10, FR-7).
 *
 * The capture.html entry is CI-budgeted at 100 KB gzip, and ANY runtime
 * import from `@neutron/contracts` drags the whole zod schema graph into
 * the bundle (the schemas don't tree-shake out of the package index).
 * So this module re-implements the protocol primitives the capture entry
 * needs, with zero dependencies:
 * - `captureToHandlerName` — mirrors `toHandlerName` in contracts
 * - `captureToEventChannel` — mirrors `toEventChannel` in contracts
 * - `captureEnvelop` — mirrors `envelop` in contracts
 * - `createCaptureInvoke` — mirrors `createIpcClient`'s non-validating path:
 *   unwraps `{ ok, value | error }`, throwing on failure
 * - `summonOf` — narrows the `capture.summoned` envelope the way
 *   `parseEvent` + `CaptureSummonedPayload` would, without zod
 *
 * DRIFT PROTECTION: `capture-transport.test.ts` asserts behavioral
 * equality with the real contract functions for every command name, so a
 * change to `toHandlerName`, the envelope shape, or the summon payload
 * fails the test suite instead of silently breaking the capture entry.
 */

import type {
  CommandName,
  CommandRequest,
  CommandValue,
  IpcClient,
} from "@neutron/contracts";
import type { CaptureSummonSource } from "@neutron/ui-capture";

/** Mirrors `toHandlerName`: dots → underscores (`capture.save` → `capture_save`). */
export function captureToHandlerName(command: string): string {
  return command.split(".").join("_");
}

/** Mirrors `toEventChannel`: dots → colons (`capture.summoned` → `capture:summoned`). */
export function captureToEventChannel(name: string): string {
  return name.split(".").join(":");
}

/**
 * Mirrors `envelop`: wraps a request payload in the versioned envelope.
 * The version literal is pinned here AND asserted equal to `IPC_VERSION`
 * in the test — bump both if the wire version ever changes.
 */
export function captureEnvelop(payload: unknown): {
  v: 1;
  payload: unknown;
} {
  return { v: 1, payload };
}

/** Mirrors `CommandError`: the host answered `{ ok: false, error }`. */
export class CaptureCommandError extends Error {
  readonly error: { class: string; message?: string };
  constructor(error: { class: string; message?: string }) {
    super(
      `[${error.class}]${error.message !== undefined ? ` ${error.message}` : ""}`,
    );
    this.name = "CaptureCommandError";
    this.error = error;
  }
}

/**
 * Mirrors `createIpcClient(...).invokeCommand` without response validation
 * (`validateResponses` is a dev-only concern): the host answers
 * `{ ok: true, value }` or `{ ok: false, error }`, never a rejection, so the
 * result must be unwrapped here. Dropping it made a failed `capture.save`
 * look like success to the view. Resolves with the ok payload (the view
 * reads the capture number from `capture.save`'s) and rejects on
 * `ok: false` or a malformed response. `invoke` is Tauri's, already bound
 * to the `{ args }` parameter name.
 */
export function createCaptureInvoke(
  invoke: (command: string, args: { args: unknown }) => Promise<unknown>,
): IpcClient["invokeCommand"] {
  return async <K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>> => {
    const raw = await invoke(captureToHandlerName(command), {
      args: captureEnvelop(request),
    });
    if (raw === null || typeof raw !== "object" || !("ok" in raw)) {
      throw new Error(`ipc: malformed response for ${command}`);
    }
    const result = raw as {
      ok: boolean;
      value?: unknown;
      error?: { class: string; message?: string };
    };
    if (!result.ok) {
      throw new CaptureCommandError(result.error ?? { class: "unknown" });
    }
    return result.value as CommandValue<K>;
  };
}

/**
 * Narrow the `capture.summoned` wire envelope to its source and sequence.
 * Mirrors `CaptureSummonedPayload` (`{ source: "hotkey" | "tray" | "main",
 * seq?: integer >= 1 }`): anything else is a host bug, and dropping it is
 * safer than summoning blind. Returns `null` for malformed payloads.
 */
export function summonOf(
  payload: unknown,
): { source: CaptureSummonSource; seq: number | undefined } | null {
  if (typeof payload !== "object" || payload === null) return null;
  const env = payload as { name?: unknown; payload?: unknown };
  if (env.name !== "capture.summoned") return null;
  const inner = env.payload;
  if (typeof inner !== "object" || inner === null) return null;
  const { source, seq } = inner as { source?: unknown; seq?: unknown };
  if (source !== "hotkey" && source !== "tray" && source !== "main") {
    return null;
  }
  if (seq === undefined) return { source, seq };
  return Number.isInteger(seq) && (seq as number) >= 1
    ? { source, seq: seq as number }
    : null;
}
