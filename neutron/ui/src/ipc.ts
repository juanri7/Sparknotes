/**
 * Concrete Tauri IPC binding (Tasks 5+7, AD-4).
 *
 * Production builds import runtime helpers exclusively from
 * `@neutron/contracts/lite` so Zod v4 and the 63 command schemas are
 * tree-shaken out of the production `main` bundle (AUDIT-19).
 *
 * Two transport facts live here and nowhere else:
 *
 * 1. Command names — the contract names commands `note.create`, but Rust
 *    idents (and therefore Tauri command names) cannot contain dots, so the
 *    host registers `<domain>_<verb>` (`toHandlerName` in
 *    `@neutron/contracts/lite`; handlers in
 *    `host/tauri/src-tauri/src/dispatcher.rs`).
 * 2. Argument shape — Tauri passes frontend args as an object keyed by the
 *    Rust parameter name, so the `{ v, payload }` envelope goes under
 *    `{ args: envelope }`.
 *
 * Response schema validation follows the Vite dev flag — on in dev via a
 * lazy `@neutron/contracts` import so contract drift between the web views
 * and the host fails fast during development, statically eliminated in
 * production for zero Zod overhead on the warm-F2 path.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  createLiteIpcClient,
  toHandlerName,
  type CommandName,
  type CommandResult,
  type InvokeFn,
  type IpcClient,
} from "@neutron/contracts/lite";

const tauriTransport: InvokeFn = (command, args) =>
  invoke(toHandlerName(command), { args });

export const ipc: IpcClient = import.meta.env.DEV
  ? createLiteIpcClient(tauriTransport, {
      validateResult: (() => {
        let contracts: Promise<typeof import("@neutron/contracts")> | undefined;
        return async <K extends CommandName>(
          command: K,
          raw: unknown,
        ): Promise<CommandResult<K>> => {
          contracts ??= import("@neutron/contracts");
          const { CommandRegistry } = await contracts;
          const entry: { readonly result: { parse(data: unknown): unknown } } =
            CommandRegistry[command];
          return entry.result.parse(raw) as CommandResult<K>;
        };
      })(),
    })
  : createLiteIpcClient(tauriTransport);
