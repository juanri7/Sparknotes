//! Port traits: the I/O boundaries every host must implement (AD-2, task 7.1).
//!
//! These mirror the TypeScript interfaces in `neutron/ports/src/ports.ts`
//! one-to-one. Each trait has exactly one contract test suite
//! (`suites.rs`), which every adapter and in-memory fake (`fakes.rs`) must
//! pass. Traits are object-safe-friendly and `Send + Sync` so the
//! single-writer dispatcher (`dispatcher.rs`) can own them.
//!
//! Forward-compat (task 4): ports are additive-only. New capabilities arrive
//! as new methods or new ports — never by changing an existing signature.
//! (Task 8 extended `NoteRepo` with `delete`/`list`/`search` as required
//! methods; both implementors live in this crate, so no default bodies were
//! needed. External implementors arriving later get the full surface.)

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::contracts_gen::{
    AccessibilityStatus, HotkeyTakenError, IoFailedError, NeutronError, UpdateStatus,
};
use crate::updater::LeaseKind;
use crate::wire::NeutronResult;

// ---------------------------------------------------------------------------
// Shared port-level types
// ---------------------------------------------------------------------------

/// A note record as seen by the `NoteRepo` port.
///
/// Full durable shape (task 8): mirrors the wire `Note`'s stored fields plus
/// the store-owned columns (`legacy_id` for AD-14 carry-over, `content_hash`
/// for dedupe lookups). Timestamps stay UTC ISO-8601 strings (storage/IPC
/// convention per the `Clock` port) and are parsed at the wire boundary.
/// `content_hash` is computed by the store on save; callers may pass an
/// empty string and read back the computed value.
///
/// Serializes for preimage snapshots (undo); the JSON shape is internal
/// to the store, not a wire contract.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteRecord {
    pub id: String,
    pub rev: i64,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub meta: serde_json::Map<String, Value>,
    pub created_at: String,
    pub updated_at: String,
    pub legacy_id: Option<String>,
    pub content_hash: String,
}

/// One page of a keyset-paginated note listing. `next_cursor` is an opaque
/// token for the following page; `None` means the listing is exhausted.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct NotePage {
    pub notes: Vec<NoteRecord>,
    pub next_cursor: Option<String>,
}

/// A soft-deleted note awaiting restoration or permanent purge within the
/// 30-day retention window.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DeletedNoteRecord {
    pub id: String,
    pub title: String,
    pub body: String,
    pub deleted_at: String,
}

/// Metadata row for a binary attachment belonging to a note (Wave 2B, v9).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AttachmentRecord {
    pub id: String,
    pub note_id: String,
    pub mime: String,
    pub byte_size: i64,
    pub sha256: String,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub rel_path: String,
    pub created_at: String,
}

/// Attachment metadata paired with its raw bytes for protocol serving and export.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentBlob {
    pub record: AttachmentRecord,
    pub bytes: Vec<u8>,
}

/// Durable attachment metadata + local blob store (Wave 2B / migration v9).
#[async_trait]
pub trait AttachmentStore: Send + Sync {
    async fn put_attachment(
        &self,
        record: AttachmentRecord,
        bytes: Vec<u8>,
    ) -> NeutronResult<AttachmentRecord>;
    async fn list_attachments(&self, note_id: &str) -> NeutronResult<Vec<AttachmentRecord>>;
    async fn get_attachment(&self, id: &str) -> NeutronResult<Option<AttachmentRecord>>;
    async fn delete_attachment(&self, id: &str) -> NeutronResult<bool>;
    /// Capture image paste: save a capture and its pasted images atomically.
    /// The note, the lifetime counter bump (H16) and every attachment row
    /// commit in one transaction; if it fails, the blobs already written are
    /// removed and nothing is saved. Returns the note and its capture number.
    async fn save_capture_with_attachments(
        &self,
        note: NoteRecord,
        attachments: Vec<(AttachmentRecord, Vec<u8>)>,
    ) -> NeutronResult<(NoteRecord, i64)>;
    /// Synchronous read used by the `neutron-asset` protocol handler and export.
    /// Only resolves attachments belonging to live (non-deleted) notes.
    fn read_attachment_blob(&self, id: &str) -> NeutronResult<Option<AttachmentBlob>>;
}

/// One `relations.suggest` row (Wave 4A): a tag or person key with how many
/// live notes use it, or a note with the `@handle` its title answers to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelationSuggestion {
    pub key: String,
    pub label: String,
    pub count: i64,
    pub note_id: Option<String>,
}

/// A live note that tags, mentions or links a target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelatedNote {
    pub note_id: String,
    pub title: String,
    pub updated_at: String,
}

/// A bullet (list or task item) that tags, mentions or links a target.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelatedBlock {
    pub note_id: String,
    pub title: String,
    pub block_index: i64,
    pub snippet: String,
}

/// Read side of the body-derived `relations` index (Wave 4A, migration v10).
/// `kind` is `"project"`, `"person"` or `"note"`; keys are lowercase (a note
/// target's key is its ULID). Deleted notes never appear.
#[async_trait]
pub trait RelationStore: Send + Sync {
    async fn suggest_relations(
        &self,
        kind: &str,
        prefix: &str,
        limit: usize,
    ) -> NeutronResult<Vec<RelationSuggestion>>;
    async fn query_relations(
        &self,
        kind: &str,
        key: &str,
    ) -> NeutronResult<(Vec<RelatedNote>, Vec<RelatedBlock>)>;
}

/// One FTS5 search hit: the note plus its relevance score (bm25, lower is
/// a better match) and a plain-text snippet with the match context.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SearchHit {
    pub note: NoteRecord,
    pub score: f64,
    pub snippet: String,
}

/// One page of search results. `total` is the full match count for the
/// query (independent of pagination); `next_cursor` pages through `hits`.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SearchPage {
    pub hits: Vec<SearchHit>,
    pub next_cursor: Option<String>,
    pub total: i64,
}

/// Compute the stored `content_hash` for a note: SHA-256 over the canonical
/// content (title, body, sorted tags). Both the durable store and the
/// in-memory fake use this so hashes agree across adapters.
pub fn content_hash_for(title: &str, body: &str, tags: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(title.as_bytes());
    hasher.update([0]);
    hasher.update(body.as_bytes());
    hasher.update([0]);
    let mut sorted: Vec<&str> = tags.iter().map(String::as_str).collect();
    sorted.sort_unstable();
    for tag in sorted {
        hasher.update(tag.as_bytes());
        hasher.update([0]);
    }
    format!("{:x}", hasher.finalize())
}

/// Which top-level window an operation targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WindowKind {
    Capture,
    Main,
}

// ---------------------------------------------------------------------------
// Error constructors (NeutronError taxonomy, AD-12)
// ---------------------------------------------------------------------------

/// Build an `io_failed` error for `op` with a human-readable message.
/// `class` is the fixed contract literal (`z.literal("io_failed")`).
pub fn io_failed(op: &str, message: impl Into<String>) -> NeutronError {
    NeutronError::IoFailedError(IoFailedError {
        class: "io_failed".to_string(),
        op: op.to_string(),
        path: None,
        message: Some(message.into()),
    })
}

/// Build a `hotkey_taken` error for `binding`.
/// `class` is the fixed contract literal (`z.literal("hotkey_taken")`).
pub fn hotkey_taken(binding: &str) -> NeutronError {
    NeutronError::HotkeyTakenError(HotkeyTakenError {
        class: "hotkey_taken".to_string(),
        binding: binding.to_string(),
        taken_by: None,
        message: None,
    })
}

/// Convenience: wrap a value in the ok-variant of the wire `NeutronResult`.
pub fn ok_result<T>(value: T) -> NeutronResult<T> {
    NeutronResult::OkResult { ok: true, value }
}

/// Convenience: wrap a `NeutronError` in the err-variant of `NeutronResult`.
pub fn err_result<T>(error: NeutronError) -> NeutronResult<T> {
    NeutronResult::ErrResult { error, ok: false }
}

// ---------------------------------------------------------------------------
// The ports
// ---------------------------------------------------------------------------

/// Durable note store. Single-writer: only the host implements this (AD-3).
/// The durable implementation lives in [`crate::store`]; the dispatcher
/// owns an in-memory map until then.
///
/// `save`/`load` are the original task-7 surface (signatures unchanged).
/// Task 8 adds `delete`, keyset-paginated `list`, and FTS5 `search`
/// additively — existing implementors only had to add the new methods.
#[async_trait]
pub trait NoteRepo: Send + Sync {
    async fn save(&self, note: NoteRecord) -> NeutronResult<NoteRecord>;
    /// `capture.save` (H16): save a new note and bump the lifetime capture
    /// counter in the same transaction. Returns the note and the new count,
    /// which never repeats (deletes don't lower it). Plain `save` (editor,
    /// carry-over import, export import) never bumps it.
    async fn save_capture(&self, note: NoteRecord) -> NeutronResult<(NoteRecord, i64)>;
    async fn load(&self, id: &str) -> NeutronResult<Option<NoteRecord>>;
    /// Remove a note for good. Returns `true` when a note was removed.
    /// Implementations record the preimage first (undo support). This is
    /// not what `note.delete` does: that is [`soft_delete`](Self::soft_delete).
    /// Carry-over's rollback of a cancelled run is the caller.
    async fn delete(&self, id: &str) -> NeutronResult<bool>;
    /// `note.delete` (H17): mark a note deleted. It leaves `load`, `list`,
    /// `search` and `count` at once and can come back with
    /// [`restore`](Self::restore) until the store purges it (30 days).
    /// Returns `true` when a live note was marked.
    async fn soft_delete(&self, id: &str, now: &str) -> NeutronResult<bool>;
    /// `note.restore` (H17): clear a delete mark. Returns `true` when a
    /// deleted note came back.
    async fn restore(&self, id: &str) -> NeutronResult<bool>;
    /// `note.list_deleted`: list soft-deleted notes sorted newest-deleted first.
    async fn list_deleted(&self) -> NeutronResult<Vec<DeletedNoteRecord>>;
    /// `note.purge { id }`: permanently remove a single soft-deleted note.
    /// Strictly refuses to purge active notes (`deleted_at IS NULL`), returning `false`.
    async fn purge_deleted(&self, id: &str) -> NeutronResult<bool>;
    /// `note.purge { all: true }`: permanently remove all soft-deleted notes,
    /// leaving active notes untouched. Returns how many notes were purged.
    async fn purge_all_deleted(&self) -> NeutronResult<usize>;
    /// List notes newest-first (ULID order), `limit` per page.
    /// `cursor` is an opaque token from a previous [`NotePage`].
    async fn list(
        &self,
        cursor: Option<&str>,
        limit: usize,
        tag: Option<&str>,
    ) -> NeutronResult<NotePage>;
    /// Full-text search over title/body/tags, best match first.
    /// `cursor` is an opaque token from a previous [`SearchPage`].
    async fn search(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> NeutronResult<SearchPage>;
    /// Total note count, optionally narrowed to notes carrying `tag`.
    /// Backs `note.count` (task 11, FR-10 "count matches the store").
    async fn count(&self, tag: Option<&str>) -> NeutronResult<i64>;
    /// Wave 3A (`capture.stats`): the lifetime capture counter that
    /// `save_capture` bumps (schema v4 `counters`). Deletes never lower it.
    /// The default (repos with no counter, test spies) is 0.
    async fn lifetime_captures(&self) -> NeutronResult<i64> {
        ok_result(0)
    }
    /// A lifetime counter by name: `notes` (each note once it has text) and
    /// `actions_done` (each time an action turns done). Only ever goes up;
    /// a missing counter reads as 0, as does the default (fakes, spies).
    async fn counter(&self, _name: &str) -> NeutronResult<i64> {
        ok_result(0)
    }
    /// List only live notes that currently contain non-empty `meta.actions`
    /// (AUDIT-17). Default scans `list`; `SqliteNoteRepo` overrides with an
    /// indexed partial query so `actions.list` avoids scanning the whole vault.
    async fn list_notes_with_actions(&self) -> NeutronResult<Vec<NoteRecord>> {
        let mut out = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let page = match self.list(cursor.as_deref(), 500, None).await {
                NeutronResult::OkResult { value, .. } => value,
                NeutronResult::ErrResult { error, .. } => {
                    return NeutronResult::ErrResult { ok: false, error };
                }
            };
            for note in page.notes {
                let has_actions = note
                    .meta
                    .get("actions")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| !arr.is_empty());
                if has_actions {
                    out.push(note);
                }
            }
            match page.next_cursor {
                Some(next) => cursor = Some(next),
                None => break,
            }
        }
        NeutronResult::OkResult {
            ok: true,
            value: out,
        }
    }
    /// Save a batch of notes atomically (AUDIT-17: no per-note fsync storm).
    /// Default falls back to `save`.
    async fn save_notes_batch(&self, notes: Vec<NoteRecord>) -> NeutronResult<Vec<NoteRecord>> {
        let mut saved = Vec::with_capacity(notes.len());
        for note in notes {
            match self.save(note).await {
                NeutronResult::OkResult { value, .. } => saved.push(value),
                NeutronResult::ErrResult { error, .. } => {
                    return NeutronResult::ErrResult { ok: false, error };
                }
            }
        }
        NeutronResult::OkResult {
            ok: true,
            value: saved,
        }
    }
    /// Permanently remove notes soft-deleted before the 30-day retention window
    /// (AUDIT-29: deferred out of cold-start `open()`). Default is a no-op.
    async fn purge_trash(&self, _now_iso: &str) -> NeutronResult<usize> {
        NeutronResult::OkResult { ok: true, value: 0 }
    }
}

/// Egress-allowlisted HTTP client (AD-8, AD-15; task 12, CAP-17).
///
/// The single client for all outbound traffic. Implementations enforce an
/// origin allowlist (stable: the update feed only).
#[async_trait]
pub trait HttpClient: Send + Sync {
    /// Send one outbound request through the egress allowlist.
    ///
    /// - `method`: e.g. `"GET"`, `"POST"`.
    /// - `url`: absolute URL; its origin must be allowlisted.
    /// - `body`: optional JSON body.
    ///
    /// Returns `egress_denied` for non-allowlisted origins (before any
    /// DNS/connection).
    async fn request(
        &self,
        method: String,
        url: String,
        body: Option<Value>,
    ) -> NeutronResult<Value>;
    /// Raw-bytes download through the same egress allowlist (task 17,
    /// CAP-18: update artifacts). Same gating as `request`; returns the
    /// full body.
    async fn download_bytes(&self, url: String) -> NeutronResult<Vec<u8>>;

    /// Streaming download directly to `dest` with a hard `max_bytes` cap and
    /// optional live progress callback `(bytes_received, content_length)`
    /// (AUDIT-06). Default falls back to `download_bytes` so test fakes keep
    /// working; `ReqwestHttpClient` streams chunk-by-chunk with O(1) RAM.
    async fn download_to_file(
        &self,
        url: String,
        dest: &std::path::Path,
        max_bytes: u64,
        on_progress: Option<std::sync::Arc<dyn Fn(u64, Option<u64>) + Send + Sync>>,
    ) -> NeutronResult<u64> {
        match self.download_bytes(url).await {
            NeutronResult::OkResult { value: bytes, .. } => {
                let len = bytes.len() as u64;
                if len > max_bytes {
                    return NeutronResult::ErrResult {
                        ok: false,
                        error: NeutronError::IoFailedError(IoFailedError {
                            class: "io_failed".into(),
                            op: "http.download_to_file".into(),
                            message: Some(format!(
                                "download exceeds max size ({len} > {max_bytes} bytes)"
                            )),
                            path: Some(dest.display().to_string()),
                        }),
                    };
                }
                if let Err(e) = std::fs::write(dest, &bytes) {
                    return NeutronResult::ErrResult {
                        ok: false,
                        error: NeutronError::IoFailedError(IoFailedError {
                            class: "io_failed".into(),
                            op: "http.download_to_file".into(),
                            message: Some(format!("failed to write download: {e}")),
                            path: Some(dest.display().to_string()),
                        }),
                    };
                }
                if let Some(cb) = on_progress {
                    cb(len, Some(len));
                }
                NeutronResult::OkResult {
                    ok: true,
                    value: len,
                }
            }
            NeutronResult::ErrResult { error, .. } => NeutronResult::ErrResult { ok: false, error },
        }
    }
}

/// Global hotkey registration. Single owner: the host (AD-5).
#[async_trait]
pub trait HotkeyService: Send + Sync {
    async fn register(&self, accelerator: String) -> NeutronResult<()>;
    async fn unregister(&self, accelerator: String) -> NeutronResult<()>;
}

/// Launch-at-login (task 16, CAP-13 / FR-30). The OS is the source of
/// truth: `is_enabled` reads the real registration (macOS LaunchAgent /
/// Windows Run key), `set_enabled` changes it. A login launch opens the
/// main window like any other launch.
#[async_trait]
pub trait AutostartService: Send + Sync {
    async fn set_enabled(&self, enabled: bool) -> NeutronResult<()>;
    async fn is_enabled(&self) -> NeutronResult<bool>;
}

/// System Settings panes the app may deep-link to (task 16, S17).
/// A closed enum on purpose: the host maps each pane to the exact OS
/// deep link, so no command can open an arbitrary URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettingsPane {
    /// Keyboard settings (macOS fn-key behavior).
    Keyboard,
    /// Privacy & Security → Accessibility.
    Accessibility,
}

/// Opens OS settings panes. Single owner: the host (AD-5).
#[async_trait]
pub trait SystemOpener: Send + Sync {
    /// Open the given settings pane. Returns `true` when the host
    /// attempted to open it; `false` on platforms with no equivalent
    /// pane (the UI then shows manual guidance instead).
    async fn open_settings_pane(&self, pane: SettingsPane) -> NeutronResult<bool>;
}

/// Live OS Accessibility permission status (N4 / H20, S17).
///
/// On macOS, [`crate::system::OsPermissionService`] queries
/// `AXIsProcessTrusted()` via ApplicationServices FFI. On non-macOS hosts
/// it reports [`AccessibilityStatus::NotApplicable`].
#[async_trait]
pub trait PermissionService: Send + Sync {
    async fn accessibility_status(&self) -> NeutronResult<AccessibilityStatus>;
}

/// Relaunch the running application process cleanly (N4 / H20, S17).
///
/// Abstracted behind a port so tests assert flush + restart ordering without
/// terminating the test process. Production wires this to `AppHandle::restart`.
#[async_trait]
pub trait AppRestarter: Send + Sync {
    async fn restart(&self) -> NeutronResult<()>;
}

/// Something that can broadcast `*.changed` events (task 7; a port so
/// tauri-free modules like the updater can emit progress).
/// The production impl wraps Tauri's emitter; tests record into a vector.
#[async_trait]
pub trait EventSink: Send + Sync + 'static {
    async fn emit(&self, event: &str, payload: Value);
}

/// Event sink that drops everything, where no real sink is wired (the
/// pre-boot updater, unit tests).
#[derive(Default)]
pub struct NullSink;

#[async_trait]
impl EventSink for NullSink {
    async fn emit(&self, _event: &str, _payload: Value) {}
}

/// System tray.
#[async_trait]
pub trait TrayService: Send + Sync {
    async fn set_tooltip(&self, text: String);
}

/// Window host operations (show/hide/focus per window).
#[async_trait]
pub trait WindowHost: Send + Sync {
    async fn show(&self, window: WindowKind);
    async fn hide(&self, window: WindowKind);
}

/// Update feed (signed; task 17, CAP-18 / AD-16).
///
/// The driver owns the whole policy: 6 h cadence, feed-origin allowlist,
/// minisign verify-before-stage, lease-gated apply, rollback bookkeeping.
/// OS mechanics live behind [`crate::updater::PlatformInstaller`].
///
/// `apply_staged` is the consent command's backend: the dispatcher flushes
/// autosave/settings, then calls this. The driver checks the hard gate (busy
/// leases) and refuses when busy.
#[async_trait]
pub trait Updater: Send + Sync {
    /// Check the feed (6 h cadence; cached inside the window). Emits
    /// `update.available` once per new version.
    async fn check(&self) -> NeutronResult<UpdateStatus>;
    /// Download the latest artifact, verify its minisign signature
    /// **before** staging, and stage it. Emits `update.progress` /
    /// `update.ready`.
    async fn download_and_stage(&self) -> NeutronResult<UpdateStatus>;
    /// Current status snapshot (`enrich_busy` is always false: stable has
    /// no Enrich).
    async fn status(&self) -> NeutronResult<UpdateStatus>;
    /// Install the staged bundle and restart. Hard gate: refuses when any
    /// busy lease is held.
    async fn apply_staged(&self) -> NeutronResult<()>;
    /// Snooze automatic update checks for 24 h (`update.defer`). Returns
    /// the current status.
    async fn defer(&self) -> NeutronResult<UpdateStatus>;
    /// Restore the previous bundle from backup and restart.
    async fn rollback(&self) -> NeutronResult<UpdateStatus>;
    /// Launch-time: if a previous launch applied an update that never
    /// reported healthy, roll back to the backup. Returns `true` when a
    /// rollback was performed.
    async fn check_rollback_on_launch(&self) -> NeutronResult<bool>;
    /// Record that this version launched successfully (data dir opened,
    /// migrations ran). Clears any pending-apply marker.
    fn note_healthy(&self) -> NeutronResult<()>;
    /// Record that this process is exiting cleanly. A pending update whose
    /// previous attempt exited cleanly gets another attempt; only an
    /// unclean previous attempt with no health attestation rolls back.
    fn note_clean_exit(&self) -> NeutronResult<()>;
    /// Acquire/release a UI-reported busy lease (task 17.4). Infallible
    /// in practice; the `NeutronResult` keeps the port object-safe with
    /// the other async port methods.
    async fn acquire_lease(&self, kind: LeaseKind) -> NeutronResult<()>;
    async fn release_lease(&self, kind: LeaseKind) -> NeutronResult<()>;
    /// Uninstall the app (dispatcher tears down autostart + hotkeys first).
    async fn uninstall(&self) -> NeutronResult<()>;
}

/// OS focus tracking for the capture summon/tuck cycle (task 10, FR-7).
///
/// The port is stateful: [`AppFocus::record_active`] snapshots the currently
/// focused application; [`AppFocus::restore_recorded`] best-effort restores
/// it at the start of the SA-2 exit animation. [`AppFocus::focus_center`]
/// reports the center of the focused window in screen coordinates so the
/// capture window can be placed on the display containing it.
///
/// All methods are infallible by design — a failure is logged by the
/// implementation, never surfaced — so the capture slice degrades to
/// "center on the primary display" instead of failing the summon.
#[async_trait]
pub trait AppFocus: Send + Sync {
    /// Snapshot the currently focused application for later restore.
    async fn record_active(&self);
    /// Best-effort: return focus to the app recorded by [`AppFocus::record_active`].
    /// A no-op when nothing was recorded or the app is gone.
    async fn restore_recorded(&self);
    /// Center of the focused window in screen coordinates, if determinable.
    async fn focus_center(&self) -> Option<(f64, f64)>;
}

/// Clock — injected so core stays pure and tests stay deterministic.
pub trait Clock: Send + Sync {
    /// UTC ISO-8601 timestamp (architecture: UTC ISO-8601 in storage/IPC).
    fn now_iso(&self) -> String;
}
