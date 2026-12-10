/**
 * @neutron/contracts — the single source of truth for every command and event
 * between web views and the host (AD-4). Commands are `<domain>.<verb>`
 * (e.g. `note.create`); events are `<domain>.<pastParticiple>`
 * (e.g. `note.changed`). Every command returns `Result<T, NeutronError>`.
 *
 * This package imports nothing internal and no platform APIs. It is the
 * bottom of the dependency graph; core, ports, ui, and host all build on it.
 */
export * from "./envelope.js";
export * from "./errors.js";
export * from "./commands.js";
export * from "./events.js";
export {
  CommandError,
  createLiteIpcClient,
  parseEventLite,
  parseResultLite,
  type CommandResponse,
  type InvokeFn,
  type IpcClient,
  type LiteIpcClientOptions,
} from "./lite.js";
export { createIpcClient, type IpcClientOptions } from "./client.js";
export * from "./platform.js";
export * from "./schema.js";
