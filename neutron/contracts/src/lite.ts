/**
 * Zero-Zod runtime subset of `@neutron/contracts` (AD-4, AUDIT-19).
 *
 * Production web bundles (`ui/src/main.tsx`, `ui/src/ipc.ts`) import runtime
 * helpers from `@neutron/contracts/lite` so Zod v4 and the 63 command/event
 * schemas are completely tree-shaken out of production builds.
 *
 * INVARIANT: This module MUST NEVER import `zod` or any schema-defining module
 * (`commands.ts`, `events.ts`, `errors.ts`, `envelope.ts`, `schema.ts`) at
 * runtime — only `import type` is permitted.
 */
import type {
  AccessibilityStatus,
  ActionItem,
  Appearance,
  AttachmentInfo,
  AttachmentMime,
  CaptureAttachment,
  Companion,
  CommandName,
  CommandRequest,
  CommandResult,
  CommandValue,
  DeletedNote,
  HotkeyBinding,
  Note,
  NoteHit,
  PlatformInfo,
  ProposalStatus,
  ProviderAuthScheme,
  ProviderInfo,
  ProviderKind,
  RelatedBlock,
  RelatedNote,
  RelationKind,
  RelationSuggestion,
  Settings,
  Ulid,
} from "./commands.js";
import type {
  NeutronError,
  NeutronErrorClass,
  NeutronResult,
  Secret,
} from "./errors.js";
import type {
  EventEnvelope,
  EventName,
  EventPayload,
  ParsedEvent,
} from "./events.js";

export type {
  AccessibilityStatus,
  ActionItem,
  Appearance,
  AttachmentInfo,
  AttachmentMime,
  CaptureAttachment,
  Companion,
  CommandName,
  CommandRequest,
  CommandResult,
  CommandValue,
  DeletedNote,
  EventEnvelope,
  EventName,
  EventPayload,
  HotkeyBinding,
  NeutronError,
  NeutronErrorClass,
  NeutronResult,
  Note,
  NoteHit,
  ParsedEvent,
  PlatformInfo,
  ProposalStatus,
  ProviderAuthScheme,
  ProviderInfo,
  ProviderKind,
  RelatedBlock,
  RelatedNote,
  RelationKind,
  RelationSuggestion,
  Secret,
  Settings,
  Ulid,
};

/** Alias for `CommandResult<K>` for ergonomic request/response typing. */
export type CommandResponse<K extends CommandName> = CommandResult<K>;

/** Current IPC major version. Mirrors `envelope.ts` (`IPC_VERSION`). */
export const IPC_VERSION = 1 as const;

export type EnvelopedArgs = {
  v: typeof IPC_VERSION;
  payload: unknown;
};

/** Wrap a command request payload in the versioned IPC envelope. */
export function envelop(payload: unknown): EnvelopedArgs {
  return { v: IPC_VERSION, payload };
}

/** Map `<domain>.<verb>` to the Tauri Rust handler identifier `<domain>_<verb>`. */
export function toHandlerName(command: string): string {
  return command.split(".").join("_");
}

/** Map `<domain>.<pastParticiple>` to the Tauri event channel `<domain>:<pastParticiple>`. */
export function toEventChannel(name: string): string {
  return name.split(".").join(":");
}

/** Construct a Secret from raw material without Zod. Throws on empty input. */
export function makeSecret(value: string): Secret {
  if (typeof (value as unknown) !== "string" || value.length === 0) {
    throw new Error("Secret must be a non-empty string");
  }
  return value as Secret;
}

/** Minimal structural shape of Tauri's `invoke`. */
export type InvokeFn = <T>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

/** Thrown by `invokeCommand` when the host returns `{ ok: false, error }`. */
export class CommandError extends Error {
  readonly error: NeutronError;
  constructor(error: NeutronError) {
    super(
      `[${error.class}]${error.message !== undefined ? ` ${error.message}` : ""}`,
    );
    this.name = "CommandError";
    this.error = error;
  }
}

export interface IpcClient {
  invokeCommand<K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>>;
}

export interface LiteIpcClientOptions {
  /**
   * Optional response validator hook. Dev builds pass a Zod-backed validator
   * loaded lazily under `import.meta.env.DEV`; production builds omit it for
   * zero Zod overhead.
   */
  validateResult?: <K extends CommandName>(
    command: K,
    raw: unknown,
  ) => CommandResult<K> | Promise<CommandResult<K>>;
}

/**
 * Zero-Zod structural discriminant check for `Result<T, NeutronError>`.
 * Verifies `ok` is a boolean, `"value" in raw` when `ok`, and `error` is a
 * non-null object with a non-empty string `class` when `!ok`.
 */
export function parseResultLite<K extends CommandName>(
  command: K,
  raw: unknown,
): CommandResult<K> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`ipc: malformed response for ${command}`);
  }
  const record = raw as Record<string, unknown>;
  const ok = record["ok"];
  if (typeof ok !== "boolean") {
    throw new Error(`ipc: malformed response for ${command}`);
  }
  if (ok) {
    if (!("value" in record)) {
      throw new Error(`ipc: malformed response for ${command}`);
    }
  } else {
    const err = record["error"];
    if (
      err === null ||
      typeof err !== "object" ||
      Array.isArray(err) ||
      typeof (err as Record<string, unknown>)["class"] !== "string" ||
      (err as Record<string, unknown>)["class"] === ""
    ) {
      throw new Error(`ipc: malformed response for ${command}`);
    }
  }
  return raw as CommandResult<K>;
}

/**
 * Zero-Zod typed IPC client factory.
 *
 * When `validateResult` is omitted (production), responses undergo only the
 * structural discriminant check in `parseResultLite`. When `validateResult` is
 * supplied (development), callers can plug in full Zod validation without
 * pulling Zod into the production module graph.
 */
export function createLiteIpcClient(
  invoke: InvokeFn,
  opts: LiteIpcClientOptions = {},
): IpcClient {
  const { validateResult } = opts;

  async function invokeCommand<K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>> {
    const raw = await invoke<unknown>(command, envelop(request));
    const result: CommandResult<K> =
      validateResult !== undefined
        ? await validateResult(command, raw)
        : parseResultLite(command, raw);

    if (!result.ok) throw new CommandError(result.error);
    return result.value;
  }

  return { invokeCommand };
}

/**
 * Zero-Zod runtime event envelope check.
 * Verifies `v === 1`, `name` is a non-empty string, `at` is a non-empty string,
 * and `payload` is a non-null plain object.
 */
export function parseEventLite(raw: unknown): ParsedEvent {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("ipc: malformed event envelope");
  }
  const record = raw as Record<string, unknown>;
  if (
    record["v"] !== IPC_VERSION ||
    typeof record["name"] !== "string" ||
    record["name"].length === 0 ||
    typeof record["at"] !== "string" ||
    record["at"].length === 0 ||
    record["payload"] === null ||
    typeof record["payload"] !== "object" ||
    Array.isArray(record["payload"])
  ) {
    throw new Error("ipc: malformed event envelope");
  }
  return {
    v: IPC_VERSION,
    name: record["name"],
    at: record["at"],
    payload: record["payload"],
  } as ParsedEvent;
}

const platformCache = new WeakMap<IpcClient, Promise<PlatformInfo>>();

/**
 * Fetch the host-provided platform capability object (AD-13).
 * Cached per client — concurrent callers share one invoke.
 */
export function getPlatform(client: IpcClient): Promise<PlatformInfo> {
  let pending = platformCache.get(client);
  if (pending === undefined) {
    pending = client.invokeCommand("app.platform", {}).catch((err: unknown) => {
      if (platformCache.get(client) === pending) {
        platformCache.delete(client);
      }
      throw err;
    });
    platformCache.set(client, pending);
  }
  return pending;
}
