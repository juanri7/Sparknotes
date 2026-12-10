/**
 * JSON Schema document for the whole contract surface.
 *
 * `buildContractsDocument()` is the single input to every codegen consumer:
 * the TS fixtures tests validate against it, and `cargo xtask gen-contracts`
 * feeds it to typify to produce `contracts_gen.rs`. It is emitted by
 * `pnpm gen:contracts-schema` into `schema/contracts.schema.json`; CI fails
 * if the committed file differs from a fresh generation (drift check).
 */
import { z } from "zod";
import {
  COMMAND_NAMES,
  CommandName,
  CommandRegistry,
  UlidSchema,
  NoteSchema,
  NoteHitSchema,
  DeletedNoteSchema,
  AttachmentMimeSchema,
  AttachmentInfoSchema,
  ProposalStatusSchema,
  ProviderKindSchema,
  ProviderAuthSchemeSchema,
  ProviderInfoSchema,
  HotkeyBindingSchema,
  AppearanceSchema,
  NoteColorSchema,
  ColorNamesSchema,
  MotionPreferenceSchema,
  SettingsSchema,
  SettingsPatchSchema,
  PlatformInfoSchema,
  AccessibilityStatusSchema,
  UpdateLeaseKindSchema,
  UpdateStateSchema,
  UpdateStatusSchema,
} from "./commands.js";
import { EVENT_NAMES, EventName, EventRegistry } from "./events.js";
import { IPC_VERSION } from "./envelope.js";
import { NEUTRON_ERROR_VARIANT_DEFS, NeutronErrorSchema } from "./errors.js";

export interface CommandContractRef {
  request: { $ref: string };
  response: { $ref: string };
}

export interface ContractsDocument {
  $schema: string;
  title: string;
  description: string;
  ipcVersion: number;
  definitions: Record<string, unknown>;
  commands: Record<CommandName, CommandContractRef>;
  events: Record<EventName, { $ref: string }>;
}

/** `note.create` -> `NoteCreate`; used to derive definition names. */
function pascalCommand(cmd: CommandName): string {
  return cmd
    .split(".")
    .map((part) => {
      const first = part[0];
      return first === undefined ? part : first.toUpperCase() + part.slice(1);
    })
    .join("");
}

/** Read the `.meta({ title })` a schema was declared with. */
function schemaTitle(schema: z.ZodType): string {
  const json = z.toJSONSchema(schema) as { title?: string };
  if (typeof json.title !== "string" || json.title.length === 0) {
    throw new Error("schema is missing a .meta({ title }) definition name");
  }
  return json.title;
}

/**
 * Collect every named definition in a deterministic order:
 * domain types, error taxonomy, then per-command request/response pairs,
 * then event payloads. Also returns the request/response definition name
 * for each command.
 */
function collectDefinitions(): {
  defs: Array<readonly [string, z.ZodType]>;
  commandRefs: Record<CommandName, { request: string; response: string }>;
} {
  const defs: Array<readonly [string, z.ZodType]> = [
    ["Ulid", UlidSchema],
    ["Note", NoteSchema],
    ["NoteHit", NoteHitSchema],
    ["DeletedNote", DeletedNoteSchema],
    ["AttachmentMime", AttachmentMimeSchema],
    ["AttachmentInfo", AttachmentInfoSchema],
    ["ProposalStatus", ProposalStatusSchema],
    ["ProviderKind", ProviderKindSchema],
    ["ProviderAuthScheme", ProviderAuthSchemeSchema],
    ["ProviderInfo", ProviderInfoSchema],
    ["HotkeyBinding", HotkeyBindingSchema],
    ["Appearance", AppearanceSchema],
    ["NoteColor", NoteColorSchema],
    ["ColorNames", ColorNamesSchema],
    ["MotionPreference", MotionPreferenceSchema],
    ["Settings", SettingsSchema],
    ["SettingsPatch", SettingsPatchSchema],
    ["PlatformInfo", PlatformInfoSchema],
    ["AccessibilityStatus", AccessibilityStatusSchema],
    ["UpdateLeaseKind", UpdateLeaseKindSchema],
    ["UpdateState", UpdateStateSchema],
    ["UpdateStatus", UpdateStatusSchema],
    ["NeutronError", NeutronErrorSchema],
    ...NEUTRON_ERROR_VARIANT_DEFS,
  ];

  const commandRefs = {} as Record<
    CommandName,
    { request: string; response: string }
  >;
  const seen = new Map<string, z.ZodType>();
  for (const [name, schema] of defs) seen.set(name, schema);
  const push = (name: string, schema: z.ZodType) => {
    const existing = seen.get(name);
    if (existing === undefined) {
      seen.set(name, schema);
      defs.push([name, schema]);
    } else if (
      stable(z.toJSONSchema(existing)) !== stable(z.toJSONSchema(schema))
    ) {
      // Same title, different shape: a real naming collision, not sharing.
      throw new Error(
        `definition name collision with different shape: ${name}`,
      );
    }
  };

  for (const cmd of COMMAND_NAMES) {
    // Widened on purpose: the 50-member registry union made type-aware lint
    // resolve `.meta()` across every command and run out of memory.
    const entry: { request: z.ZodType; result: z.ZodType } =
      CommandRegistry[cmd];
    // Request definitions keep the schema's own title (commands may share
    // `Empty` / `IdRef`); responses are always per-command.
    const requestName = schemaTitle(entry.request);
    const responseName = `${pascalCommand(cmd)}Response`;
    push(requestName, entry.request);
    push(responseName, entry.result.meta({ title: responseName }));
    commandRefs[cmd] = { request: requestName, response: responseName };
  }

  for (const name of EVENT_NAMES) {
    const payload: z.ZodType = EventRegistry[name];
    push(schemaTitle(payload), payload);
  }

  return { defs, commandRefs };
}

/** Deterministic JSON key ordering so output is diff-stable. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  const text = JSON.stringify(value);
  return typeof text === "string" ? text : "null";
}

/**
 * Rewrite nested subschemas that exactly match a named definition into
 * `$ref`s, so the document (and typify's output) has one definition per
 * type instead of inlined duplicates.
 */
function deref(
  node: unknown,
  byJson: Map<string, string>,
  rootName: string,
): unknown {
  if (Array.isArray(node))
    return node.map((item) => deref(item, byJson, rootName));
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (typeof record["title"] === "string") {
      const target = byJson.get(stable(record));
      if (target !== undefined && target !== rootName) {
        return { $ref: `#/definitions/${target}` };
      }
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record))
      out[key] = deref(record[key], byJson, rootName);
    return out;
  }
  return node;
}

/**
 * Titled subschemas intentionally kept inline rather than hoisted into
 * top-level `definitions`:
 * - `DateTime`: typify maps inline `format: "date-time"` directly to
 *   `chrono::DateTime<Utc>`, whereas a top-level `DateTime` definition wraps
 *   it in a newtype struct and breaks generated Rust field types.
 * - `Secret`: `no-secrets.test.ts` and `xtask` Debug-redaction inspect the
 *   titled schema directly on request fields.
 * - `OkResult` / `ErrResult`: per-command result envelopes with distinct shapes.
 */
const NON_HOISTED_TITLES = new Set([
  "DateTime",
  "Secret",
  "OkResult",
  "ErrResult",
]);

/**
 * Promote repeated titled subschemas (e.g. `UpdateStatus`, `KeyRefValue`)
 * into top-level `definitions` so `deref` replaces duplicate inline copies
 * with `$ref`s while keeping typify's generated Rust type names identical.
 */
function hoistSharedSubschemas(raw: Map<string, unknown>): void {
  const stats = new Map<
    string,
    { count: number; shapes: Set<string>; sample: Record<string, unknown> }
  >();

  const visit = (node: unknown, isRoot: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, false);
      return;
    }
    if (node !== null && typeof node === "object") {
      const record = node as Record<string, unknown>;
      const title = record["title"];
      if (
        !isRoot &&
        typeof title === "string" &&
        title.length > 0 &&
        !raw.has(title) &&
        !NON_HOISTED_TITLES.has(title)
      ) {
        const shape = stable(record);
        const existing = stats.get(title);
        if (existing === undefined) {
          stats.set(title, {
            count: 1,
            shapes: new Set([shape]),
            sample: record,
          });
        } else {
          existing.count += 1;
          existing.shapes.add(shape);
        }
      }
      for (const key of Object.keys(record)) visit(record[key], false);
    }
  };

  for (const json of raw.values()) visit(json, true);

  for (const [title, info] of stats) {
    if (info.count >= 2 && info.shapes.size === 1) {
      raw.set(title, info.sample);
    }
  }
}

export function buildContractsDocument(): ContractsDocument {
  const { defs: collected, commandRefs } = collectDefinitions();

  const names = new Set<string>();
  for (const [name] of collected) {
    if (names.has(name)) throw new Error(`duplicate definition name: ${name}`);
    names.add(name);
  }

  // Raw JSON per definition (title included for the equality check).
  // The per-schema `$schema` marker is stripped: it belongs on the document
  // root only, and it would break $ref matching (nested copies never carry it).
  const raw = new Map<string, unknown>();
  for (const [name, schema] of collected) {
    const json = z.toJSONSchema(schema, { target: "draft-7" }) as Record<
      string,
      unknown
    >;
    delete json["$schema"];
    raw.set(name, json);
  }

  hoistSharedSubschemas(raw);

  const byJson = new Map<string, string>();
  for (const [name, json] of raw) byJson.set(stable(json), name);

  const definitions: Record<string, unknown> = {};
  for (const [name, json] of raw) definitions[name] = deref(json, byJson, name);

  const commands = {} as Record<CommandName, CommandContractRef>;
  for (const cmd of COMMAND_NAMES) {
    // `commandRefs` is a total Record<CommandName, …> (populated for every
    // COMMAND_NAMES entry in collectDefinitions), so this cannot be undefined.
    const refs = commandRefs[cmd];
    commands[cmd] = {
      request: { $ref: `#/definitions/${refs.request}` },
      response: { $ref: `#/definitions/${refs.response}` },
    };
  }

  const events = {} as Record<EventName, { $ref: string }>;
  for (const name of EVENT_NAMES) {
    events[name] = {
      $ref: `#/definitions/${schemaTitle(EventRegistry[name])}`,
    };
  }

  return {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "NeutronContracts",
    description:
      "Typed IPC contracts between Neutron web views and the host (AD-4). " +
      "Commands are <domain>.<verb> and return Result<T, NeutronError>; " +
      "events are <domain>.<pastParticiple> and are additive-only.",
    ipcVersion: IPC_VERSION,
    definitions,
    commands,
    events,
  };
}
