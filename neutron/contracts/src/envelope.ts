/**
 * Versioned IPC envelope (EP-1).
 *
 * Every Tauri `invoke` call sends `{ v, payload }` as its args; the command
 * name itself is the invoke target (`<domain>.<verb>`). The host checks `v`
 * before dispatch: an unknown major version is rejected with a *typed*
 * `io_failed` NeutronError (op `ipc.envelope`), never with a crash.
 */
import { z } from "zod";

/** Current IPC major version. Bump only for breaking wire changes. */
export const IPC_VERSION = 1 as const;

export const EnvelopedArgsSchema = z
  .object({
    v: z.literal(IPC_VERSION),
    payload: z.unknown(),
  })
  .meta({ title: "EnvelopedArgs" });

export type EnvelopedArgs = z.output<typeof EnvelopedArgsSchema>;

/** Wrap a command request payload in the versioned envelope. */
export function envelop(payload: unknown): EnvelopedArgs {
  return { v: IPC_VERSION, payload };
}

/**
 * Build the typed error the host returns for an envelope version mismatch.
 * (Shape only — the Rust host constructs the equivalent value.)
 */
export function versionMismatchError(received: unknown) {
  return {
    class: "io_failed" as const,
    op: "ipc.envelope",
    message: `unsupported envelope version ${JSON.stringify(received)}, expected ${String(IPC_VERSION)}`,
  };
}
