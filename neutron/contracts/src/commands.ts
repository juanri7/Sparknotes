/**
 * Command schemas: `<domain>.<verb>` (EP-1), each returning
 * `Result<T, NeutronError>`.
 *
 * Reserved for future ports — a command here must never use them
 * (enforced by `reserved-domains.test.ts` via RESERVED_COMMAND_DOMAINS):
 *   verifier.* (PF-1), integration.* (PF-8)
 * (export.* was PF-6; claimed by task 21, CAP-16/FR-36.)
 */
import { z } from "zod";
import { neutronResult } from "./errors.js";

// ---------------------------------------------------------------------------
// Shared domain types
// ---------------------------------------------------------------------------

/** Stable entity id (EP-2: ULIDs, never rowids). */
export const UlidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/)
  .meta({ title: "Ulid", description: "Crockford base32 ULID" });
export type Ulid = z.output<typeof UlidSchema>;

export const DateTimeSchema = z.iso.datetime().meta({ title: "DateTime" });

export const NoteSchema = z
  .object({
    id: UlidSchema,
    rev: z.number().int().nonnegative(),
    title: z.string(),
    body: z.string(),
    tags: z.array(z.string()),
    createdAt: DateTimeSchema,
    updatedAt: DateTimeSchema,
    meta: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({
    title: "Note",
    description: "A note (EP-2: meta is the schemaless escape hatch)",
  });
export type Note = z.output<typeof NoteSchema>;

export const NoteHitSchema = z
  .object({
    id: UlidSchema,
    title: z.string(),
    snippet: z.string(),
    updatedAt: DateTimeSchema,
    score: z.number().optional(),
  })
  .meta({ title: "NoteHit" });
export type NoteHit = z.output<typeof NoteHitSchema>;

export const DeletedNoteSchema = z
  .object({
    id: UlidSchema,
    title: z.string(),
    snippet: z.string(),
    deletedAt: DateTimeSchema,
    daysRemaining: z.number().int().nonnegative(),
  })
  .meta({ title: "DeletedNote" });
export type DeletedNote = z.output<typeof DeletedNoteSchema>;

export const ProposalStatusSchema = z
  .enum(["pending", "running", "ready", "applied", "cancelled", "failed"])
  .meta({ title: "ProposalStatus" });
export type ProposalStatus = z.output<typeof ProposalStatusSchema>;

export const ProviderKindSchema = z
  .enum(["acp", "byok"])
  .meta({ title: "ProviderKind" });
export type ProviderKind = z.output<typeof ProviderKindSchema>;

/**
 * Provider descriptor as returned to views. Never carries key material —
 * only `hasKey`. (Enforced by the no-secret type test.)
 *
 * Task 12: `authScheme` records how the host injects this provider's key
 * into outbound requests (`bearer` → `Authorization: Bearer <key>`;
 * `x-api-key` → `x-api-key: <key>`). Absent → host default `bearer`.
 */
export const ProviderAuthSchemeSchema = z
  .enum(["bearer", "x-api-key"])
  .meta({ title: "ProviderAuthScheme" });
export type ProviderAuthScheme = z.output<typeof ProviderAuthSchemeSchema>;

export const ProviderInfoSchema = z
  .object({
    id: z.string().min(1),
    kind: ProviderKindSchema,
    name: z.string().min(1),
    baseUrl: z.url().optional(),
    model: z.string().optional(),
    authScheme: ProviderAuthSchemeSchema.optional(),
    hasKey: z.boolean(),
    // Task 13 (CAP-9): ACP command line for `kind: "acp"` providers.
    command: z.string().min(1).optional(),
  })
  .meta({ title: "ProviderInfo" });
export type ProviderInfo = z.output<typeof ProviderInfoSchema>;

/**
 * One hotkey binding. `hotkey.rebind` takes N of these (PF-2), as versioned
 * settings data (EP-3): `capture.quick` opens the capture window, and the
 * optional `app.toggle` ("Open Spark") shows the main window on the Inbox, or
 * hides it when it is already in front.
 */
export const HotkeyBindingSchema = z
  .object({
    id: z.string().min(1),
    action: z.enum(["capture.quick", "app.toggle"]),
    keys: z.string().min(1),
  })
  .meta({ title: "HotkeyBinding" });
export type HotkeyBinding = z.output<typeof HotkeyBindingSchema>;

/**
 * Host-owned appearance (AD-18). Every field is optional: a missing field
 * means "the default" (text step 3, comfortable, light, gallery), and the
 * same shape serves `Settings` and `SettingsPatch` (a patch merges field by
 * field). Wave 3A: `skin` is Gallery (Mur) or Instrument (Tally); it changes
 * with the companion (S20, S21), never on its own.
 */
export const AppearanceSchema = z
  .object({
    textStep: z.number().int().min(1).max(5),
    density: z.enum(["comfortable", "compact"]),
    theme: z.enum(["light", "dark", "system"]),
    skin: z.enum(["gallery", "instrument"]),
  })
  .partial()
  .meta({ title: "Appearance" });
export type Appearance = z.output<typeof AppearanceSchema>;

/**
 * Wave 3A (DF-1, S20/S21): the companion. Absent is Mur. A starter is a
 * companion and its skin together: Mur with Gallery, Tally with Instrument.
 */
export const CompanionSchema = z
  .enum(["mur", "tally"])
  .meta({ title: "Companion" });
export type Companion = z.output<typeof CompanionSchema>;

/**
 * Companion progression: what Mur is wearing, slot -> catalog item id (color,
 * mood, finish, head, eyes, face, neck, back, prop, bg, fx, edge, backing…).
 * Absent means the default. An open map, not a fixed shape, so a slot a newer
 * build adds survives an older one: settings are read and written whole, and a
 * fixed shape would refuse the file (or drop the slot). The UI draws nothing
 * for a slot or id it doesn't know. The host caps it at 32 slots.
 */
const LookIdSchema = z.string().min(1).max(64);
export const MurLookSchema = z
  .record(z.string().min(1).max(32), LookIdSchema)
  .meta({ title: "MurLook" });
export type MurLook = z.output<typeof MurLookSchema>;

/** Companion progression: passes finished and restarted (0–10); never goes down. */
const PrestigeSchema = z.number().int().min(0).max(10);

/**
 * Wave 2 (Inbox colors): one color per note, from eight fixed keys, stored in
 * the note's `meta.color` (`note.set_color`).
 */
export const NoteColorSchema = z
  .enum(["orange", "yellow", "green", "teal", "blue", "violet", "pink", "gray"])
  .meta({ title: "NoteColor" });
export type NoteColor = z.output<typeof NoteColorSchema>;

/**
 * Settings -> Colors: the user's name for each color. A missing or empty name
 * is the color's own ("Orange"). A patch merges name by name.
 */
export const ColorNamesSchema = z
  .object({
    orange: z.string(),
    yellow: z.string(),
    green: z.string(),
    teal: z.string(),
    blue: z.string(),
    violet: z.string(),
    pink: z.string(),
    gray: z.string(),
  })
  .partial()
  .meta({ title: "ColorNames" });
export type ColorNames = z.output<typeof ColorNamesSchema>;

/** General -> Motion: follow the OS reduced-motion setting, or force reduced. */
export const MotionPreferenceSchema = z
  .enum(["system", "reduced"])
  .meta({ title: "MotionPreference" });

/** Versioned settings document (EP-3). Extended by task 8. */
export const SettingsSchema = z
  .object({
    version: z.literal(1),
    rev: z.number().int().nonnegative(),
    hotkeys: z.array(HotkeyBindingSchema),
    timezone: z.string().optional(),
    // Task 12: provider metadata lives in settings (never key material —
    // the host rejects secret-like fields on load/save). `hasKey` on each
    // entry is computed from the OS keyring at read time.
    providers: z.array(ProviderInfoSchema),
    // Task 15: set once a verified carry-over completes; the first-launch
    // S15 gate shows only while this is absent.
    carryoverCompletedAt: z.string().optional(),
    // Task 16: set once the first-run onboarding flow (S15/S16 → S17)
    // completes. The whole first-run sequence shows only while absent.
    onboardingCompletedAt: z.string().optional(),
    // Task 20 (CAP-12/FR-26): GitHub integration repo ("owner/repo",
    // connect-only, no push). Absent = disconnected. The PAT itself lives
    // only in the OS credential store, never here.
    githubRepo: z.string().optional(),
    // Appearance, motion and the default provider are additive and
    // optional (no doc_version bump); absent means the default.
    appearance: AppearanceSchema.optional(),
    motion: MotionPreferenceSchema.optional(),
    // Provider id used by "enrich with the default provider" (Mod+E).
    defaultProviderId: z.string().min(1).optional(),
    // Wave 3A: the picked companion (additive; absent is Mur).
    companion: CompanionSchema.optional(),
    // Wave 2: Settings -> Colors (additive; absent is every default name).
    colorNames: ColorNamesSchema.optional(),
    // Companion progression (additive; absent is 0 and the default look).
    prestige: PrestigeSchema.optional(),
    murLook: MurLookSchema.optional(),
    // Actions' click and chime (additive; absent is on).
    sounds: z.boolean().optional(),
  })
  .meta({ title: "Settings" });
export type Settings = z.output<typeof SettingsSchema>;

export const PlatformInfoSchema = z
  .object({
    os: z.enum(["macos", "windows"]),
    arch: z.enum(["aarch64", "x86_64"]),
    appVersion: z.string().min(1),
    // AD-13 capability object: the ONLY OS-conditional surface the UI may
    // read. Added by task 7; additive to the task-5 contract.
    modGlyphs: z
      .object({
        mod: z.string().min(1), // "⌘" on macOS, "Ctrl" on Windows
        alt: z.string().min(1), // "⌥" / "Alt"
        shift: z.string().min(1), // "⇧" / "Shift"
      })
      .meta({ title: "ModGlyphs" }),
    trayName: z.string().min(1),
    credentialStoreName: z.string().min(1), // "Keychain" / "Credential Manager"
    windowControlsSide: z.enum(["left", "right"]),
    hasMacHotkeyOnboarding: z.boolean(),
  })
  .meta({ title: "PlatformInfo" });
export type PlatformInfo = z.output<typeof PlatformInfoSchema>;

const EmptySchema = z.object({}).meta({ title: "Empty" });
const IdRefSchema = z.object({ id: UlidSchema }).meta({ title: "IdRef" });

// ---------------------------------------------------------------------------
// Per-command request schemas
// ---------------------------------------------------------------------------

const NoteCreateRequest = z
  .object({
    title: z.string().optional(),
    body: z.string(),
    tags: z.array(z.string()).optional(),
  })
  .meta({ title: "NoteCreateRequest" });
const NoteGetRequest = z
  .object({ id: UlidSchema })
  .meta({ title: "NoteGetRequest" });
const NoteListRequest = z
  .object({
    tag: z.string().optional(),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  })
  .meta({ title: "NoteListRequest" });
const NoteUpdateRequest = z
  .object({
    id: UlidSchema,
    rev: z.number().int().nonnegative(),
    title: z.string().optional(),
    body: z.string().optional(),
    tags: z.array(z.string()).optional(),
  })
  .meta({ title: "NoteUpdateRequest" });
/**
 * Wave 2: set or clear (`null`) a note's color. Not rev-checked, like
 * `actions.toggle`; the rev moves so views re-read, but `updatedAt` stays:
 * a color is not an edit, so the note keeps its date and its place.
 */
const NoteSetColorRequest = z
  .object({ id: UlidSchema, color: NoteColorSchema.nullable() })
  .meta({ title: "NoteSetColorRequest" });
const NoteSearchRequest = z
  .object({
    query: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .meta({ title: "NoteSearchRequest" });

/**
 * Total note count (task 11, FR-10 "count matches the store"). Optional tag
 * narrows to notes carrying the tag — mirrors `note.list`'s filter so the
 * list header stays consistent when a tag filter is active.
 */
const NoteCountRequest = z
  .object({ tag: z.string().optional() })
  .meta({ title: "NoteCountRequest" });
const NoteCountValue = z
  .object({ count: z.number().int().nonnegative() })
  .meta({ title: "NoteCountValue" });

const NoteListDeletedValue = z
  .object({ notes: z.array(DeletedNoteSchema) })
  .meta({ title: "NoteListDeletedValue" });
const NotePurgeRequest = z
  .object({
    id: UlidSchema.optional(),
    all: z.boolean().optional(),
  })
  .meta({
    title: "NotePurgeRequest",
    description:
      "Hard-delete one soft-deleted note by id, or all soft-deleted notes when all is true",
  });
const NotePurgeValue = z
  .object({ purged: z.number().int().nonnegative() })
  .meta({ title: "NotePurgeValue" });

// Wave 2B (Rich Input Phase 1): local blob attachments backed by SQLite
// migration v9 (`attachments`) and served via the `neutron-asset` protocol.
export const AttachmentMimeSchema = z
  .enum(["image/png", "image/jpeg", "image/webp", "image/gif"])
  .meta({ title: "AttachmentMime" });
export type AttachmentMime = z.output<typeof AttachmentMimeSchema>;

export const AttachmentInfoSchema = z
  .object({
    id: UlidSchema,
    noteId: UlidSchema,
    mime: AttachmentMimeSchema,
    byteSize: z.number().int().nonnegative(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    url: z.string().min(1),
    createdAt: DateTimeSchema,
  })
  .meta({ title: "AttachmentInfo" });
export type AttachmentInfo = z.output<typeof AttachmentInfoSchema>;

const AttachmentPutRequest = z
  .object({
    noteId: UlidSchema,
    mime: AttachmentMimeSchema,
    dataBase64: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  })
  .meta({ title: "AttachmentPutRequest" });
const AttachmentPutValue = z
  .object({
    id: UlidSchema,
    url: z.string().min(1),
    mime: AttachmentMimeSchema,
    byteSize: z.number().int().nonnegative(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  })
  .meta({ title: "AttachmentPutValue" });

const AttachmentListRequest = z
  .object({ noteId: UlidSchema })
  .meta({ title: "AttachmentListRequest" });
const AttachmentListValue = z
  .object({ attachments: z.array(AttachmentInfoSchema) })
  .meta({ title: "AttachmentListValue" });

const AttachmentDeleteRequest = z
  .object({ id: UlidSchema })
  .meta({ title: "AttachmentDeleteRequest" });
const AttachmentDeleteValue = z
  .object({ id: UlidSchema, deleted: z.boolean() })
  .meta({ title: "AttachmentDeleteValue" });

// Wave 4A (Rich Input Phase 3): `#project` tags and `@person` / `@note`
// mentions. The note body's Markdown is the truth; the host indexes it into
// the v10 `relations` table on every save. Main window only.
export const RelationKindSchema = z
  .enum(["project", "person", "note"])
  .meta({ title: "RelationKind" });
export type RelationKind = z.output<typeof RelationKindSchema>;

const RelationsSuggestRequest = z
  .object({ kind: RelationKindSchema, prefix: z.string().max(64) })
  .meta({
    title: "RelationsSuggestRequest",
    description:
      "Suggest tags, people or notes whose key (or note title) matches the typed prefix",
  });
export const RelationSuggestionSchema = z
  .object({
    /** Lowercase token key to insert after `#` / `@` (a note's `@handle`). */
    key: z.string().min(1).max(64),
    /** Display text: the key, or the note title. */
    label: z.string(),
    /** Live notes using the tag or mentioning the person (0 for notes). */
    count: z.number().int().nonnegative(),
    noteId: UlidSchema.optional(),
  })
  .meta({ title: "RelationSuggestion" });
export type RelationSuggestion = z.output<typeof RelationSuggestionSchema>;
const RelationsSuggestValue = z
  .object({ items: z.array(RelationSuggestionSchema) })
  .meta({ title: "RelationsSuggestValue" });

const RelationsQueryRequest = z
  .object({
    targetKind: RelationKindSchema,
    /** Lowercase tag or handle; a note target's ULID. */
    targetKey: z.string().min(1).max(64),
  })
  .meta({ title: "RelationsQueryRequest" });
export const RelatedNoteSchema = z
  .object({
    noteId: UlidSchema,
    noteTitle: z.string(),
    updatedAt: DateTimeSchema,
  })
  .meta({ title: "RelatedNote" });
export type RelatedNote = z.output<typeof RelatedNoteSchema>;
export const RelatedBlockSchema = z
  .object({
    noteId: UlidSchema,
    noteTitle: z.string(),
    /** 0-based line of the note body the bullet is on (jump-to-block). */
    blockIndex: z.number().int().nonnegative(),
    blockSnippet: z.string(),
  })
  .meta({ title: "RelatedBlock" });
export type RelatedBlock = z.output<typeof RelatedBlockSchema>;
const RelationsQueryValue = z
  .object({
    notes: z.array(RelatedNoteSchema),
    blocks: z.array(RelatedBlockSchema),
  })
  .meta({ title: "RelationsQueryValue" });

// Wave 3A: the lifetime capture counter (schema v4 `counters`), read-only.
// Settings -> Companion shows it and the re-pick milestone keys off it.
// Companion progression adds the lifetime notes (each once it has text) and
// finished actions the points are computed from (note 1, action 5, in the UI).
const CaptureStatsValue = z
  .object({
    lifetimeCaptures: z.number().int().nonnegative(),
    notes: z.number().int().nonnegative(),
    actionsDone: z.number().int().nonnegative(),
  })
  .meta({ title: "CaptureStatsValue" });

/** One pasted image in `capture.save` (allowlisted MIME, standard base64). */
export const CaptureAttachmentSchema = z
  .object({ mime: AttachmentMimeSchema, dataBase64: z.string().min(1) })
  .meta({ title: "CaptureAttachment" });
export type CaptureAttachment = z.output<typeof CaptureAttachmentSchema>;

const CaptureSaveRequest = z
  .object({
    body: z.string(),
    source: z.enum(["hotkey", "tray", "cli", "main"]).optional(),
    // Task 10 capture variants (parity inventory pattern list; notebook targeting
    // deferred — see docs/decisions/2026-09-30-autonomous-build-decisions.md).
    tags: z.array(z.string().min(1)).max(32).optional(),
    material: z.enum(["clipboard", "selection"]).optional(),
    enrich: z.boolean().optional(),
    // Capture image paste: images pasted into the capture window, saved in
    // the same transaction as the note (the host validates MIME, magic bytes
    // and size, and appends a `neutron-asset://` line per image to the body).
    attachments: z.array(CaptureAttachmentSchema).max(8).optional(),
  })
  .meta({ title: "CaptureSaveRequest" });
/** `seq`: the last `capture.summoned` seq the view saw (see that event). */
const CaptureTuckRequest = z
  .object({ seq: z.number().int().min(1).optional() })
  .meta({ title: "CaptureTuckRequest" });
/**
 * `main.pin`: while pinned, the Open Spark key only brings the main window
 * forward and never hides it (first-run onboarding pins it, so trying the key
 * cannot hide the screen being set up). Process state: a restart unpins.
 */
const MainPinRequest = z
  .object({ pinned: z.boolean() })
  .meta({ title: "MainPinRequest" });
/**
 * `companion.copy_gif`: put Mur's GIF on the clipboard as a file (so chats and
 * Explorer paste the animation) plus a PNG still (for apps that paste images).
 * Standard base64, like `dataBase64` in `capture.save`. Windows only for now.
 */
const CompanionCopyGifRequest = z
  .object({ gifBase64: z.string().min(1), pngBase64: z.string().min(1) })
  .meta({ title: "CompanionCopyGifRequest" });
const CaptureDismissRequest = z
  .object({ draftId: UlidSchema.optional() })
  .meta({ title: "CaptureDismissRequest" });

export const SettingsPatchSchema = z
  .object({
    hotkeys: z.array(HotkeyBindingSchema).optional(),
    timezone: z.string().optional(),
    // Task 16: the first-run onboarding flow stamps this when it
    // completes; the whole first-run sequence gates on it.
    onboardingCompletedAt: z.string().optional(),
    // H18: "Not now" on the carry-over screen stamps this, so the screen
    // stops reappearing; the carry-over stays available in Settings.
    carryoverCompletedAt: z.string().optional(),
    appearance: AppearanceSchema.optional(),
    motion: MotionPreferenceSchema.optional(),
    defaultProviderId: z.string().min(1).optional(),
    companion: CompanionSchema.optional(),
    colorNames: ColorNamesSchema.optional(),
    // Companion progression: the look replaces the saved one whole; prestige
    // lower than the saved one is refused.
    prestige: PrestigeSchema.optional(),
    murLook: MurLookSchema.optional(),
    // Actions' click and chime; absent is on.
    sounds: z.boolean().optional(),
  })
  .meta({ title: "SettingsPatch" });

const SettingsUpdateRequest = z
  .object({ rev: z.number().int().nonnegative(), patch: SettingsPatchSchema })
  .meta({ title: "SettingsUpdateRequest" });

const HotkeyRebindRequest = z
  .object({ bindings: z.array(HotkeyBindingSchema).min(1) })
  .meta({
    title: "HotkeyRebindRequest",
    description: "N bindings (PF-2), not one",
  });

/**
 * Task 16 (CAP-13): launch-at-login toggle. The OS is the source of truth;
 * `autostart.status` reads the real state, `autostart.set` changes it.
 */
const AutostartSetRequest = z
  .object({ enabled: z.boolean() })
  .meta({ title: "AutostartSetRequest" });

/**
 * Task 16 (CAP-13): open a System Settings pane (macOS S17 explainer).
 * The pane is a closed enum — the host maps it to the exact deep link;
 * arbitrary URLs can never be opened through this command.
 */
const SystemOpenSettingsRequest = z
  .object({ pane: z.enum(["keyboard", "accessibility"]) })
  .meta({ title: "SystemOpenSettingsRequest" });

// ---------------------------------------------------------------------------
// Per-command value (ok) schemas
// ---------------------------------------------------------------------------

// Task 19 (CAP-11/FR-23): action items. One item extracted from a note's
// meta["actions"]; `noteId`/`noteTitle` let the view jump to the source.
const ActionItemSchema = z
  .object({
    id: z.string().min(1),
    noteId: UlidSchema,
    noteTitle: z.string(),
    text: z.string().min(1),
    // The lines it stands for, when more than one (a several-lines action).
    lines: z.array(z.string().min(1)).min(2).optional(),
    due: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    done: z.boolean(),
    doneAt: DateTimeSchema.optional(),
    order: z.number().int(),
    // Local `YYYY-MM-DD`: the item's stored `createdAt`, else the day its
    // note was created.
    createdAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    // The note's colour (its `meta.color`); absent when it has none.
    color: NoteColorSchema.optional(),
  })
  .meta({ title: "ActionItem" });
export type ActionItem = z.output<typeof ActionItemSchema>;

// Open items by due date against the local today: overdue (before today),
// dueSoon (today through today+6), later, undated.
const ActionGroupSchema = z
  .object({
    overdue: z.array(ActionItemSchema),
    dueSoon: z.array(ActionItemSchema),
    later: z.array(ActionItemSchema),
    undated: z.array(ActionItemSchema),
  })
  .meta({ title: "ActionGroup" });

// `done` holds every completed item (kept forever), newest `doneAt` first.
const ActionsListValue = z
  .object({ groups: ActionGroupSchema, done: z.array(ActionItemSchema) })
  .meta({ title: "ActionsListValue" });

const ActionsToggleRequest = z
  .object({
    noteId: UlidSchema,
    actionId: z.string().min(1),
    done: z.boolean(),
  })
  .meta({ title: "ActionsToggleRequest" });

const ActionsReorderRequest = z
  .object({
    noteId: UlidSchema,
    actionId: z.string().min(1),
    direction: z.enum(["up", "down"]),
  })
  .meta({ title: "ActionsReorderRequest" });

// Set (a `YYYY-MM-DD` date) or clear (`null`) an action item's due date.
const ActionsSetDueRequest = z
  .object({
    noteId: UlidSchema,
    actionId: z.string().min(1),
    due: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
  })
  .meta({ title: "ActionsSetDueRequest" });

// Wave 2 E (line to action): a manual action for a note. The host appends it
// to meta["actions"] and stamps its id, order, createdAt and source.
const ActionsCreateRequest = z
  .object({
    noteId: UlidSchema,
    text: z.string().min(1),
    // The lines it stands for, when more than one (a several-lines action).
    lines: z.array(z.string().min(1)).min(2).optional(),
    due: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .meta({ title: "ActionsCreateRequest" });

// Hide an action (`removed: true`) or bring it back (`false`, Undo). The item
// stays in the note's meta; the host only flips the flag.
const ActionsRemoveRequest = z
  .object({
    noteId: UlidSchema,
    actionId: z.string().min(1),
    removed: z.boolean(),
  })
  .meta({ title: "ActionsRemoveRequest" });

// Forget a note's open actions and removals, find them again, and answer with
// a snapshot of what was there. Sending that snapshot back as `restore` puts
// it back (Undo). `clear: true` instead removes every open action without
// finding any again.
const ActionsResetRequest = z
  .object({
    noteId: UlidSchema,
    restore: z.string().optional(),
    clear: z.boolean().optional(),
  })
  .meta({ title: "ActionsResetRequest" });
const ActionsResetValue = z
  .object({ snapshot: z.string() })
  .meta({ title: "ActionsResetValue" });

// Task 21 (CAP-16/FR-36): export in the documented open format.
// Format spec: neutron/EXPORT-FORMAT.md. Secrets are never exported.
const ExportRunRequest = z
  .object({
    destDir: z.string().min(1),
  })
  .meta({ title: "ExportRunRequest" });
const ExportRunValue = z
  .object({
    manifestPath: z.string().min(1),
    noteCount: z.number().int().nonnegative(),
    fileCount: z.number().int().nonnegative(),
  })
  .meta({ title: "ExportRunValue" });

const NoteListValue = z
  .object({ notes: z.array(NoteSchema), nextCursor: z.string().optional() })
  .meta({ title: "NoteListValue" });
const NoteSearchValue = z
  .object({
    results: z.array(NoteHitSchema),
    total: z.number().int().nonnegative(),
  })
  .meta({ title: "NoteSearchValue" });
/**
 * `capture.save` (H16): the durable note plus the lifetime capture number
 * for the save moment's `N° 0143`. A store counter bumped in the same
 * transaction: it never repeats, and carry-over imports never count.
 */
const CaptureSaveValue = z
  .object({
    note: NoteSchema,
    captureNumber: z.number().int().min(1),
  })
  .meta({ title: "CaptureSaveValue" });
const CaptureDismissValue = z
  .object({ dismissed: z.literal(true) })
  .meta({ title: "CaptureDismissValue" });
const CaptureTuckValue = z
  .object({ tucked: z.literal(true) })
  .meta({ title: "CaptureTuckValue" });
const MainPinValue = z
  .object({ pinned: z.boolean() })
  .meta({ title: "MainPinValue" });
/** `tray.blink` (H4): the tray companion blinks once, as a save moment fades. */
const TrayBlinkValue = z
  .object({ blinked: z.literal(true) })
  .meta({ title: "TrayBlinkValue" });
/**
 * Task 11: the main window summons the capture window (parity KEY-04, `n` in
 * the inbox). The host shows the pre-created window and emits
 * `capture.summoned` with source `"main"`, exactly like the tray path.
 */
const CaptureSummonValue = z
  .object({ summoned: z.literal(true) })
  .meta({ title: "CaptureSummonValue" });
const HotkeyRebindValue = z
  .object({ bindings: z.array(HotkeyBindingSchema) })
  .meta({ title: "HotkeyRebindValue" });
/** Task 16 (CAP-13): launch-at-login state after `autostart.set`. */
const AutostartValue = z
  .object({ enabled: z.boolean() })
  .meta({ title: "AutostartValue" });
/** Task 16 (CAP-13): whether the host opened the requested settings pane. */
const SystemOpenSettingsValue = z
  .object({ opened: z.boolean() })
  .meta({ title: "SystemOpenSettingsValue" });

/**
 * N4 / H20 (S17): live macOS Accessibility permission status
 * (`AXIsProcessTrusted()`). Non-macOS hosts return `"not_applicable"`.
 */
export const AccessibilityStatusSchema = z
  .enum(["granted", "denied", "not_applicable"])
  .meta({ title: "AccessibilityStatus" });
export type AccessibilityStatus = z.output<typeof AccessibilityStatusSchema>;

const SystemAccessibilityStatusValue = z
  .object({ status: AccessibilityStatusSchema })
  .meta({ title: "SystemAccessibilityStatusValue" });

/**
 * N4 / H20 (S17): flush durable state and relaunch the app so newly granted
 * macOS Accessibility permissions take effect for global hotkeys.
 */
const SystemRestartValue = z
  .object({ restarted: z.literal(true) })
  .meta({ title: "SystemRestartValue" });

// ---------------------------------------------------------------------------
// Signed-feed updater (task 17, CAP-18)
// ---------------------------------------------------------------------------

/**
 * UI-reported busy states that gate update restart (task 17.4).
 * Capture visibility is host-tracked; the review sheet reports via
 * `update.hold` / `update.unhold`. Enrich runs are derived host-side
 * from in-flight runs (no lease needed).
 */
export const UpdateLeaseKindSchema = z.enum(["capture", "review"]).meta({
  title: "UpdateLeaseKind",
});

export const UpdateStateSchema = z
  .enum([
    "idle",
    "checking",
    "available",
    "downloading",
    "staged",
    "applying",
    "failed",
  ])
  .meta({ title: "UpdateState" });

export const UpdateStatusSchema = z
  .object({
    state: UpdateStateSchema,
    currentVersion: z.string().min(1),
    latestVersion: z.string().optional(),
    stagedVersion: z.string().optional(),
    busyLeaseCount: z.number().int().nonnegative(),
    enrichBusy: z.boolean(),
    rollbackAvailable: z.boolean(),
    lastCheckAt: DateTimeSchema.optional(),
    error: z.string().optional(),
  })
  .meta({ title: "UpdateStatus" });

export const UpdateHoldRequest = z
  .object({ kind: UpdateLeaseKindSchema })
  .meta({ title: "UpdateHoldRequest" });

/**
 * Result of `update.apply` (the consent command). `applied: false` with
 * a `deferredReason` means the restart was NOT performed — the UI keeps
 * polling `update.status` and re-prompts when idle.
 */
export const UpdateApplyValue = z
  .object({
    applied: z.boolean(),
    deferredReason: z.string().optional(),
  })
  .meta({ title: "UpdateApplyValue" });

export const SystemUninstallValue = z
  .object({ uninstalled: z.boolean() })
  .meta({ title: "SystemUninstallValue" });

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/** Domains reserved for future ports (EP-1). No command may use them. */
export const RESERVED_COMMAND_DOMAINS = ["verifier", "integration"] as const;

function entry<Req extends z.ZodType, Val extends z.ZodType>(
  request: Req,
  value: Val,
) {
  return { request, result: neutronResult(value) };
}

export const CommandRegistry = {
  "note.create": entry(NoteCreateRequest, NoteSchema),
  "note.get": entry(NoteGetRequest, NoteSchema),
  "note.list": entry(NoteListRequest, NoteListValue),
  "note.update": entry(NoteUpdateRequest, NoteSchema),
  "note.set_color": entry(NoteSetColorRequest, NoteSchema),
  // H17: `note.delete` marks the note deleted (the host purges it after 30
  // days); `note.restore` clears the mark, so the delete toast can offer Undo.
  "note.delete": entry(IdRefSchema, IdRefSchema),
  "note.restore": entry(IdRefSchema, IdRefSchema),
  "note.list_deleted": entry(EmptySchema, NoteListDeletedValue),
  "note.purge": entry(NotePurgeRequest, NotePurgeValue),
  "note.search": entry(NoteSearchRequest, NoteSearchValue),
  "note.count": entry(NoteCountRequest, NoteCountValue),
  // Wave 2B (Rich Input Phase 1): local image attachments (main window only).
  "attachment.put": entry(AttachmentPutRequest, AttachmentPutValue),
  "attachment.list": entry(AttachmentListRequest, AttachmentListValue),
  "attachment.delete": entry(AttachmentDeleteRequest, AttachmentDeleteValue),
  // Wave 4A (Rich Input Phase 3): tag / mention index (main window only).
  "relations.suggest": entry(RelationsSuggestRequest, RelationsSuggestValue),
  "relations.query": entry(RelationsQueryRequest, RelationsQueryValue),
  "capture.save": entry(CaptureSaveRequest, CaptureSaveValue),
  // Wave 3A: lifetime captures (main window only).
  "capture.stats": entry(EmptySchema, CaptureStatsValue),
  "capture.dismiss": entry(CaptureDismissRequest, CaptureDismissValue),
  // H1: leave the capture window. In one main-thread turn the host returns
  // focus to the recorded app (only while capture is still foreground),
  // hides the window and releases the capture lease. The UI never hides it.
  // A tuck whose seq is older than the last summon is stale and does nothing.
  "capture.tuck": entry(CaptureTuckRequest, CaptureTuckValue),
  "capture.summon": entry(EmptySchema, CaptureSummonValue),
  "tray.blink": entry(EmptySchema, TrayBlinkValue),
  "main.pin": entry(MainPinRequest, MainPinValue),
  "companion.copy_gif": entry(CompanionCopyGifRequest, EmptySchema),
  "settings.get": entry(EmptySchema, SettingsSchema),
  "settings.update": entry(SettingsUpdateRequest, SettingsSchema),
  "hotkey.rebind": entry(HotkeyRebindRequest, HotkeyRebindValue),
  "autostart.set": entry(AutostartSetRequest, AutostartValue),
  "autostart.status": entry(EmptySchema, AutostartValue),
  "system.open_settings": entry(
    SystemOpenSettingsRequest,
    SystemOpenSettingsValue,
  ),
  "system.accessibility_status": entry(
    EmptySchema,
    SystemAccessibilityStatusValue,
  ),
  "system.restart": entry(EmptySchema, SystemRestartValue),
  "app.platform": entry(EmptySchema, PlatformInfoSchema),
  // Signed-feed updater (task 17, CAP-18). The host owns the whole
  // pipeline: 6 h cadence checks, minisign verify-before-stage,
  // busy-lease + consent gated restart, rollback.
  "update.check": entry(EmptySchema, UpdateStatusSchema),
  // Explicit consent-gated download: verify-before-stage happens inside
  // the driver. `update.check` never downloads on its own.
  "update.download": entry(EmptySchema, UpdateStatusSchema),
  "update.status": entry(EmptySchema, UpdateStatusSchema),
  "update.hold": entry(UpdateHoldRequest, UpdateStatusSchema),
  "update.unhold": entry(UpdateHoldRequest, UpdateStatusSchema),
  "update.apply": entry(EmptySchema, UpdateApplyValue),
  "update.defer": entry(EmptySchema, UpdateStatusSchema),
  "update.rollback": entry(EmptySchema, UpdateStatusSchema),
  // In-app uninstall (task 17.5): removes autostart + hotkey
  // registration, keeps notes/data. macOS trashes the .app; Windows
  // launches the NSIS uninstaller.
  "system.uninstall": entry(EmptySchema, SystemUninstallValue),
  // Actions (task 19, CAP-11/FR-23): action items extracted from notes.
  // The host owns grouping (due-date buckets), toggle, reorder and due
  // dates; the UI renders groups and drives keyboard interaction.
  "actions.list": entry(EmptySchema, ActionsListValue),
  "actions.toggle": entry(ActionsToggleRequest, ActionItemSchema),
  "actions.reorder": entry(ActionsReorderRequest, ActionItemSchema),
  "actions.set_due": entry(ActionsSetDueRequest, ActionItemSchema),
  "actions.create": entry(ActionsCreateRequest, ActionItemSchema),
  "actions.remove": entry(ActionsRemoveRequest, ActionItemSchema),
  "actions.reset": entry(ActionsResetRequest, ActionsResetValue),
  // Export (task 21, CAP-16/FR-36): documented open format. Notes →
  // Markdown + YAML frontmatter (one file per note); app data →
  // manifest.json. Secrets are NEVER exported (see neutron/EXPORT-FORMAT.md).
  // Stable has no import.
  "export.run": entry(ExportRunRequest, ExportRunValue),
} as const;

export type CommandName = keyof typeof CommandRegistry;
export const COMMAND_NAMES = Object.keys(CommandRegistry) as CommandName[];

/**
 * Map a contract command name to its Tauri command name.
 *
 * Contract commands are dotted (`note.create`, AD-4) but Rust identifiers —
 * and therefore Tauri command names — cannot contain dots (tauri-macros
 * renames argument names only, never the command name). Each contract
 * command `<domain>.<verb>` is served by the `#[tauri::command]` handler
 * `<domain>_<verb>` (e.g. `note.create` → `note_create`, registered in
 * `host/tauri/src-tauri/src/dispatcher.rs`). The concrete Tauri binding
 * (`ui/src/ipc.ts`) applies this mapping; the per-command capability
 * grants live in `host/tauri/src-tauri/permissions/ipc.toml`.
 */
export function toHandlerName(command: string): string {
  return command.split(".").join("_");
}

export type CommandRequest<K extends CommandName> = z.input<
  (typeof CommandRegistry)[K]["request"]
>;
export type CommandResult<K extends CommandName> = z.output<
  (typeof CommandRegistry)[K]["result"]
>;
/** The unwrapped ok-value type for a command. */
export type CommandValue<K extends CommandName> = Extract<
  CommandResult<K>,
  { ok: true }
>["value"];
