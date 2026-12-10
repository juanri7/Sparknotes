/**
 * In-memory fakes for the ports (task 7.1).
 *
 * Test doubles only: they implement the port interfaces with plain
 * in-memory state and pass the generic contract suites in `suites.ts`.
 * Real host adapters (Tauri, and any future host) must pass those same
 * suites. Fakes never touch I/O, the DOM, or Node builtins (AD-2).
 *
 * Methods are intentionally non-`async`: an in-memory fake has nothing to
 * await, so it returns `Promise.resolve(...)` to satisfy the port shapes.
 */
import type { NeutronResult } from "@neutron/contracts";
import type {
  Clock,
  HotkeyService,
  HttpClient,
  KeyProber,
  KeyProbeOutcome,
  LegacyKeyMaterial,
  LegacyNote,
  LegacySettings,
  LegacySource,
  NoteRecord,
  NoteRepo,
  SecretStore,
  TrayService,
  Updater,
  WindowHost,
} from "./ports.js";

function ok<T>(value: T): NeutronResult<T> {
  return { ok: true, value };
}

/**
 * Deep-clone stored records so mutating caller objects (including nested
 * `meta` or arrays) never aliases in-memory fake state. Uses the platform's
 * `structuredClone` when present (Node 20+ / browsers) while remaining
 * type-clean under `tsconfig.pure.json`'s bare ES2022 lib.
 */
function deepClone<T>(value: T): T {
  const sc = (globalThis as unknown as { structuredClone?: <U>(input: U) => U })
    .structuredClone;
  if (typeof sc === "function") {
    return sc(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface InMemoryNotePage {
  readonly notes: NoteRecord[];
  readonly nextCursor?: string;
}

// ---------------------------------------------------------------------------
// NoteRepo
// ---------------------------------------------------------------------------

export class InMemoryNoteRepo implements NoteRepo {
  private readonly notes = new Map<string, NoteRecord>();
  private readonly byLegacyId = new Map<string, string>();

  save(note: NoteRecord): Promise<NeutronResult<NoteRecord>> {
    if (note.id.length === 0) {
      return Promise.resolve({
        ok: false,
        error: {
          class: "io_failed",
          op: "note.save",
          message: "note id must not be empty",
        },
      });
    }
    const stored = deepClone(note);
    this.notes.set(note.id, stored);
    return Promise.resolve(ok(deepClone(stored)));
  }

  load(id: string): Promise<NeutronResult<NoteRecord | null>> {
    const found = this.notes.get(id);
    return Promise.resolve(ok(found === undefined ? null : deepClone(found)));
  }

  delete(id: string): Promise<NeutronResult<boolean>> {
    const existed = this.notes.delete(id);
    if (existed) {
      for (const [legacyId, noteId] of this.byLegacyId) {
        if (noteId === id) this.byLegacyId.delete(legacyId);
      }
    }
    return Promise.resolve(ok(existed));
  }

  /**
   * Keyset-paginated listing ordered newest-first (`b.id` before `a.id`).
   * Uses `id < cursor` so deleting the cursor note advances cleanly instead
   * of restarting pagination from page 1.
   */
  list(cursor?: string, limit = 50): Promise<NeutronResult<InMemoryNotePage>> {
    const pageSize = Math.max(1, Math.floor(limit));
    const filtered: NoteRecord[] = [];
    for (const note of this.notes.values()) {
      if (cursor === undefined || note.id < cursor) {
        filtered.push(note);
      }
    }
    filtered.sort((a, b) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
    const hasMore = filtered.length > pageSize;
    const page = filtered.slice(0, pageSize).map((n) => deepClone(n));
    const lastId = page[page.length - 1]?.id;
    return Promise.resolve(
      ok(
        hasMore && lastId !== undefined
          ? { notes: page, nextCursor: lastId }
          : { notes: page },
      ),
    );
  }

  findByLegacyId(legacyId: string): Promise<NeutronResult<NoteRecord | null>> {
    const id = this.byLegacyId.get(legacyId);
    const found = id === undefined ? undefined : this.notes.get(id);
    return Promise.resolve(ok(found === undefined ? null : deepClone(found)));
  }

  /** Test helper: associate a saved note with a legacy id. */
  linkLegacyId(noteId: string, legacyId: string): void {
    this.byLegacyId.set(legacyId, noteId);
  }
}

// ---------------------------------------------------------------------------
// SecretStore
// ---------------------------------------------------------------------------

export class InMemorySecretStore implements SecretStore {
  private readonly entries = new Map<string, string>();

  private key(service: string, account: string): string {
    return `${service}\0${account}`;
  }

  set(
    service: string,
    account: string,
    secret: string,
  ): Promise<NeutronResult<void>> {
    this.entries.set(this.key(service, account), secret);
    return Promise.resolve(ok(undefined));
  }

  get(service: string, account: string): Promise<NeutronResult<string | null>> {
    const found = this.entries.get(this.key(service, account));
    return Promise.resolve(ok(found === undefined ? null : found));
  }

  delete(service: string, account: string): Promise<NeutronResult<void>> {
    this.entries.delete(this.key(service, account));
    return Promise.resolve(ok(undefined));
  }
}

// ---------------------------------------------------------------------------
// HttpClient
// ---------------------------------------------------------------------------

export class InMemoryHttpClient implements HttpClient {
  /** Last request seen, for assertions. */
  public lastRequest: { url: string; body: unknown } | null = null;

  post(url: string, body: unknown): Promise<NeutronResult<unknown>> {
    this.lastRequest = { url, body };
    return Promise.resolve(ok({ echoed: true }));
  }
}

// ---------------------------------------------------------------------------
// HotkeyService
// ---------------------------------------------------------------------------

export class InMemoryHotkeyService implements HotkeyService {
  private readonly handlers = new Map<string, () => void>();

  register(
    accelerator: string,
    handler: () => void,
  ): Promise<NeutronResult<void>> {
    if (this.handlers.has(accelerator)) {
      return Promise.resolve({
        ok: false,
        error: { class: "hotkey_taken", binding: accelerator },
      });
    }
    this.handlers.set(accelerator, handler);
    return Promise.resolve(ok(undefined));
  }

  unregister(accelerator: string): Promise<NeutronResult<void>> {
    this.handlers.delete(accelerator);
    return Promise.resolve(ok(undefined));
  }

  /** Test helper: fire the registered handler, if any. */
  fire(accelerator: string): boolean {
    const handler = this.handlers.get(accelerator);
    if (handler === undefined) return false;
    handler();
    return true;
  }
}

// ---------------------------------------------------------------------------
// TrayService
// ---------------------------------------------------------------------------

export class InMemoryTrayService implements TrayService {
  public tooltip = "";

  setTooltip(text: string): Promise<void> {
    this.tooltip = text;
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// WindowHost
// ---------------------------------------------------------------------------

export class InMemoryWindowHost implements WindowHost {
  private readonly visible = new Map<"capture" | "main", boolean>([
    ["capture", false],
    ["main", false],
  ]);

  show(window: "capture" | "main"): Promise<void> {
    this.visible.set(window, true);
    return Promise.resolve();
  }

  hide(window: "capture" | "main"): Promise<void> {
    this.visible.set(window, false);
    return Promise.resolve();
  }

  /** Test helper: is the window currently visible? */
  isVisible(window: "capture" | "main"): boolean {
    return this.visible.get(window) ?? false;
  }
}

// ---------------------------------------------------------------------------
// LegacySource
// ---------------------------------------------------------------------------

export class InMemoryLegacySource implements LegacySource {
  constructor(private readonly ids: string[] = []) {}

  listNoteIds(): Promise<NeutronResult<string[]>> {
    return Promise.resolve(ok([...this.ids]));
  }

  readNote(id: string): Promise<NeutronResult<LegacyNote | null>> {
    if (!this.ids.includes(id)) return Promise.resolve(ok(null));
    return Promise.resolve(
      ok({
        id,
        title: `legacy ${id}`,
        body: "",
        tags: [],
        meta: {},
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        contentHash: "fake",
      }),
    );
  }

  readSettings(): Promise<NeutronResult<LegacySettings>> {
    return Promise.resolve(ok({ hotkeys: [], providers: [], agents: [] }));
  }

  listKeyNames(): Promise<NeutronResult<string[]>> {
    return Promise.resolve(ok([]));
  }

  readKey(): Promise<NeutronResult<LegacyKeyMaterial | null>> {
    return Promise.resolve(ok(null));
  }
}

/** In-memory `KeyProber`: carries everything unless named in `reenter`. */
export class InMemoryKeyProber implements KeyProber {
  constructor(private readonly reenter: readonly string[] = []) {}

  probe(key: LegacyKeyMaterial): Promise<NeutronResult<KeyProbeOutcome>> {
    const outcome: KeyProbeOutcome = this.reenter.includes(key.name)
      ? { kind: "re-enter", reason: "test double" }
      : { kind: "carried" };
    return Promise.resolve(ok(outcome));
  }
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------

export class InMemoryUpdater implements Updater {
  constructor(private readonly available: boolean = false) {}

  check(): Promise<NeutronResult<{ readonly available: boolean }>> {
    return Promise.resolve(ok({ available: this.available }));
  }
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

export class InMemoryClock implements Clock {
  nowIso(): string {
    return new Date().toISOString();
  }
}
