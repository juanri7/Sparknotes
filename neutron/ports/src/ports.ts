/**
 * @neutron/ports — port interfaces for every I/O boundary (AD-2).
 *
 * RULES (enforced by dependency-cruiser + tsc):
 * - May import only @neutron/contracts (and relative files within ports).
 * - `ports.ts` holds the interfaces only — no I/O, no DOM, no Node builtins.
 * - `fakes.ts` / `suites.ts` are test doubles: in-memory fakes plus the
 *   generic contract test suites every adapter must pass (task 7.1).
 * - Each host (Tauri, and any future host) provides one adapter per port.
 */
import type { NeutronResult } from "@neutron/contracts";
import type { HotkeyBinding, ProviderInfo } from "@neutron/contracts";

export interface NoteRecord {
  readonly id: string;
  readonly rev: number;
  readonly body: string;
}

/** Durable note store. Single-writer: only the host implements this (AD-3). */
export interface NoteRepo {
  save(note: NoteRecord): Promise<NeutronResult<NoteRecord>>;
  load(id: string): Promise<NeutronResult<NoteRecord | null>>;
  /** Find a note by its legacy carry-over id (task 15, AD-14). */
  findByLegacyId(legacyId: string): Promise<NeutronResult<NoteRecord | null>>;
}

/** OS credential storage (Keychain / Credential Manager via DPAPI). */
export interface SecretStore {
  set(
    service: string,
    account: string,
    secret: string,
  ): Promise<NeutronResult<void>>;
  get(service: string, account: string): Promise<NeutronResult<string | null>>;
  delete(service: string, account: string): Promise<NeutronResult<void>>;
}

/** Egress-allowlisted HTTP client (AD-8). */
export interface HttpClient {
  post(url: string, body: unknown): Promise<NeutronResult<unknown>>;
}

/** Global hotkey registration (single owner: the host, AD-5). */
export interface HotkeyService {
  register(
    accelerator: string,
    handler: () => void,
  ): Promise<NeutronResult<void>>;
  unregister(accelerator: string): Promise<NeutronResult<void>>;
}

/** System tray. */
export interface TrayService {
  setTooltip(text: string): Promise<void>;
}

/** Window host operations (show/hide/focus per window). */
export interface WindowHost {
  show(window: "capture" | "main"): Promise<void>;
  hide(window: "capture" | "main"): Promise<void>;
}

/** Read-only access to the legacy Neutron store for carry-over (AD-14). */
export interface LegacySource {
  listNoteIds(): Promise<NeutronResult<string[]>>;
  /** Read one legacy note in full. `None` when the id is unknown. */
  readNote(id: string): Promise<NeutronResult<LegacyNote | null>>;
  /** Read the legacy settings document (opaque sections included). */
  readSettings(): Promise<NeutronResult<LegacySettings>>;
  /** Names of legacy-stored keys (names only — never material). */
  listKeyNames(): Promise<NeutronResult<string[]>>;
  /** Encrypted key material for one key. `None` when unknown. */
  readKey(name: string): Promise<NeutronResult<LegacyKeyMaterial | null>>;
}

/** A note as read from the legacy Neutron store (task 15, AD-14). */
export interface LegacyNote {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly meta: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly contentHash: string;
}

/** The legacy settings document: understood sections plus opaque rest. */
export interface LegacySettings {
  readonly hotkeys: readonly HotkeyBinding[];
  readonly timezone?: string;
  readonly providers: readonly ProviderInfo[];
  readonly agents: readonly string[];
}

/** Encrypted key material from the legacy store. Ciphertext only. */
export interface LegacyKeyMaterial {
  readonly name: string;
  /** Raw bytes; the TS side never interprets them. */
  readonly ciphertext: Uint8Array;
}

/** Outcome of probing one legacy key for silent carry-over (FR-39). */
export type KeyProbeOutcome =
  | { readonly kind: "carried" }
  | { readonly kind: "re-enter"; readonly reason: string };

/** Decides per legacy key whether it carries over silently (FR-39). */
export interface KeyProber {
  probe(key: LegacyKeyMaterial): Promise<NeutronResult<KeyProbeOutcome>>;
}

/** Update feed (signed; distribution is task 17). */
export interface Updater {
  check(): Promise<NeutronResult<{ readonly available: boolean }>>;
}

/** Clock — injected so core stays pure and tests stay deterministic. */
export interface Clock {
  nowIso(): string;
}
