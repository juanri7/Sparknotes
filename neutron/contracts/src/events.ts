/**
 * Event schemas: `<domain>.<pastParticiple>` (EP-1).
 *
 * Events are ADDITIVE ONLY: new events may be added, but an existing event is
 * never removed or reshaped — a shape change ships as a new event name.
 * Enforced by `events.test.ts` (snapshot of the event name set).
 */
import { z } from "zod";
import {
  HotkeyBindingSchema,
  ProposalStatusSchema,
  UlidSchema,
  DateTimeSchema,
} from "./commands.js";
import { NeutronErrorSchema } from "./errors.js";
import { IPC_VERSION } from "./envelope.js";

export const NoteChangedPayload = z
  .object({
    noteId: UlidSchema,
    rev: z.number().int().nonnegative(),
    change: z.enum(["created", "updated", "deleted"]),
  })
  .meta({ title: "NoteChangedPayload" });

export const ProposalChangedPayload = z
  .object({
    proposalId: UlidSchema,
    noteId: UlidSchema,
    status: ProposalStatusSchema,
  })
  .meta({ title: "ProposalChangedPayload" });

/**
 * Coalesced progress: the host collapses rapid updates and emits the latest
 * per `seq` per noteId; views render the highest seq seen.
 */
export const EnrichProgressPayload = z
  .object({
    noteId: UlidSchema,
    stage: z.string().min(1),
    progress: z.number().min(0).max(1),
    seq: z.number().int().nonnegative(),
  })
  .meta({ title: "EnrichProgressPayload" });

/**
 * Carry-over import progress (task 15, CAP-15). Emitted per phase while
 * `carryover.run` imports; `completed`/`total` count items in the current
 * phase. `currentId` is a legacy note id or key name — never key material.
 */
export const CarryoverProgressPayload = z
  .object({
    phase: z.enum(["notes", "settings", "keys", "verify"]),
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    currentId: z.string().optional(),
  })
  .meta({ title: "CarryoverProgressPayload" });

/**
 * Terminal enrichment signal (task 13, CAP-9). `proposalId` is present only
 * on `completed`; `error` only on `failed`. `cancelled` carries neither.
 */
export const EnrichDonePayload = z
  .object({
    noteId: UlidSchema,
    runId: z.string().min(1),
    status: z.enum(["completed", "failed", "cancelled"]),
    proposalId: UlidSchema.optional(),
    error: NeutronErrorSchema.optional(),
  })
  .meta({ title: "EnrichDonePayload" });

export const SettingsChangedPayload = z
  .object({ rev: z.number().int().nonnegative() })
  .meta({ title: "SettingsChangedPayload" });

export const HotkeyStatusPayload = z
  .object({
    bindings: z.array(HotkeyBindingSchema),
    conflicts: z.array(
      z
        .object({ binding: z.string(), reason: z.string() })
        .meta({ title: "HotkeyConflict" }),
    ),
  })
  .meta({ title: "HotkeyStatusPayload" });

/**
 * Capture summon (task 10, FR-7): the host emits this on the main thread
 * BEFORE showing the capture window so the view knows which summon path
 * opened it (hotkey vs tray "New capture" vs main-window `n`) and can tag
 * the save's `source`. `seq` numbers the summons; the view echoes the last
 * one in `capture.tuck`, so a tuck that crossed a newer summon (the hotkey
 * pressed as the moment ends) doesn't hide the window that summon showed.
 */
export const CaptureSummonedPayload = z
  .object({
    source: z.enum(["hotkey", "tray", "main"]),
    seq: z.number().int().min(1).optional(),
  })
  .meta({ title: "CaptureSummonedPayload" });

/**
 * Open Spark (the `app.toggle` hotkey): the host showed the main window on
 * the Inbox (`visible: true`) or hid it (`false`). The shell goes to the
 * Inbox on a show; onboarding and Settings use it to confirm the key works.
 */
export const MainToggledPayload = z
  .object({ visible: z.boolean() })
  .meta({ title: "MainToggledPayload" });

/**
 * Signed-feed updater events (task 17, CAP-18). The UI polls
 * `update.status`, but these events let it react promptly.
 */
export const UpdateAvailablePayload = z
  .object({ version: z.string().min(1) })
  .meta({ title: "UpdateAvailablePayload" });

export const UpdateProgressPayload = z
  .object({
    version: z.string().min(1),
    progress: z.number().min(0).max(1),
  })
  .meta({ title: "UpdateProgressPayload" });

export const UpdateReadyPayload = z
  .object({ version: z.string().min(1) })
  .meta({ title: "UpdateReadyPayload" });

export const UpdateAppliedPayload = z
  .object({ version: z.string().min(1), healthy: z.boolean() })
  .meta({ title: "UpdateAppliedPayload" });

export const EventRegistry = {
  "note.changed": NoteChangedPayload,
  "proposal.changed": ProposalChangedPayload,
  "enrich.progress": EnrichProgressPayload,
  "enrich.done": EnrichDonePayload,
  "carryover.progress": CarryoverProgressPayload,
  "settings.changed": SettingsChangedPayload,
  "hotkey.status": HotkeyStatusPayload,
  "capture.summoned": CaptureSummonedPayload,
  "main.toggled": MainToggledPayload,
  "update.available": UpdateAvailablePayload,
  "update.progress": UpdateProgressPayload,
  "update.ready": UpdateReadyPayload,
  "update.applied": UpdateAppliedPayload,
} as const;

export type EventName = keyof typeof EventRegistry;
export const EVENT_NAMES = Object.keys(EventRegistry) as EventName[];

/**
 * The Tauri channel an event travels on. Tauri 2 accepts only
 * `[A-Za-z0-9-/:_]` in event names, so the contract's dotted name
 * (`note.changed`) is sent as `note:changed`; the envelope's `name` keeps
 * the contract name. The host maps the same way (`wire::tauri_channel`).
 */
export function toEventChannel(name: string): string {
  return name.split(".").join(":");
}
export type EventPayload<K extends EventName> = z.output<
  (typeof EventRegistry)[K]
>;

/** Wire envelope for every event. */
export const EventEnvelopeSchema = z
  .object({
    v: z.literal(IPC_VERSION),
    // Derived from the registry so the two cannot drift: a hand-kept copy
    // lacked `carryover.progress`, and `parseEvent` threw on it.
    name: z.enum(Object.keys(EventRegistry) as [EventName, ...EventName[]]),
    at: DateTimeSchema,
    payload: z.unknown(),
  })
  .meta({ title: "EventEnvelope" });
export type EventEnvelope = z.output<typeof EventEnvelopeSchema>;

/** A parsed event envelope as a discriminated union over the event name. */
export type ParsedEvent = {
  [K in EventName]: {
    v: typeof IPC_VERSION;
    name: K;
    at: string;
    payload: EventPayload<K>;
  };
}[EventName];

/** Parse and validate a raw event envelope, returning the typed envelope. */
export function parseEvent(raw: unknown): ParsedEvent {
  const env = EventEnvelopeSchema.parse(raw);
  const payloadSchema: z.ZodType = EventRegistry[env.name];
  return {
    v: env.v,
    name: env.name,
    at: env.at,
    payload: payloadSchema.parse(env.payload),
  } as ParsedEvent;
}
