/**
 * A fake `ShellHost` for the shell tests: an in-memory note store and a
 * settings document that behaves like the host's (rev-checked updates, a
 * `stale_proposal` that reports the real rev in `actualRev`, and a
 * `settings.changed` event after a write).
 *
 * And the actions side: `actions.list` (local-date groups, done newest
 * first), `actions.create`, `actions.toggle`, `actions.remove`,
 * `actions.reset` and `actions.set_due` over each
 * note's `meta.actions`, saving the note and emitting `note.changed` like the
 * host.
 * A handler set with `on` wins over these.
 */
import { vi } from "vitest";
import {
  CommandError,
  type ActionItem,
  type AttachmentInfo,
  type AttachmentMime,
  type Note,
  type PlatformInfo,
  type Settings,
} from "@neutron/contracts";
import type {
  CaptureSummoned,
  MainToggled,
  HotkeyStatus,
  NoteChanged,
  SettingsChanged,
  ShellHost,
  UpdateEvent,
} from "../host.js";
import { noteColor } from "./colors.js";
import { localDay } from "./due.js";

type Action = Record<string, unknown>;

const actionsOf = (v: unknown): Action[] =>
  Array.isArray(v) ? (v as Action[]) : [];

export const PLATFORM: PlatformInfo = {
  os: "windows",
  arch: "x86_64",
  appVersion: "0.0.0",
  modGlyphs: { mod: "Ctrl", alt: "Alt", shift: "Shift" },
  trayName: "notification area",
  credentialStoreName: "Credential Manager",
  windowControlsSide: "right",
  hasMacHotkeyOnboarding: false,
};

export function note(
  n: number,
  title: string,
  body: string,
  extra: Partial<Note> = {},
): Note {
  return {
    id: `01K6N9T5QZ${String(n).padStart(16, "0")}`,
    rev: 1,
    title,
    body,
    tags: [],
    createdAt: "2026-09-30T00:00:00.000Z",
    updatedAt: "2026-09-30T00:00:00.000Z",
    ...extra,
  };
}

export function defaultSettings(): Settings {
  return {
    version: 1,
    rev: 3,
    hotkeys: [{ id: "capture", action: "capture.quick", keys: "F2" }],
    providers: [],
    // First run is done unless a test says otherwise.
    carryoverCompletedAt: "2026-09-30T00:00:00.000Z",
    onboardingCompletedAt: "2026-09-30T00:00:00.000Z",
    appearance: {
      textStep: 3,
      density: "comfortable",
      theme: "light",
      skin: "gallery",
    },
    motion: "system",
  };
}

export interface ShellFake {
  host: ShellHost;
  calls: { command: string; request: unknown }[];
  /** The host's copy of settings. */
  settings: Settings;
  /** Another writer moves the rev (hotkey.rebind, carry-over). */
  bumpRev: () => void;
  /** Make the next `settings.update` fail with this error. */
  failNextUpdate: (e: Error) => void;
  /** Another writer saves this note: its rev moves. */
  bumpNote: (id: string) => void;
  /** Make the next `note.update` fail with this error. */
  failNextNoteUpdate: (e: Error) => void;
  /** Make the next `note.delete` fail with this error. */
  failNextDelete: (e: Error) => void;
  /** `settings.get` never answers (the window is still starting up). */
  holdSettings: () => void;
  /** Make `capture.summon` fail. */
  failCapture: () => void;
  emitNote: (p: NoteChanged) => void;
  emitSettings: (rev: number) => void;
  /** The host summoned the capture window by this path (H19). */
  emitSummoned: (source: "hotkey" | "tray" | "main") => void;
  /** The Open Spark hotkey showed (`true`) or hid (`false`) the main window. */
  emitMainToggled: (visible: boolean) => void;
  /** A `hotkey.status` event (a registration the OS refused, or all clear). */
  emitHotkeyStatus: (p: HotkeyStatus) => void;
  /** An updater event (`update.available` / `progress` / `ready` / `applied`). */
  emitUpdate: (e: UpdateEvent) => void;
  /**
   * Answers a command the shell fake doesn't know (autostart, ...). A handler may return a promise, or throw.
   */
  on: (command: string, handler: (request: never) => unknown) => void;
  /** Calls of one command, in order. */
  of: (command: string) => unknown[];
  /** The note as the host holds it. */
  noteOf: (id: string) => Note;
  /** Notes `note.delete` marked, by id: out of every read, until `note.restore`. */
  trash: Map<string, Note>;
  /** `Mod+W` asked the entry to close the window, this many times. */
  closed: () => number;
}

export function makeShellFake(
  initial: Note[] = [],
  settings: Settings = defaultSettings(),
): ShellFake {
  const store = new Map(initial.map((n) => [n.id, { ...n }]));
  const trash = new Map<string, Note>();
  const trashDeletedAt = new Map<string, string>();
  let trashTick = 0;
  let closes = 0;
  const calls: ShellFake["calls"] = [];
  const settingsHandlers = new Set<(p: SettingsChanged) => void>();
  const noteHandlers = new Set<(p: NoteChanged) => void>();
  const summonHandlers = new Set<(p: CaptureSummoned) => void>();
  const toggleHandlers = new Set<(p: MainToggled) => void>();
  const hotkeyHandlers = new Set<(p: HotkeyStatus) => void>();
  const updateHandlers = new Set<(e: UpdateEvent) => void>();
  const handlers = new Map<string, (request: never) => unknown>();
  let nextUpdateError: Error | null = null;
  let nextNoteError: Error | null = null;
  let nextDeleteError: Error | null = null;
  let captureFails = false;
  let settingsHeld = false;
  const attachments = new Map<string, AttachmentInfo>();
  let attachmentSeq = 0;
  const ATT_ULID = "01K6ATT000";

  const fake = {
    host: undefined as unknown as ShellHost,
    calls,
    settings,
    bumpRev: () => {
      fake.settings = { ...fake.settings, rev: fake.settings.rev + 1 };
    },
    failNextUpdate: (e: Error) => {
      nextUpdateError = e;
    },
    bumpNote: (id: string) => {
      const n = store.get(id);
      if (n) store.set(id, { ...n, rev: n.rev + 1 });
    },
    failNextNoteUpdate: (e: Error) => {
      nextNoteError = e;
    },
    failNextDelete: (e: Error) => {
      nextDeleteError = e;
    },
    holdSettings: () => {
      settingsHeld = true;
    },
    failCapture: () => {
      captureFails = true;
    },
    emitNote: (p: NoteChanged) => {
      noteHandlers.forEach((h) => {
        h(p);
      });
    },
    emitSummoned: (source: "hotkey" | "tray" | "main") => {
      summonHandlers.forEach((h) => {
        h({ source });
      });
    },
    emitMainToggled: (visible: boolean) => {
      toggleHandlers.forEach((h) => {
        h({ visible });
      });
    },
    emitHotkeyStatus: (p: HotkeyStatus) => {
      hotkeyHandlers.forEach((h) => {
        h(p);
      });
    },
    emitUpdate: (e: UpdateEvent) => {
      updateHandlers.forEach((h) => {
        h(e);
      });
    },
    on: (command: string, handler: (request: never) => unknown) => {
      handlers.set(command, handler);
    },
    emitSettings: (rev: number) => {
      settingsHandlers.forEach((h) => {
        h({ rev });
      });
    },
    of: (command: string) =>
      calls.filter((c) => c.command === command).map((c) => c.request),
    noteOf: (id: string) => {
      const n = store.get(id);
      if (!n) throw new Error("no such note");
      return { ...n };
    },
    trash,
    closed: () => closes,
  } satisfies Omit<ShellFake, "host"> & { host: ShellHost };

  // Actions, like the host's actions.rs: items live in a note's meta.actions.
  // Open ones group by due date against the local today (overdue, today
  // through today+6, later, undated); done ones list newest first, kept
  // forever. Create, toggle and set_due save the note with its rev moved.
  const rawActions = (n: Note): Action[] => actionsOf(n.meta?.actions);
  const actionOf = (n: Note, a: Action): ActionItem => ({
    id: a.id as string,
    noteId: n.id,
    noteTitle: n.title,
    text: a.text as string,
    done: a.done === true,
    order: typeof a.order === "number" ? a.order : 0,
    createdAt:
      typeof a.createdAt === "string"
        ? a.createdAt
        : localDay(new Date(n.createdAt)),
    ...(typeof a.due === "string" && { due: a.due }),
    ...(Array.isArray(a.lines) && { lines: a.lines as string[] }),
    ...(typeof a.doneAt === "string" && { doneAt: a.doneAt }),
    ...(noteColor(n) && { color: noteColor(n) }),
  });
  function actionsList() {
    const now = new Date();
    const today = localDay(now);
    const soonEnd = localDay(
      new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6),
    );
    const groups = {
      overdue: [] as ActionItem[],
      dueSoon: [] as ActionItem[],
      later: [] as ActionItem[],
      undated: [] as ActionItem[],
    };
    const done: ActionItem[] = [];
    for (const n of store.values()) {
      for (const a of rawActions(n)) {
        if (a.removed === true) continue;
        const it = actionOf(n, a);
        const due = it.due;
        (it.done
          ? done
          : due === undefined
            ? groups.undated
            : due < today
              ? groups.overdue
              : due <= soonEnd
                ? groups.dueSoon
                : groups.later
        ).push(it);
      }
    }
    for (const g of Object.values(groups)) {
      g.sort(
        (x, y) => (x.due ?? "").localeCompare(y.due ?? "") || x.order - y.order,
      );
    }
    done.sort((x, y) => (y.doneAt ?? "").localeCompare(x.doneAt ?? ""));
    return { groups, done };
  }
  function editAction(command: string, r: Record<string, unknown>) {
    const id = r.noteId as string;
    const n = store.get(id);
    if (!n)
      throw new CommandError({ class: "not_found", resource: "note", id });
    const actions = rawActions(n).map((a) => ({ ...a }));
    const a = actions.find((x) => x.id === r.actionId);
    if (!a) {
      throw new CommandError({
        class: "not_found",
        resource: "action",
        id: r.actionId as string,
      });
    }
    if (command === "actions.remove") {
      if (r.removed === true) a.removed = true;
      else delete a.removed;
    } else if (command === "actions.toggle") {
      a.done = r.done;
      if (r.done === true) a.doneAt = new Date().toISOString();
      else delete a.doneAt;
    } else if (r.due === null) {
      delete a.due;
    } else {
      a.due = r.due;
    }
    return actionOf(saveActions(n, actions), a);
  }
  // actions.create, like actions.rs's append_manual: a manual action after
  // the others, which keep every key as they were.
  function createAction(r: Record<string, unknown>) {
    const id = r.noteId as string;
    const n = store.get(id);
    if (!n)
      throw new CommandError({ class: "not_found", resource: "note", id });
    const text = (r.text as string).trim();
    const due = r.due as string | undefined;
    // localDay rolls a day that doesn't exist (Feb 30) over.
    if (
      text === "" ||
      (due !== undefined && localDay(new Date(`${due}T00:00`)) !== due)
    ) {
      throw new CommandError({ class: "io_failed", op: "actions.create" });
    }
    const actions = rawActions(n);
    // An open action with this text comes back as it is: no write.
    const open = actions.find(
      (a) =>
        a.done !== true && typeof a.text === "string" && a.text.trim() === text,
    );
    if (open) return actionOf(n, open);
    const order =
      Math.max(
        -1,
        ...actions.map((a, i) => (typeof a.order === "number" ? a.order : i)),
      ) + 1;
    const a: Action = {
      id: `act-${String(order)}`,
      text,
      done: false,
      order,
      ...(due !== undefined && { due }),
      createdAt: localDay(),
      source: "manual",
    };
    return actionOf(saveActions(n, [...actions, a]), a);
  }
  // actions.reset forgets the open and removed items (done ones stay), or with
  // `clear` marks the open ones removed; its snapshot is the whole list as
  // JSON, and `restore` puts that back.
  function resetActions(r: Record<string, unknown>) {
    const id = r.noteId as string;
    const n = store.get(id);
    if (!n)
      throw new CommandError({ class: "not_found", resource: "note", id });
    const snapshot = JSON.stringify(rawActions(n));
    const kept =
      typeof r.restore === "string"
        ? (JSON.parse(r.restore) as Action[])
        : r.clear === true
          ? rawActions(n).map((a) =>
              a.done === true ? a : { ...a, removed: true },
            )
          : rawActions(n).filter((a) => a.done === true && a.removed !== true);
    saveActions(n, kept);
    return { snapshot };
  }
  function saveActions(n: Note, actions: Action[]): Note {
    const saved: Note = {
      ...n,
      rev: n.rev + 1,
      updatedAt: new Date().toISOString(),
      meta: { ...n.meta, actions },
    };
    store.set(n.id, saved);
    noteHandlers.forEach((h) => {
      h({ noteId: n.id, rev: saved.rev, change: "updated" });
    });
    return saved;
  }

  function dispatch(
    command: string,
    request: Record<string, unknown>,
  ): unknown {
    switch (command) {
      case "note.list":
        return {
          notes: [...store.values()].sort((a, b) => (a.id < b.id ? 1 : -1)),
        };
      case "note.count":
        return { count: store.size };
      case "note.search": {
        const q = (request.query as string).toLowerCase();
        const hits = [...store.values()].filter((n) =>
          `${n.title}\n${n.body}`.toLowerCase().includes(q),
        );
        return {
          results: hits.map((n) => ({
            id: n.id,
            title: n.title,
            snippet: n.body.slice(0, 40),
            updatedAt: n.updatedAt,
          })),
          total: hits.length,
        };
      }
      case "note.get": {
        const n = store.get(request.id as string);
        if (!n) throw new Error("not_found");
        return { ...n };
      }
      case "note.update": {
        if (nextNoteError) {
          const e = nextNoteError;
          nextNoteError = null;
          throw e;
        }
        const n = store.get(request.id as string);
        if (!n) throw new Error("not_found");
        if (request.rev !== n.rev) {
          throw new CommandError({
            class: "stale_proposal",
            expectedRev: request.rev as number,
            actualRev: n.rev,
          });
        }
        // Like the host: an omitted field keeps its value, and an empty
        // tags array means "not sent" (the wire can't tell them apart).
        const tags = request.tags as string[] | undefined;
        const saved = {
          ...n,
          rev: n.rev + 1,
          title: (request.title as string | undefined) ?? n.title,
          body: (request.body as string | undefined) ?? n.body,
          tags: tags && tags.length > 0 ? tags : n.tags,
        };
        store.set(n.id, saved);
        noteHandlers.forEach((h) => {
          h({ noteId: n.id, rev: saved.rev, change: "updated" });
        });
        return { ...saved };
      }
      case "note.set_color": {
        // Like the host: the rev moves, updatedAt stays (a color is not an
        // edit), and the other meta keys survive.
        const n = store.get(request.id as string);
        if (!n) {
          throw new CommandError({
            class: "not_found",
            resource: "note",
            id: request.id as string,
          });
        }
        const meta = { ...n.meta };
        const color = request.color as string | null;
        if (color === null) delete meta.color;
        else meta.color = color;
        const saved = { ...n, rev: n.rev + 1, meta };
        store.set(n.id, saved);
        noteHandlers.forEach((h) => {
          h({ noteId: n.id, rev: saved.rev, change: "updated" });
        });
        return { ...saved };
      }
      case "note.create": {
        const created = note(
          store.size + trash.size + 100,
          "",
          request.body as string,
          { createdAt: new Date().toISOString() },
        );
        store.set(created.id, created);
        noteHandlers.forEach((h) => {
          h({ noteId: created.id, rev: created.rev, change: "created" });
        });
        return { ...created };
      }
      case "note.delete": {
        // H17: a delete is a mark; the note leaves every read until restored.
        const id = request.id as string;
        if (nextDeleteError) {
          const e = nextDeleteError;
          nextDeleteError = null;
          throw e;
        }
        const n = store.get(id);
        if (!n) {
          throw new CommandError({ class: "not_found", resource: "note", id });
        }
        store.delete(id);
        trash.set(id, n);
        trashTick += 1;
        trashDeletedAt.set(
          id,
          new Date(Date.now() - 10_000 + trashTick * 10).toISOString(),
        );
        noteHandlers.forEach((h) => {
          h({ noteId: id, rev: n.rev, change: "deleted" });
        });
        return { id };
      }
      case "note.restore": {
        const id = request.id as string;
        const n = trash.get(id);
        if (!n) {
          throw new CommandError({ class: "not_found", resource: "note", id });
        }
        trash.delete(id);
        trashDeletedAt.delete(id);
        store.set(id, n);
        noteHandlers.forEach((h) => {
          h({ noteId: id, rev: n.rev, change: "updated" });
        });
        return { id };
      }
      case "note.list_deleted": {
        const now = Date.now();
        const items = [...trash.values()]
          .map((n) => {
            const deletedAt =
              trashDeletedAt.get(n.id) ?? new Date(now).toISOString();
            const elapsedMs = Math.max(0, now - Date.parse(deletedAt));
            const remMs = 30 * 86_400_000 - elapsedMs;
            const daysRemaining =
              remMs <= 0 ? 0 : Math.min(30, Math.ceil(remMs / 86_400_000));
            return {
              id: n.id,
              title: n.title,
              snippet: n.body.replace(/\s+/g, " ").trim().slice(0, 160),
              deletedAt,
              daysRemaining,
            };
          })
          .sort((a, b) =>
            a.deletedAt < b.deletedAt
              ? 1
              : a.deletedAt > b.deletedAt
                ? -1
                : a.id < b.id
                  ? 1
                  : -1,
          );
        return { notes: items };
      }
      case "note.purge": {
        const id = request.id as string | undefined;
        const all = request.all as boolean | undefined;
        if (id && all) {
          throw new CommandError({
            class: "io_failed",
            op: "note.purge",
            message: "specify either id or all: true, not both",
          });
        }
        if (all) {
          const purged = trash.size;
          trash.clear();
          trashDeletedAt.clear();
          return { purged };
        }
        if (!id) {
          throw new CommandError({
            class: "io_failed",
            op: "note.purge",
            message: "specify id or all: true",
          });
        }
        if (!trash.has(id)) {
          throw new CommandError({ class: "not_found", resource: "note", id });
        }
        trash.delete(id);
        trashDeletedAt.delete(id);
        return { purged: 1 };
      }
      case "attachment.put": {
        const noteId = request.noteId as string;
        if (!store.has(noteId)) {
          throw new CommandError({
            class: "io_failed",
            op: "attachment.put",
            message: `note '${noteId}' not found`,
          });
        }
        attachmentSeq += 1;
        const id = `${ATT_ULID}${String(attachmentSeq).padStart(16, "0")}`;
        const mime = request.mime as AttachmentMime;
        const dataBase64 = request.dataBase64 as string;
        const byteSize = Math.floor((dataBase64.length * 3) / 4);
        const url = `neutron-asset://${id}`;
        const info: AttachmentInfo = {
          id,
          noteId,
          mime,
          byteSize,
          sha256: "a".repeat(64),
          url,
          createdAt: new Date().toISOString(),
          ...(typeof request.width === "number" && { width: request.width }),
          ...(typeof request.height === "number" && { height: request.height }),
        };
        attachments.set(id, info);
        return {
          id,
          url,
          mime,
          byteSize,
          ...(info.width !== undefined && { width: info.width }),
          ...(info.height !== undefined && { height: info.height }),
        };
      }
      case "capture.stats": {
        const handler = handlers.get(command);
        return handler
          ? handler(request as never)
          : { lifetimeCaptures: 0, notes: 0, actionsDone: 0 };
      }
      case "attachment.list": {
        const noteId = request.noteId as string;
        const list = [...attachments.values()].filter(
          (a) => a.noteId === noteId,
        );
        return { attachments: list };
      }
      case "attachment.delete": {
        const id = request.id as string;
        const deleted = attachments.delete(id);
        return { id, deleted };
      }
      case "settings.get":
        return settingsHeld
          ? new Promise(() => {})
          : structuredClone(fake.settings);
      case "settings.update": {
        if (nextUpdateError) {
          const e = nextUpdateError;
          nextUpdateError = null;
          throw e;
        }
        if (request.rev !== fake.settings.rev) {
          throw new CommandError({
            class: "stale_proposal",
            expectedRev: request.rev as number,
            actualRev: fake.settings.rev,
          });
        }
        const patch = request.patch as Pick<
          Settings,
          | "appearance"
          | "motion"
          | "carryoverCompletedAt"
          | "onboardingCompletedAt"
          | "companion"
          | "colorNames"
          | "prestige"
          | "murLook"
        >;
        fake.settings = {
          ...fake.settings,
          rev: fake.settings.rev + 1,
          appearance: { ...fake.settings.appearance, ...patch.appearance },
          ...(patch.motion && { motion: patch.motion }),
          ...(patch.carryoverCompletedAt && {
            carryoverCompletedAt: patch.carryoverCompletedAt,
          }),
          ...(patch.onboardingCompletedAt && {
            onboardingCompletedAt: patch.onboardingCompletedAt,
          }),
          ...(patch.companion && { companion: patch.companion }),
          ...(patch.prestige !== undefined && { prestige: patch.prestige }),
          // Like the host: the whole look is replaced.
          ...(patch.murLook && { murLook: patch.murLook }),
          // Like the host: names merge name by name.
          ...(patch.colorNames && {
            colorNames: { ...fake.settings.colorNames, ...patch.colorNames },
          }),
        };
        // Like the host (Wave 3A): the skin follows the companion.
        fake.settings.appearance = {
          ...fake.settings.appearance,
          skin: fake.settings.companion === "tally" ? "instrument" : "gallery",
        };
        const { rev } = fake.settings;
        settingsHandlers.forEach((h) => {
          h({ rev });
        });
        return structuredClone(fake.settings);
      }
      case "capture.summon":
        if (captureFails) throw new Error("no capture window");
        return { summoned: true };
      case "system.accessibility_status": {
        const handler = handlers.get(command);
        if (handler) return handler(request as never);
        return {
          status: fake.host.platform.hasMacHotkeyOnboarding
            ? "granted"
            : "not_applicable",
        };
      }
      case "system.restart": {
        const handler = handlers.get(command);
        if (handler) return handler(request as never);
        return { restarted: true };
      }
      case "update.hold":
      case "update.unhold":
        return {};
      case "companion.copy_gif": {
        const handler = handlers.get(command);
        if (handler) return handler(request as never);
        return {};
      }
      case "main.pin": {
        const handler = handlers.get(command);
        if (handler) return handler(request as never);
        return { pinned: (request as { pinned: boolean }).pinned };
      }
      case "actions.list":
      case "actions.create":
      case "actions.toggle":
      case "actions.remove":
      case "actions.reset":
      case "actions.set_due": {
        const handler = handlers.get(command);
        if (handler) return handler(request as never);
        if (command === "actions.list") return actionsList();
        if (command === "actions.reset") return resetActions(request);
        return command === "actions.create"
          ? createAction(request)
          : editAction(command, request);
      }
      default: {
        const handler = handlers.get(command);
        if (!handler) throw new Error(`unexpected command ${command}`);
        return handler(request as never);
      }
    }
  }

  fake.host = {
    platform: PLATFORM,
    // Deferred to a microtask so a sync throw is a rejection, like the host.
    invoke: vi.fn((command: string, request: Record<string, unknown>) => {
      calls.push({ command, request });
      return Promise.resolve().then(() => dispatch(command, request));
    }),
    onNoteChanged: (h: (p: NoteChanged) => void) => {
      noteHandlers.add(h);
      return () => noteHandlers.delete(h);
    },
    onSettingsChanged: (h: (p: SettingsChanged) => void) => {
      settingsHandlers.add(h);
      return () => settingsHandlers.delete(h);
    },
    onCaptureSummoned: (h: (p: CaptureSummoned) => void) => {
      summonHandlers.add(h);
      return () => summonHandlers.delete(h);
    },
    onMainToggled: (h: (p: MainToggled) => void) => {
      toggleHandlers.add(h);
      return () => toggleHandlers.delete(h);
    },
    onHotkeyStatus: (h: (p: HotkeyStatus) => void) => {
      hotkeyHandlers.add(h);
      return () => hotkeyHandlers.delete(h);
    },
    onUpdateEvent: (h: (e: UpdateEvent) => void) => {
      updateHandlers.add(h);
      return () => updateHandlers.delete(h);
    },
    closeWindow: () => {
      closes += 1;
    },
  } as unknown as ShellHost;

  return fake;
}

/** The settings of a fresh install: onboarding has not happened. */
export function freshSettings(): Settings {
  const s = defaultSettings();
  delete s.carryoverCompletedAt;
  delete s.onboardingCompletedAt;
  s.companion = "mur";
  return s;
}
