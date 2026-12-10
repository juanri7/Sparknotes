/**
 * Typed IPC client factory (AD-4).
 *
 * `createIpcClient` wraps a Tauri-style `invoke` function. Request/response
 * types are inferred from the command registry, so a mistyped payload or a
 * mishandled response is a compile error. Response validation against the
 * contract schemas is opt-in and intended for dev only: pass
 * `validateResponses: true` in development, `false`/omit in production for
 * zero validation overhead. (The concrete ui binding passes
 * `import.meta.env.DEV`; contracts itself stays platform-free per AD-2, so
 * the flag is injected rather than read here.)
 */
import type { z } from "zod";
import {
  CommandName,
  CommandRegistry,
  CommandRequest,
  CommandResult,
  CommandValue,
} from "./commands.js";
import { envelop } from "./envelope.js";
import {
  CommandError,
  parseResultLite,
  type InvokeFn,
  type IpcClient,
} from "./lite.js";

export { CommandError, type InvokeFn, type IpcClient };

export interface IpcClientOptions {
  /**
   * Validate host responses against the contract schemas. Dev only —
   * when false (production) the client does a structural discriminant
   * check with no schema parsing.
   */
  validateResponses?: boolean;
}

export function createIpcClient(
  invoke: InvokeFn,
  opts: IpcClientOptions = {},
): IpcClient {
  const validate = opts.validateResponses === true;

  async function invokeCommand<K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>> {
    const raw = await invoke<unknown>(command, envelop(request));

    let result: CommandResult<K>;
    if (validate) {
      const resultSchema: z.ZodType = CommandRegistry[command].result;
      result = resultSchema.parse(raw) as CommandResult<K>;
    } else {
      result = parseResultLite(command, raw);
    }

    if (!result.ok) throw new CommandError(result.error);
    return result.value;
  }

  return { invokeCommand };
}
