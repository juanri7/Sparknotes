/**
 * NeutronError taxonomy (AD-12) and the Secret branded type.
 *
 * Every command returns `Result<T, NeutronError>`; errors are a discriminated
 * union on `class`. User-facing copy is keyed by `class` in the ui package —
 * never here. The optional `message` field carries host-side diagnostics only.
 *
 * `Secret` is a branded string: it may appear in *request* payloads (stable
 * has no command that takes one) but the type-level test in
 * `no-secrets.test.ts` proves it can never appear in a *response* type, and
 * `redactForLog` strips secret-carrying paths before anything reaches a log.
 */
import { z } from "zod";

/** Opaque secret material (API keys, tokens). */
export const SecretSchema = z.string().min(1).brand<"Secret">().meta({
  title: "Secret",
  description:
    "Opaque secret material. Redacted by the logger; never present in command responses.",
});
export type Secret = z.output<typeof SecretSchema>;

/** Construct a Secret from raw material. Throws on empty input. */
export function makeSecret(value: string): Secret {
  return SecretSchema.parse(value);
}

/** A secret value as it appears in redacted logs. */
export const REDACTED = "[REDACTED]" as const;

/**
 * JSON paths (per command) that carry secret material and must be redacted
 * before logging. Keyed by command name; each entry is a list of paths, each
 * path a list of segments.
 */
export const SECRET_PATHS: Readonly<
  Record<string, ReadonlyArray<ReadonlyArray<string>>>
> = {};

/** Key-name heuristic for anything the path table misses (applied after camelCase normalization). */
const SECRET_KEY_PATTERN =
  /(^|[_-])(secrets?|api[_-]?keys?|private[_-]?keys?|tokens?(?![_-](?:used|count|limit|budget)(?:[_-]|$))|passw(?:or)?ds?|authorization)([_-]|$)/i;

function normalizeKeyName(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
}

/** True when a property name looks like it carries secret material. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(normalizeKeyName(key));
}

const CIRCULAR = "[Circular]" as const;

/**
 * Deep-clone `value`, replacing secret material with `[REDACTED]`.
 * Redacts (1) values at the registered secret paths for `command` when known
 * (both at the root payload and when wrapped in an IPC envelope), and (2) any
 * value under a secret-like key name (including nested objects/arrays).
 * Circular references are replaced with `[Circular]`.
 */
export function redactForLog(
  command: string | undefined,
  value: unknown,
): unknown {
  const paths =
    (command !== undefined ? SECRET_PATHS[command] : undefined) ?? [];
  return redactValue(value, paths, [], new WeakSet());
}

function matchesSecretPath(
  paths: ReadonlyArray<ReadonlyArray<string>>,
  here: ReadonlyArray<string>,
): boolean {
  return paths.some(
    (p) =>
      arraysEqual(p, here) ||
      (here[0] === "payload" && arraysEqual(p, here.slice(1))) ||
      (here[0] === "args" &&
        here[1] === "payload" &&
        arraysEqual(p, here.slice(2))),
  );
}

function redactValue(
  value: unknown,
  paths: ReadonlyArray<ReadonlyArray<string>>,
  here: ReadonlyArray<string>,
  seen: WeakSet<object>,
): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return CIRCULAR;
    seen.add(value);
    try {
      return value.map((v, i) => {
        const nextPath = [...here, String(i)];
        if (v !== undefined && matchesSecretPath(paths, nextPath)) {
          return REDACTED;
        }
        return redactValue(v, paths, nextPath, seen);
      });
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return CIRCULAR;
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const nextPath = [...here, k];
        if (
          v !== undefined &&
          (matchesSecretPath(paths, nextPath) || isSecretKey(k))
        ) {
          out[k] = REDACTED;
        } else {
          out[k] = redactValue(v, paths, nextPath, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function arraysEqual(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

// ---------------------------------------------------------------------------
// NeutronError — discriminated union on `class` (AD-12).
// ---------------------------------------------------------------------------

const diagnostics = { message: z.string().optional() };

const NotFound = z
  .object({
    class: z.literal("not_found"),
    resource: z.string(),
    id: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "NotFoundError" });

const StaleProposal = z
  .object({
    class: z.literal("stale_proposal"),
    expectedRev: z.number().int(),
    actualRev: z.number().int(),
    noteId: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "StaleProposalError" });

const IoFailed = z
  .object({
    class: z.literal("io_failed"),
    op: z.string(),
    path: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "IoFailedError" });

const DiskFull = z
  .object({
    class: z.literal("disk_full"),
    path: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "DiskFullError" });

const SecretUnavailable = z
  .object({
    class: z.literal("secret_unavailable"),
    key: z.string(),
    ...diagnostics,
  })
  .meta({ title: "SecretUnavailableError" });

const ProviderAuth = z
  .object({
    class: z.literal("provider_auth"),
    providerId: z.string(),
    ...diagnostics,
  })
  .meta({ title: "ProviderAuthError" });

const ProviderRateLimited = z
  .object({
    class: z.literal("provider_rate_limited"),
    providerId: z.string(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    ...diagnostics,
  })
  .meta({ title: "ProviderRateLimitedError" });

const ProviderUnreachable = z
  .object({
    class: z.literal("provider_unreachable"),
    providerId: z.string(),
    ...diagnostics,
  })
  .meta({ title: "ProviderUnreachableError" });

/**
 * Task 12 (CAP-17): the allowlisted HttpClient refused an outbound request
 * whose origin is not allowlisted. The rejected URL is echoed (it is not
 * secret) so callers can diagnose configuration mistakes.
 */
const EgressDenied = z
  .object({
    class: z.literal("egress_denied"),
    url: z.string(),
    ...diagnostics,
  })
  .meta({ title: "EgressDeniedError" });

const AgentNotInstalled = z
  .object({
    class: z.literal("agent_not_installed"),
    agentId: z.string(),
    ...diagnostics,
  })
  .meta({ title: "AgentNotInstalledError" });

const AgentCrashed = z
  .object({
    class: z.literal("agent_crashed"),
    agentId: z.string(),
    exitCode: z.number().int().optional(),
    ...diagnostics,
  })
  .meta({ title: "AgentCrashedError" });

const AgentTimeout = z
  .object({
    class: z.literal("agent_timeout"),
    agentId: z.string(),
    timeoutMs: z.number().int().nonnegative(),
    ...diagnostics,
  })
  .meta({ title: "AgentTimeoutError" });

const Cancelled = z
  .object({ class: z.literal("cancelled"), ...diagnostics })
  .meta({ title: "CancelledError" });

const HotkeyTaken = z
  .object({
    class: z.literal("hotkey_taken"),
    binding: z.string(),
    takenBy: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "HotkeyTakenError" });

const PermissionRequired = z
  .object({
    class: z.literal("permission_required"),
    permission: z.enum([
      "accessibility",
      "automation",
      "keychain",
      "microphone",
      "screen_recording",
    ]),
    os: z.enum(["macos", "windows"]),
    ...diagnostics,
  })
  .meta({ title: "PermissionRequiredError" });

const LegacyUnreadable = z
  .object({
    class: z.literal("legacy_unreadable"),
    path: z.string().optional(),
    reason: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "LegacyUnreadableError" });

const UpdateFailed = z
  .object({
    class: z.literal("update_failed"),
    version: z.string().optional(),
    ...diagnostics,
  })
  .meta({ title: "UpdateFailedError" });

// Task 17 (CAP-18): the soft refusal from `update.apply` while a busy
// lease or an enrichment run is in flight. The UI treats this as
// "not now" (keeps polling `update.status`) rather than a failure.
const UpdateBusy = z
  .object({
    class: z.literal("update_busy"),
    ...diagnostics,
  })
  .meta({ title: "UpdateBusyError" });

export const NeutronErrorSchema = z
  .discriminatedUnion("class", [
    NotFound,
    StaleProposal,
    IoFailed,
    DiskFull,
    SecretUnavailable,
    ProviderAuth,
    ProviderRateLimited,
    ProviderUnreachable,
    EgressDenied,
    AgentNotInstalled,
    AgentCrashed,
    AgentTimeout,
    Cancelled,
    HotkeyTaken,
    PermissionRequired,
    LegacyUnreadable,
    UpdateFailed,
    UpdateBusy,
  ])
  .meta({ title: "NeutronError" });

export type NeutronError = z.output<typeof NeutronErrorSchema>;
export type NeutronErrorClass = NeutronError["class"];

/** All 18 error classes, in taxonomy order. */
export const NEUTRON_ERROR_CLASSES: ReadonlyArray<NeutronErrorClass> = [
  "not_found",
  "stale_proposal",
  "io_failed",
  "disk_full",
  "secret_unavailable",
  "provider_auth",
  "provider_rate_limited",
  "provider_unreachable",
  "egress_denied",
  "agent_not_installed",
  "agent_crashed",
  "agent_timeout",
  "cancelled",
  "hotkey_taken",
  "permission_required",
  "legacy_unreadable",
  "update_failed",
  "update_busy",
];

/** Discriminated result returned by every command: `Result<T, NeutronError>`. */
export function neutronResult<T extends z.ZodType>(value: T) {
  return z
    .discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value }).meta({ title: "OkResult" }),
      z
        .object({ ok: z.literal(false), error: NeutronErrorSchema })
        .meta({ title: "ErrResult" }),
    ])
    .meta({ title: "NeutronResult" });
}

export type NeutronResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: NeutronError };

/**
 * All 18 error variants as `[definition-name, schema]` pairs, in a fixed
 * order, for JSON Schema / codegen consumers.
 */
export const NEUTRON_ERROR_VARIANT_DEFS: ReadonlyArray<
  readonly [string, z.ZodType]
> = [
  ["NotFoundError", NotFound],
  ["StaleProposalError", StaleProposal],
  ["IoFailedError", IoFailed],
  ["DiskFullError", DiskFull],
  ["SecretUnavailableError", SecretUnavailable],
  ["ProviderAuthError", ProviderAuth],
  ["ProviderRateLimitedError", ProviderRateLimited],
  ["ProviderUnreachableError", ProviderUnreachable],
  ["EgressDeniedError", EgressDenied],
  ["AgentNotInstalledError", AgentNotInstalled],
  ["AgentCrashedError", AgentCrashed],
  ["AgentTimeoutError", AgentTimeout],
  ["CancelledError", Cancelled],
  ["HotkeyTakenError", HotkeyTaken],
  ["PermissionRequiredError", PermissionRequired],
  ["LegacyUnreadableError", LegacyUnreadable],
  ["UpdateFailedError", UpdateFailed],
  ["UpdateBusyError", UpdateBusy],
];
