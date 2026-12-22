//! Single-writer command dispatcher (AD-3, task 7.2).
//!
//! All state mutation flows through one tokio task that owns the
//! [`HostState`] exclusively. `#[tauri::command]` handlers never touch
//! state directly: they parse the versioned envelope, forward a typed
//! [`HostCommand`] over an mpsc channel, and await the reply. After each
//! mutation the dispatcher broadcasts `*.changed` events to all webviews.
//!
//! [`apply`] is pure (apart from the caller-supplied timestamp), so the
//! command semantics are unit-testable without Tauri.
//!
//! ## Wire naming
//!
//! Contract commands are dotted (`note.create`, AD-4) but Rust idents —
//! and therefore Tauri command names — cannot contain dots (tauri-macros
//! renames argument names only, never the command name). Each contract
//! command `<domain>.<verb>` is served by the handler `<domain>_<verb>`
//! (e.g. `note.create` → `note_create`). The frontend applies the same
//! mapping via `toHandlerName` (`@neutron/contracts`, used in
//! `ui/src/ipc.ts`). Every handler takes a single `args` parameter holding
//! the `{ v, payload }` envelope, validated by [`parse_envelope`].

use futures::FutureExt;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use tauri::Manager;
use tokio::sync::{mpsc, oneshot};

use crate::attachments::{build_rel_path, decode_and_validate_base64, NEUTRON_ASSET_SCHEME};
use crate::contracts_gen::{
    ActionsCreateRequest, ActionsRemoveRequest, ActionsResetRequest, ActionsResetValue,
};
use crate::contracts_gen::{
    ActionsReorderRequest, ActionsReorderRequestDirection, ActionsSetDueRequest,
    ActionsToggleRequest, Appearance, AppearanceSkin, AttachmentDeleteRequest,
    AttachmentDeleteValue, AttachmentInfo, AttachmentListRequest, AttachmentListValue,
    AttachmentMime, AttachmentPutRequest, AttachmentPutValue, AutostartSetRequest, AutostartValue,
    CaptureDismissRequest, CaptureDismissValue, CaptureSaveRequest, CaptureSaveValue,
    CaptureStatsValue, ColorNames, Companion, DeletedNote, ExportRunRequest, HotkeyConflict,
    HotkeyRebindRequest, HotkeyRebindValue, HotkeyStatusPayload, IdRef, NeutronError,
    NotFoundError, Note, NoteChangedPayload, NoteChangedPayloadChange, NoteCountRequest,
    NoteCountValue, NoteCreateRequest, NoteGetRequest, NoteHit, NoteListDeletedValue,
    NoteListRequest, NoteListValue, NotePurgeRequest, NotePurgeValue, NoteSearchRequest,
    NoteSearchValue, NoteSetColorRequest, NoteUpdateRequest, RelatedBlock, RelatedNote,
    RelationKind, RelationSuggestion, RelationSuggestionKey, RelationsQueryRequest,
    RelationsQueryValue, RelationsSuggestRequest, RelationsSuggestValue, Settings,
    SettingsChangedPayload, SettingsPatch, SettingsUpdateRequest, StaleProposalError,
    SystemAccessibilityStatusValue, SystemOpenSettingsRequest, SystemOpenSettingsValue,
    SystemRestartValue, SystemUninstallValue, Ulid, UpdateApplyValue, UpdateHoldRequest,
    UpdateLeaseKind,
};
use crate::fakes::InMemoryClock;
use crate::platform;
use crate::ports::{
    err_result, io_failed, ok_result, AttachmentRecord, AttachmentStore, NoteRecord,
    PermissionService, RelationStore, SettingsPane,
};
use crate::state::HostState;
use crate::updater::{BusyLeases, LeaseKind};
use crate::wire::{EventEnvelope, NeutronResult};

// `IPC_VERSION` lives in `wire` (task 13); re-exported for existing sites.
pub use crate::wire::IPC_VERSION;

/// Wire envelope for command args (mirrors the TS `EnvelopedArgs`).
#[derive(Deserialize)]
struct EnvelopedArgs {
    v: u32,
    payload: Value,
}

/// Typed host commands. One variant per `#[tauri::command]` in the
/// foundation set. Tasks 10+ extend this enum **additively** following the
/// same pattern (new variant + `apply` arm + command fn).
pub enum HostCommand {
    NoteCreate(NoteCreateRequest),
    NoteGet(NoteGetRequest),
    NoteList(NoteListRequest),
    NoteSearch(NoteSearchRequest),
    /// Task 11: total count for the list header (FR-10 "count matches the
    /// store"). Read-only; resolves on the dispatcher like every command.
    NoteCount(NoteCountRequest),
    NoteUpdate(NoteUpdateRequest),
    /// Wave 2: set or clear a note's color (`meta.color`). Moves the rev,
    /// never `updated_at`: a color is not an edit.
    NoteSetColor(NoteSetColorRequest),
    /// H17: marks the note deleted (it can come back for 30 days).
    NoteDelete(IdRef),
    /// H17: clears the mark `NoteDelete` left. Undo for the delete toast.
    NoteRestore(IdRef),
    /// List soft-deleted notes sorted newest-deleted first for Settings -> Recently Deleted.
    NoteListDeleted,
    /// Permanently delete one soft-deleted note (`id`) or empty trash (`all: true`).
    /// Active notes can never be purged.
    NotePurge(NotePurgeRequest),
    /// Wave 2B (Rich Input Phase 1): store a validated image attachment blob.
    AttachmentPut(AttachmentPutRequest),
    /// Wave 2B: list live attachments for a note.
    AttachmentList(AttachmentListRequest),
    /// Wave 2B: delete an attachment row and unlink its blob file.
    AttachmentDelete(AttachmentDeleteRequest),
    /// Wave 4A: tags, people or notes matching a typed `#` / `@` prefix.
    RelationsSuggest(RelationsSuggestRequest),
    /// Wave 4A: the notes and bullets that tag, mention or link a target.
    RelationsQuery(RelationsQueryRequest),
    /// Wave 3A: the lifetime capture counter (read-only).
    CaptureStats,
    SettingsGet,
    /// `{ rev, patch }`: refused with `stale_proposal` unless `rev` is the
    /// current settings rev. Boxed: the patch dwarfs every other command.
    SettingsUpdate(Box<SettingsUpdateRequest>),
    HotkeyRebind(HotkeyRebindRequest),
    /// Task 16 (CAP-13): enable/disable launch at login. The OS is the
    /// source of truth; the dispatcher delegates to the AutostartService
    /// port.
    AutostartSet {
        enabled: bool,
    },
    /// Task 16: read the real launch-at-login state.
    AutostartStatus,
    /// Task 16 (S17): open a System Settings pane (closed enum — the host
    /// maps it to the exact deep link; no arbitrary URLs).
    SystemOpenSettings {
        pane: SettingsPane,
    },
    /// N4 / H20 (S17): live macOS Accessibility permission status
    /// (`AXIsProcessTrusted()`). Non-macOS returns `not_applicable`.
    SystemAccessibilityStatus,
    /// N4 / H20 (S17): flush durable state and relaunch the app cleanly so
    /// newly granted macOS Accessibility permissions take effect.
    SystemRestart,
    /// Capture slice (task 10, FR-7): save a capture as a note. The capture
    /// variants (tags / clipboard-selection material / save-and-enrich
    /// intent) ride along as optional request fields and are recorded in
    /// `meta.capture` for later slices to consume.
    CaptureSave(CaptureSaveRequest),
    /// Capture slice: dismiss bookkeeping. The draft itself lives in the
    /// capture window's UI state (never persisted); the host just acks.
    CaptureDismiss(CaptureDismissRequest),
    /// Flush pending settings edits to disk (hide/quit/update-restart
    /// hook, task 8.4). Internal: no wire command maps to it.
    FlushSettings,
    // -- Task 17 (CAP-18): signed-feed updater --------------------------------
    /// Task 17: run one update check against the signed feed (6 h cadence
    /// enforced inside the updater; the reply is the cached status when
    /// inside the window).
    UpdateCheck,
    /// Task 17: download the latest available artifact, verify its
    /// signature, and stage it. Explicit consent only — `update.check`
    /// never downloads on its own.
    UpdateDownload,
    /// Task 17: current updater status (state machine + busy leases).
    UpdateStatus,
    /// Task 17: take a busy lease (hold an update).
    UpdateHold(UpdateHoldRequest),
    /// Task 17: release a busy lease.
    UpdateUnhold(UpdateHoldRequest),
    /// Task 17: the consent command (FR-26). Flushes autosave + settings,
    /// then applies the staged update (restart). Refuses while busy.
    UpdateApply,
    /// Task 17: snooze automatic update checks for 24 h.
    UpdateDefer,
    /// Task 17: roll back to the pre-update backup (restart).
    UpdateRollback,
    /// Task 17.5: in-app uninstall. Teardown order: autostart off,
    /// hotkey unregister, then the platform installer removes the app.
    SystemUninstall,
    // -- Task 19 (CAP-11/FR-23): actions -------------------------------------
    /// Task 19: list open action items grouped by due date (OVERDUE /
    /// DUE SOON / LATER / UNDATED, local date) and every done one.
    ActionsList,
    /// Task 19: toggle an action item's done state (persists to the
    /// note's meta["actions"]; bumps the note rev).
    ActionsToggle(ActionsToggleRequest),
    /// Task 19: move an action item one step up/down within its note.
    ActionsReorder(ActionsReorderRequest),
    /// Wave 2: set or clear an action item's due date (persists like toggle).
    ActionsSetDue(ActionsSetDueRequest),
    /// Wave 2 E: line to action. Appends a manual action to the note's
    /// meta["actions"] (the body is never touched); bumps the note rev.
    ActionsCreate(ActionsCreateRequest),
    /// Hide an action (or bring it back, for Undo). The item stays in the
    /// note's meta with `removed` set; bumps the note rev.
    ActionsRemove(ActionsRemoveRequest),
    /// Forget a note's open actions and removals and find them again, or put
    /// a snapshot back (Undo). Answers the snapshot it replaced; bumps the rev.
    ActionsReset(ActionsResetRequest),
    /// Task 21: export all notes + app data in the documented open format.
    ExportRun(ExportRunRequest),
}

/// A `*.changed` event awaiting broadcast: (event name, payload value).
pub type PendingEvent = (String, Value);

pub fn err_value(error: NeutronError) -> Value {
    serde_json::to_value(err_result::<Value>(error)).expect("error serializes")
}

/// Public alongside [`parse_envelope`] for binary-side commands that ack
/// without dispatching (window-management side effects, e.g.
/// `capture.summon`).
pub fn ok_value<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(ok_result(value)).expect("result serializes")
}

/// Serialize a port-level [`NeutronResult`] to its wire value. Used when a
/// repo call fails: the typed error passes through unchanged.
fn result_value<T: serde::Serialize>(result: NeutronResult<T>) -> Value {
    serde_json::to_value(&result).expect("result serializes")
}

fn not_found_error(resource: &str, id: &str) -> NeutronError {
    NeutronError::NotFoundError(NotFoundError {
        class: "not_found".to_string(),
        resource: resource.to_string(),
        id: Some(id.to_string()),
        message: None,
    })
}

fn not_found(resource: &str, id: &str) -> Value {
    err_value(not_found_error(resource, id))
}

/// Fallible parse of a stored ULID string into the contract newtype (`AUDIT-05`).
/// Returns `io_failed` on corrupted/invalid strings instead of panicking the
/// single-writer task.
fn try_contract_ulid(id: &str) -> Result<Ulid, NeutronError> {
    Ulid::try_from(id)
        .map_err(|e| io_failed("store.decode", format!("corrupted stored ULID '{id}': {e}")))
}

/// Fallible parse of a stored ISO-8601 timestamp into the contract datetime
/// type (`AUDIT-05`). Returns `io_failed` instead of panicking on bad rows.
fn try_contract_time(iso: &str) -> Result<chrono::DateTime<chrono::Utc>, NeutronError> {
    iso.parse().map_err(|e| {
        io_failed(
            "store.decode",
            format!("corrupted stored timestamp '{iso}': {e}"),
        )
    })
}

fn deleted_snippet(body: &str) -> String {
    const MAX_CHARS: usize = 160;
    let collapsed: String = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= MAX_CHARS {
        return collapsed;
    }
    let truncated: String = collapsed
        .chars()
        .take(MAX_CHARS.saturating_sub(1))
        .collect();
    format!("{}…", truncated.trim_end())
}

fn days_remaining_in_trash(
    deleted_at: chrono::DateTime<chrono::Utc>,
    now: chrono::DateTime<chrono::Utc>,
) -> i64 {
    let expires_at = deleted_at + chrono::Duration::days(crate::store::schema::TRASH_DAYS);
    let rem_secs = (expires_at - now).num_seconds();
    if rem_secs <= 0 {
        0
    } else {
        ((rem_secs + 86_399) / 86_400).min(crate::store::schema::TRASH_DAYS)
    }
}

fn try_wire_note(note: &NoteRecord) -> Result<Note, NeutronError> {
    Ok(Note {
        id: try_contract_ulid(&note.id)?,
        rev: note.rev,
        title: note.title.clone(),
        body: note.body.clone(),
        tags: note.tags.clone(),
        meta: note.meta.clone(),
        created_at: try_contract_time(&note.created_at)?,
        updated_at: try_contract_time(&note.updated_at)?,
    })
}

fn try_note_changed(
    note_id: &str,
    rev: i64,
    change: NoteChangedPayloadChange,
) -> Result<PendingEvent, NeutronError> {
    let payload = serde_json::to_value(NoteChangedPayload {
        note_id: try_contract_ulid(note_id)?,
        rev,
        change,
    })
    .map_err(|e| io_failed("event.encode", format!("note.changed: {e}")))?;
    Ok(("note.changed".to_string(), payload))
}

/// Keep `meta.actions` in step with a body that is about to be saved over
/// `prev` (None for a new note).
fn reconcile_actions(
    meta: &mut serde_json::Map<String, Value>,
    body: &str,
    prev: Option<&str>,
    now_iso: &str,
) {
    let today = crate::actions::local_date(now_iso, &chrono::Local).to_string();
    let (_, done_at) = crate::actions::utc_date_and_timestamp(now_iso);
    crate::actions::reconcile(meta, body, prev, &today, &done_at);
}

/// Apply one command to the host state.
///
/// Returns the wire `NeutronResult` value plus any `*.changed` events to
/// broadcast. Pure apart from `now_iso` and the durable store, which the
/// caller supplies (the dispatcher passes the system clock and the
/// single-writer repo; tests pass fixed timestamps and the in-memory
/// fake).
///
/// Note commands resolve only after the store commit returns: `save` /
/// `delete` ack durability before the reply is sent (AD-9).
pub async fn apply(
    state: &mut HostState,
    cmd: HostCommand,
    now_iso: &str,
) -> (Value, Vec<PendingEvent>) {
    match cmd {
        HostCommand::NoteCreate(req) => {
            let id = ulid::Ulid::new().to_string();
            let mut meta = serde_json::Map::new();
            reconcile_actions(&mut meta, &req.body, None, now_iso);
            let record = NoteRecord {
                id: id.clone(),
                rev: 1,
                title: req.title.unwrap_or_default(),
                body: req.body,
                tags: req.tags,
                meta,
                created_at: now_iso.to_string(),
                updated_at: now_iso.to_string(),
                legacy_id: None,
                // Computed by the store on save.
                content_hash: String::new(),
            };
            match state.repo.save(record).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    match (
                        try_wire_note(&saved),
                        try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Created),
                    ) {
                        (Ok(wire), Ok(event)) => (ok_value(wire), vec![event]),
                        (Err(e), _) | (_, Err(e)) => (err_value(e), vec![]),
                    }
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::CaptureSave(req) => {
            // Capture is title-less; the variants ride in `meta.capture`
            // so later slices (enrich, notebook targeting) can consume them.
            let mut capture_meta = serde_json::Map::new();
            if let Some(source) = req.source {
                capture_meta.insert("source".to_string(), Value::String(source.to_string()));
            }
            if let Some(material) = req.material {
                capture_meta.insert("material".to_string(), Value::String(material.to_string()));
            }
            if req.enrich == Some(true) {
                capture_meta.insert("enrich".to_string(), Value::Bool(true));
            }
            let mut meta = serde_json::Map::new();
            if !capture_meta.is_empty() {
                meta.insert("capture".to_string(), Value::Object(capture_meta));
            }
            let id = ulid::Ulid::new().to_string();
            // Capture image paste: validate every image before anything is
            // written (MIME allowlist, magic bytes, size cap); one bad image
            // refuses the whole save. Each image becomes a `neutron-asset://`
            // line in the body, the canonical reference the Reader renders.
            let mut body = req.body;
            let mut images: Vec<(AttachmentRecord, Vec<u8>)> =
                Vec::with_capacity(req.attachments.len());
            for att in &req.attachments {
                let mime = att.mime.to_string();
                let (bytes, sha256) =
                    match decode_and_validate_base64(&mime, att.data_base64.as_str()) {
                        Ok(v) => v,
                        Err(msg) => return (err_value(io_failed("capture.save", msg)), vec![]),
                    };
                let att_id = ulid::Ulid::new().to_string();
                let rel_path = match build_rel_path(&sha256, &att_id, &mime) {
                    Ok(p) => p,
                    Err(msg) => return (err_value(io_failed("capture.save", msg)), vec![]),
                };
                if !body.is_empty() {
                    body.push('\n');
                }
                body.push_str(&format!("![image]({NEUTRON_ASSET_SCHEME}{att_id})"));
                images.push((
                    AttachmentRecord {
                        id: att_id,
                        note_id: id.clone(),
                        mime,
                        byte_size: i64::try_from(bytes.len()).unwrap_or(i64::MAX),
                        sha256,
                        width: None,
                        height: None,
                        rel_path,
                        created_at: now_iso.to_string(),
                    },
                    bytes,
                ));
            }
            reconcile_actions(&mut meta, &body, None, now_iso);
            let record = NoteRecord {
                id: id.clone(),
                rev: 1,
                title: String::new(),
                body,
                tags: req.tags.into_iter().map(String::from).collect(),
                meta,
                created_at: now_iso.to_string(),
                updated_at: now_iso.to_string(),
                legacy_id: None,
                // Computed by the store on save.
                content_hash: String::new(),
            };
            // Same durability contract as note.create (task 8): the reply is
            // only sent after the repo acknowledges the write, so a SIGKILL
            // before the ack can never lose an acknowledged capture. The
            // lifetime counter (H16) is bumped in that same transaction.
            let saved = if images.is_empty() {
                state.repo.save_capture(record).await
            } else {
                state
                    .attachments
                    .save_capture_with_attachments(record, images)
                    .await
            };
            match saved {
                NeutronResult::OkResult {
                    value: (saved, number),
                    ..
                } => match (
                    try_wire_note(&saved),
                    try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Created),
                ) {
                    (Ok(note), Ok(event)) => {
                        let value = CaptureSaveValue {
                            note,
                            // The bump makes it >= 1; never panic the writer.
                            capture_number: std::num::NonZeroU64::new(number as u64)
                                .unwrap_or(std::num::NonZeroU64::MIN),
                        };
                        (ok_value(value), vec![event])
                    }
                    (Err(e), _) | (_, Err(e)) => (err_value(e), vec![]),
                },
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::CaptureDismiss(_req) => {
            // Drafts live in the capture window's UI state (UX draft rule);
            // the host has nothing to persist. Ack so the UI can animate out.
            // Release the capture busy lease (idempotent).
            state.leases.set_capture_held(false);
            let _ = state
                .updater
                .release_lease(LeaseKind::from(UpdateLeaseKind::Capture))
                .await;
            (ok_value(CaptureDismissValue { dismissed: true }), vec![])
        }
        HostCommand::NoteGet(NoteGetRequest { id }) => {
            let id_str = id.as_str().to_string();
            match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => match try_wire_note(&note) {
                    Ok(wire) => (ok_value(wire), vec![]),
                    Err(e) => (err_value(e), vec![]),
                },
                NeutronResult::OkResult { value: None, .. } => (not_found("note", &id_str), vec![]),
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteList(req) => {
            let limit = req
                .limit
                .map(|n| n.get() as usize)
                .unwrap_or(50)
                .clamp(1, 200);
            match state
                .repo
                .list(req.cursor.as_deref(), limit, req.tag.as_deref())
                .await
            {
                NeutronResult::OkResult { value: page, .. } => {
                    let mut notes = Vec::with_capacity(page.notes.len());
                    for n in &page.notes {
                        match try_wire_note(n) {
                            Ok(wire) => notes.push(wire),
                            Err(e) => return (err_value(e), vec![]),
                        }
                    }
                    let value = NoteListValue {
                        notes,
                        next_cursor: page.next_cursor,
                    };
                    (ok_value(value), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteSearch(req) => {
            let limit = req
                .limit
                .map(|n| n.get() as usize)
                .unwrap_or(50)
                .clamp(1, 200);
            // The wire `note.search` is first-page only (no cursor field);
            // the repo supports keyset cursors for future verbs.
            let query: String = req.query.into();
            match state.repo.search(&query, None, limit).await {
                NeutronResult::OkResult { value: page, .. } => {
                    let mut results = Vec::with_capacity(page.hits.len());
                    for hit in page.hits {
                        match (
                            try_contract_ulid(&hit.note.id),
                            try_contract_time(&hit.note.updated_at),
                        ) {
                            (Ok(id), Ok(updated_at)) => results.push(NoteHit {
                                id,
                                score: Some(hit.score),
                                snippet: hit.snippet,
                                title: hit.note.title,
                                updated_at,
                            }),
                            (Err(e), _) | (_, Err(e)) => return (err_value(e), vec![]),
                        }
                    }
                    let value = NoteSearchValue {
                        results,
                        total: page.total,
                    };
                    (ok_value(value), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteCount(req) => match state.repo.count(req.tag.as_deref()).await {
            NeutronResult::OkResult { value: n, .. } => {
                (ok_value(NoteCountValue { count: n.max(0) }), vec![])
            }
            err => (result_value(err), vec![]),
        },
        HostCommand::NoteUpdate(req) => {
            let id_str = req.id.as_str().to_string();
            let mut note = match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => note,
                NeutronResult::OkResult { value: None, .. } => {
                    return (not_found("note", &id_str), vec![])
                }
                err => return (result_value(err), vec![]),
            };
            if note.rev != req.rev {
                return (
                    err_value(NeutronError::StaleProposalError(StaleProposalError {
                        class: "stale_proposal".to_string(),
                        expected_rev: req.rev,
                        actual_rev: note.rev,
                        note_id: Some(id_str.clone()),
                        message: None,
                    })),
                    vec![],
                );
            }
            if let Some(title) = req.title {
                note.title = title;
            }
            if let Some(body) = req.body {
                let prev = std::mem::replace(&mut note.body, body);
                reconcile_actions(&mut note.meta, &note.body, Some(&prev), now_iso);
            }
            // The wire `tags` is a plain array (no Option): an empty array
            // is indistinguishable from "not sent", so empty means no
            // change. Tag clearing, if ever needed, ships as a new verb.
            if !req.tags.is_empty() {
                note.tags = req.tags;
            }
            note.rev += 1;
            note.updated_at = now_iso.to_string();
            match state.repo.save(note).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    match (
                        try_wire_note(&saved),
                        try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Updated),
                    ) {
                        (Ok(wire), Ok(event)) => (ok_value(wire), vec![event]),
                        (Err(e), _) | (_, Err(e)) => (err_value(e), vec![]),
                    }
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteSetColor(req) => {
            let id_str = req.id.as_str().to_string();
            let mut note = match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => note,
                NeutronResult::OkResult { value: None, .. } => {
                    return (not_found("note", &id_str), vec![])
                }
                err => return (result_value(err), vec![]),
            };
            match req.color {
                Some(color) => {
                    note.meta
                        .insert("color".to_string(), Value::String(color.to_string()));
                }
                None => {
                    note.meta.remove("color");
                }
            }
            // The rev moves so every view re-reads; `updated_at` stays, so
            // the note keeps its date and its place in the list.
            note.rev += 1;
            match state.repo.save(note).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    match (
                        try_wire_note(&saved),
                        try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Updated),
                    ) {
                        (Ok(wire), Ok(event)) => (ok_value(wire), vec![event]),
                        (Err(e), _) | (_, Err(e)) => (err_value(e), vec![]),
                    }
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteDelete(IdRef { id }) => {
            let id_str = id.as_str().to_string();
            // Load first for the event rev (single writer: no race).
            let rev = match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => note.rev,
                NeutronResult::OkResult { value: None, .. } => {
                    return (not_found("note", &id_str), vec![])
                }
                err => return (result_value(err), vec![]),
            };
            match state.repo.soft_delete(&id_str, now_iso).await {
                NeutronResult::OkResult { value: true, .. } => {
                    match try_note_changed(&id_str, rev, NoteChangedPayloadChange::Deleted) {
                        Ok(event) => (ok_value(IdRef { id }), vec![event]),
                        Err(e) => (err_value(e), vec![]),
                    }
                }
                NeutronResult::OkResult { value: false, .. } => {
                    (not_found("note", &id_str), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteRestore(IdRef { id }) => {
            let id_str = id.as_str().to_string();
            match state.repo.restore(&id_str).await {
                NeutronResult::OkResult { value: true, .. } => {
                    // The note is live again: a re-read of it is what the
                    // views need, so it travels as an update at its own rev.
                    let rev = match state.repo.load(&id_str).await {
                        NeutronResult::OkResult {
                            value: Some(note), ..
                        } => note.rev,
                        NeutronResult::OkResult { value: None, .. } => {
                            return (not_found("note", &id_str), vec![])
                        }
                        err => return (result_value(err), vec![]),
                    };
                    match try_note_changed(&id_str, rev, NoteChangedPayloadChange::Updated) {
                        Ok(event) => (ok_value(IdRef { id }), vec![event]),
                        Err(e) => (err_value(e), vec![]),
                    }
                }
                NeutronResult::OkResult { value: false, .. } => {
                    (not_found("note", &id_str), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NoteListDeleted => {
            let now_dt = match try_contract_time(now_iso) {
                Ok(dt) => dt,
                Err(e) => return (err_value(e), vec![]),
            };
            match state.repo.list_deleted().await {
                NeutronResult::OkResult { value: records, .. } => {
                    let mut notes = Vec::with_capacity(records.len());
                    for rec in records {
                        let id = match try_contract_ulid(&rec.id) {
                            Ok(u) => u,
                            Err(e) => return (err_value(e), vec![]),
                        };
                        let deleted_at = match try_contract_time(&rec.deleted_at) {
                            Ok(dt) => dt,
                            Err(e) => return (err_value(e), vec![]),
                        };
                        let days_remaining = days_remaining_in_trash(deleted_at, now_dt);
                        notes.push(DeletedNote {
                            id,
                            title: rec.title,
                            snippet: deleted_snippet(&rec.body),
                            deleted_at,
                            days_remaining,
                        });
                    }
                    (ok_value(NoteListDeletedValue { notes }), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::NotePurge(NotePurgeRequest { id, all }) => match (id, all) {
            (Some(_), Some(true)) => (
                err_value(io_failed(
                    "note.purge",
                    "specify either id or all: true, not both",
                )),
                vec![],
            ),
            (None, None) | (None, Some(false)) => (
                err_value(io_failed("note.purge", "specify id or all: true")),
                vec![],
            ),
            (Some(id), None | Some(false)) => {
                let id_str = id.as_str().to_string();
                match state.repo.purge_deleted(&id_str).await {
                    NeutronResult::OkResult { value: true, .. } => {
                        (ok_value(NotePurgeValue { purged: 1 }), vec![])
                    }
                    NeutronResult::OkResult { value: false, .. } => {
                        (not_found("note", &id_str), vec![])
                    }
                    err => (result_value(err), vec![]),
                }
            }
            (None, Some(true)) => match state.repo.purge_all_deleted().await {
                NeutronResult::OkResult { value: count, .. } => (
                    ok_value(NotePurgeValue {
                        purged: count as i64,
                    }),
                    vec![],
                ),
                err => (result_value(err), vec![]),
            },
        },
        HostCommand::AttachmentPut(req) => {
            let note_id = req.note_id.as_str().to_string();
            let mime_str = req.mime.to_string();
            let (bytes, sha256) =
                match decode_and_validate_base64(&mime_str, req.data_base64.as_str()) {
                    Ok(v) => v,
                    Err(msg) => return (err_value(io_failed("attachment.put", msg)), vec![]),
                };
            let id_str = ulid::Ulid::new().to_string();
            let rel_path = match build_rel_path(&sha256, &id_str, &mime_str) {
                Ok(p) => p,
                Err(msg) => return (err_value(io_failed("attachment.put", msg)), vec![]),
            };
            let width = req.width.map(|w| w.get() as i64);
            let height = req.height.map(|h| h.get() as i64);
            let rec = AttachmentRecord {
                id: id_str.clone(),
                note_id,
                mime: mime_str,
                byte_size: bytes.len() as i64,
                sha256,
                width,
                height,
                rel_path,
                created_at: now_iso.to_string(),
            };
            match state.attachments.put_attachment(rec, bytes).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    let ulid = match try_contract_ulid(&saved.id) {
                        Ok(u) => u,
                        Err(e) => return (err_value(e), vec![]),
                    };
                    let url_str = format!("{NEUTRON_ASSET_SCHEME}{}", saved.id);
                    let url = match url_str.parse() {
                        Ok(u) => u,
                        Err(e) => {
                            return (
                                err_value(io_failed("attachment.put", format!("invalid url: {e}"))),
                                vec![],
                            )
                        }
                    };
                    (
                        ok_value(AttachmentPutValue {
                            id: ulid,
                            url,
                            mime: req.mime,
                            byte_size: saved.byte_size,
                            width: saved
                                .width
                                .and_then(|w| u64::try_from(w).ok())
                                .and_then(std::num::NonZeroU64::new),
                            height: saved
                                .height
                                .and_then(|h| u64::try_from(h).ok())
                                .and_then(std::num::NonZeroU64::new),
                        }),
                        vec![],
                    )
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::AttachmentList(req) => {
            let note_id = req.note_id.as_str();
            match state.attachments.list_attachments(note_id).await {
                NeutronResult::OkResult { value: records, .. } => {
                    let mut attachments = Vec::with_capacity(records.len());
                    for rec in records {
                        let id = match try_contract_ulid(&rec.id) {
                            Ok(u) => u,
                            Err(e) => return (err_value(e), vec![]),
                        };
                        let note_id = match try_contract_ulid(&rec.note_id) {
                            Ok(u) => u,
                            Err(e) => return (err_value(e), vec![]),
                        };
                        let mime = match rec.mime.as_str() {
                            "image/png" => AttachmentMime::ImagePng,
                            "image/jpeg" => AttachmentMime::ImageJpeg,
                            "image/webp" => AttachmentMime::ImageWebp,
                            "image/gif" => AttachmentMime::ImageGif,
                            other => {
                                return (
                                    err_value(io_failed(
                                        "attachment.list",
                                        format!("unknown stored mime '{other}'"),
                                    )),
                                    vec![],
                                );
                            }
                        };
                        let sha256 = match rec.sha256.parse() {
                            Ok(s) => s,
                            Err(e) => {
                                return (
                                    err_value(io_failed(
                                        "attachment.list",
                                        format!("invalid sha256: {e}"),
                                    )),
                                    vec![],
                                );
                            }
                        };
                        let url = match format!("{NEUTRON_ASSET_SCHEME}{}", rec.id).parse() {
                            Ok(u) => u,
                            Err(e) => {
                                return (
                                    err_value(io_failed(
                                        "attachment.list",
                                        format!("invalid url: {e}"),
                                    )),
                                    vec![],
                                );
                            }
                        };
                        let created_at = match try_contract_time(&rec.created_at) {
                            Ok(dt) => dt,
                            Err(e) => return (err_value(e), vec![]),
                        };
                        attachments.push(AttachmentInfo {
                            id,
                            note_id,
                            mime,
                            byte_size: rec.byte_size,
                            sha256,
                            width: rec
                                .width
                                .and_then(|w| u64::try_from(w).ok())
                                .and_then(std::num::NonZeroU64::new),
                            height: rec
                                .height
                                .and_then(|h| u64::try_from(h).ok())
                                .and_then(std::num::NonZeroU64::new),
                            url,
                            created_at,
                        });
                    }
                    (ok_value(AttachmentListValue { attachments }), vec![])
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::AttachmentDelete(req) => {
            let id_str = req.id.as_str().to_string();
            match state.attachments.delete_attachment(&id_str).await {
                NeutronResult::OkResult { value: deleted, .. } => (
                    ok_value(AttachmentDeleteValue {
                        id: req.id,
                        deleted,
                    }),
                    vec![],
                ),
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::SettingsGet => (ok_value(state.settings.clone()), vec![]),
        HostCommand::SettingsUpdate(req) => {
            // Optimistic concurrency, same pattern as `note.update`: the
            // caller read `rev` from `settings.get` / `settings.changed`.
            // `hotkey.rebind` and carry-over also bump it, so a stale caller re-reads and retries.
            if req.rev != state.settings.rev {
                return (
                    err_value(NeutronError::StaleProposalError(StaleProposalError {
                        class: "stale_proposal".to_string(),
                        expected_rev: req.rev,
                        actual_rev: state.settings.rev,
                        note_id: None,
                        message: Some("settings changed since they were read".to_string()),
                    })),
                    vec![],
                );
            }
            if let Err(refused) = validate_settings_patch(&req.patch) {
                return (err_value(refused), vec![]);
            }
            // Companion progression: a bug or an older build must never undo a prestige.
            if let Some(asked) = req.patch.prestige {
                let current = state.settings.prestige.unwrap_or(0);
                if asked < current {
                    return (
                        err_value(io_failed(
                            "settings.update",
                            format!("prestige never goes down ({current} saved, {asked} asked)"),
                        )),
                        vec![],
                    );
                }
            }
            if repick_locked(&state.settings, &req.patch) {
                return (
                    err_value(io_failed("settings.update", "Tally joins at Edition II")),
                    vec![],
                );
            }
            // AUDIT-30: clone -> mutate -> write atomically to disk FIRST;
            // only commit memory and emit `settings.changed` on `Ok(())`.
            let mut candidate = state.settings.clone();
            apply_settings_patch(&mut candidate, req.patch);
            if let Err(e) = commit_settings(state, candidate) {
                return (err_value(e), vec![]);
            }
            let rev = state.settings.rev;
            let event = (
                "settings.changed".to_string(),
                serde_json::to_value(SettingsChangedPayload { rev })
                    .expect("event payload serializes"),
            );
            (ok_value(state.settings.clone()), vec![event])
        }
        HostCommand::HotkeyRebind(req) => {
            if req.bindings.is_empty() {
                return (
                    err_value(io_failed(
                        "hotkey.rebind",
                        "at least one binding is required",
                    )),
                    vec![],
                );
            }
            if let Err(e) = crate::hotkeys::validate_bindings(&req.bindings) {
                return (err_value(e), vec![]);
            }
            // Task 16 (FR-28): the swap is atomic — register the new
            // accelerators BEFORE releasing the old ones. On any failure
            // the old bindings stay active and the contract `hotkey_taken`
            // error is returned; settings are untouched.
            let old_keys: Vec<String> = state
                .settings
                .hotkeys
                .iter()
                .map(|b| b.keys.to_string())
                .collect();
            let new_keys: Vec<String> = req.bindings.iter().map(|b| b.keys.to_string()).collect();
            if let crate::wire::NeutronResult::ErrResult { error, .. } =
                crate::hotkeys::atomic_swap(&*state.hotkeys, &old_keys, &new_keys).await
            {
                return (err_value(error), vec![]);
            }
            // AUDIT-30: persist settings atomically BEFORE committing memory;
            // if disk write fails, roll back the OS hotkey registration so
            // settings and OS hotkeys stay consistent.
            let mut candidate = state.settings.clone();
            candidate.hotkeys = req.bindings.clone();
            candidate.rev += 1;
            if let Err(e) = commit_settings(state, candidate) {
                let _ = crate::hotkeys::atomic_swap(&*state.hotkeys, &new_keys, &old_keys).await;
                return (err_value(e), vec![]);
            }
            let event = (
                "hotkey.status".to_string(),
                serde_json::to_value(HotkeyStatusPayload {
                    bindings: req.bindings.clone(),
                    conflicts: Vec::<HotkeyConflict>::new(),
                })
                .expect("event payload serializes"),
            );
            (
                ok_value(HotkeyRebindValue {
                    bindings: req.bindings,
                }),
                vec![event],
            )
        }
        HostCommand::AutostartSet { enabled } => match state.autostart.set_enabled(enabled).await {
            crate::wire::NeutronResult::OkResult { .. } => {
                (ok_value(AutostartValue { enabled }), vec![])
            }
            crate::wire::NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::AutostartStatus => match state.autostart.is_enabled().await {
            crate::wire::NeutronResult::OkResult { value, .. } => {
                (ok_value(AutostartValue { enabled: value }), vec![])
            }
            crate::wire::NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::SystemOpenSettings { pane } => {
            match state.system.open_settings_pane(pane).await {
                crate::wire::NeutronResult::OkResult { value, .. } => {
                    (ok_value(SystemOpenSettingsValue { opened: value }), vec![])
                }
                crate::wire::NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::SystemAccessibilityStatus => {
            match state.permissions.accessibility_status().await {
                NeutronResult::OkResult { value, .. } => (
                    ok_value(SystemAccessibilityStatusValue { status: value }),
                    vec![],
                ),
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::SystemRestart => {
            if let Err(e) = state.flush_settings() {
                return (err_value(e.neutron_error()), vec![]);
            }
            let _ = state.updater.note_clean_exit();
            match state.restarter.restart().await {
                NeutronResult::OkResult { .. } => {
                    (ok_value(SystemRestartValue { restarted: true }), vec![])
                }
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::FlushSettings => match state.flush_settings() {
            Ok(flushed) => (ok_value(serde_json::json!({ "flushed": flushed })), vec![]),
            Err(e) => (err_value(e.neutron_error()), vec![]),
        },
        // -- Task 17 (CAP-18): signed-feed updater -----------------------------
        HostCommand::UpdateCheck => match state.updater.check().await {
            NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
            NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::UpdateDownload => match state.updater.download_and_stage().await {
            NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
            NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::UpdateStatus => match state.updater.status().await {
            NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
            NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::UpdateHold(req) => {
            match state.updater.acquire_lease(LeaseKind::from(req.kind)).await {
                NeutronResult::OkResult { .. } => match state.updater.status().await {
                    NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
                    NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
                },
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::UpdateUnhold(req) => {
            match state.updater.release_lease(LeaseKind::from(req.kind)).await {
                NeutronResult::OkResult { .. } => match state.updater.status().await {
                    NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
                    NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
                },
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        HostCommand::UpdateApply => {
            // The consent command (FR-26). Flush durable state FIRST so
            // nothing is lost across the update restart, then hand off to
            // the updater — which refuses with `update_busy` while a busy
            // lease is held.
            if let Err(e) = state.flush_settings() {
                return (err_value(e.neutron_error()), vec![]);
            }
            (
                update_apply_after_flush(state.updater.as_ref()).await,
                vec![],
            )
        }
        HostCommand::UpdateDefer => match state.updater.defer().await {
            NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
            NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::UpdateRollback => match state.updater.rollback().await {
            NeutronResult::OkResult { value, .. } => (ok_value(value), vec![]),
            NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
        },
        HostCommand::SystemUninstall => {
            // Teardown order: autostart off, hotkey unregister, then the
            // platform installer removes the app. Failures abort with the
            // typed error — a half-uninstalled app is worse than a loud no.
            if let NeutronResult::ErrResult { error, .. } = state.autostart.set_enabled(false).await
            {
                return (err_value(error), vec![]);
            }
            for binding in state.settings.hotkeys.clone() {
                if let NeutronResult::ErrResult { error, .. } =
                    state.hotkeys.unregister(binding.keys.to_string()).await
                {
                    return (err_value(error), vec![]);
                }
            }
            match state.updater.uninstall().await {
                NeutronResult::OkResult { .. } => {
                    (ok_value(SystemUninstallValue { uninstalled: true }), vec![])
                }
                NeutronResult::ErrResult { error, .. } => (err_value(error), vec![]),
            }
        }
        // -- Wave 4A: relations (read-only; normally served off-writer) -------
        HostCommand::RelationsSuggest(req) => (
            relations_suggest_from(state.relations.as_ref(), &req).await,
            vec![],
        ),
        HostCommand::RelationsQuery(req) => (
            relations_query_from(state.relations.as_ref(), &req).await,
            vec![],
        ),
        // -- Wave 3A: lifetime captures (normally served off-writer) ----------
        HostCommand::CaptureStats => (capture_stats_from(state.repo.as_ref()).await, vec![]),
        // -- Task 19 (CAP-11/FR-23): actions ---------------------------------
        HostCommand::ActionsList => (
            actions_list_from(state.repo.as_ref(), now_iso).await,
            vec![],
        ),
        HostCommand::ActionsToggle(req) => {
            let (_today, done_at) = crate::actions::utc_date_and_timestamp(now_iso);
            edit_action(state.repo.as_ref(), &req.note_id, now_iso, |items, body| {
                let updated = crate::actions::toggle_in(items, &req.action_id, req.done, &done_at)?;
                // A checkbox line follows the action, so the note shows it too.
                if let Some(ticked) =
                    crate::body_lines::set_checkbox(body, updated.first_line(), req.done)
                {
                    *body = ticked;
                }
                Ok(updated)
            })
            .await
        }
        HostCommand::ActionsReorder(req) => {
            let up = req.direction == ActionsReorderRequestDirection::Up;
            edit_action(state.repo.as_ref(), &req.note_id, now_iso, |items, _| {
                crate::actions::reorder_in(items, &req.action_id, up)
            })
            .await
        }
        HostCommand::ActionsSetDue(req) => {
            let due = req.due.as_deref().map(String::as_str);
            if let Err(msg) = crate::actions::check_due(due) {
                return (err_value(io_failed("actions.set_due", msg)), vec![]);
            }
            edit_action(state.repo.as_ref(), &req.note_id, now_iso, |items, _| {
                crate::actions::set_due_in(items, &req.action_id, due)
            })
            .await
        }
        HostCommand::ActionsRemove(req) => {
            edit_action(state.repo.as_ref(), &req.note_id, now_iso, |items, _| {
                crate::actions::remove_in(items, &req.action_id, req.removed)
            })
            .await
        }
        HostCommand::ActionsReset(req) => {
            let id_str = req.note_id.as_str().to_string();
            let mut note = match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => note,
                NeutronResult::OkResult { value: None, .. } => {
                    return (not_found("note", &id_str), vec![])
                }
                err => return (result_value(err), vec![]),
            };
            let snapshot = match &req.restore {
                Some(text) => crate::actions::restore(&mut note.meta, text),
                None if req.clear == Some(true) => Ok(crate::actions::clear(&mut note.meta)),
                None => {
                    let today = crate::actions::local_date(now_iso, &chrono::Local).to_string();
                    let (_, done_at) = crate::actions::utc_date_and_timestamp(now_iso);
                    Ok(crate::actions::reset(
                        &mut note.meta,
                        &note.body,
                        &today,
                        &done_at,
                    ))
                }
            };
            let snapshot = match snapshot {
                Ok(snapshot) => snapshot,
                Err(msg) => return (err_value(io_failed("actions.reset", msg)), vec![]),
            };
            note.rev += 1;
            note.updated_at = now_iso.to_string();
            match state.repo.save(note).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    match try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Updated)
                    {
                        Ok(event) => (ok_value(ActionsResetValue { snapshot }), vec![event]),
                        Err(e) => (err_value(e), vec![]),
                    }
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::ActionsCreate(req) => {
            let id_str = req.note_id.as_str().to_string();
            let mut note = match state.repo.load(&id_str).await {
                NeutronResult::OkResult {
                    value: Some(note), ..
                } => note,
                NeutronResult::OkResult { value: None, .. } => {
                    return (not_found("note", &id_str), vec![])
                }
                err => return (result_value(err), vec![]),
            };
            let lines: Vec<String> = req.lines.iter().map(|l| l.to_string()).collect();
            let (new_id, appended) = match crate::actions::append_manual(
                &mut note.meta,
                &req.text,
                (!lines.is_empty()).then_some(lines.as_slice()),
                req.due.as_ref().map(|d| d.as_str()),
                &crate::actions::local_date(now_iso, &chrono::Local).to_string(),
            ) {
                Ok(found) => found,
                Err(msg) => return (err_value(io_failed("actions.create", msg)), vec![]),
            };
            if !appended {
                // The line is an open action already: it comes back, no write.
                return match crate::actions::parse_meta_actions(&note.meta)
                    .into_iter()
                    .find(|a| a.id == new_id)
                {
                    Some(open) => (
                        ok_value(crate::actions::to_contract_public(
                            &note,
                            &open,
                            &chrono::Local,
                        )),
                        vec![],
                    ),
                    None => (not_found("action", &new_id), vec![]),
                };
            }
            note.rev += 1;
            note.updated_at = now_iso.to_string();
            match state.repo.save(note).await {
                NeutronResult::OkResult { value: saved, .. } => {
                    // The reply is read back from what was stored.
                    let Some(created) = crate::actions::parse_meta_actions(&saved.meta)
                        .into_iter()
                        .find(|a| a.id == new_id)
                    else {
                        return (not_found("action", &new_id), vec![]);
                    };
                    match try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Updated)
                    {
                        Ok(event) => (
                            ok_value(crate::actions::to_contract_public(
                                &saved,
                                &created,
                                &chrono::Local,
                            )),
                            vec![event],
                        ),
                        Err(e) => (err_value(e), vec![]),
                    }
                }
                err => (result_value(err), vec![]),
            }
        }
        HostCommand::ExportRun(req) => {
            let repo: Arc<dyn crate::ports::NoteRepo> = state.repo.clone();
            let attachments: Arc<dyn AttachmentStore> = state.attachments.clone();
            (
                crate::export::export_run(repo.as_ref(), attachments.as_ref(), &req).await,
                vec![],
            )
        }
    }
}

/// Render a [`NeutronError`] as the human string the UI shows in the
/// update banner's "deferred" state.
fn error_message(error: &NeutronError) -> String {
    match error {
        NeutronError::UpdateBusyError(e) => e.message.clone().unwrap_or_default(),
        other => format!("{other:?}"),
    }
}

/// True for the soft-busy refusal (`update.apply` while a lease is held).
fn is_update_busy(error: &NeutronError) -> bool {
    matches!(error, NeutronError::UpdateBusyError(_))
}

/// Apply a staged update after durable settings have been flushed. Shared
/// between `apply()` and the off-writer `DispatcherHandle` fast path (`AUDIT-04`).
async fn update_apply_after_flush(updater: &dyn crate::ports::Updater) -> Value {
    match updater.apply_staged().await {
        NeutronResult::OkResult { .. } => ok_value(UpdateApplyValue {
            applied: true,
            deferred_reason: None,
        }),
        NeutronResult::ErrResult { error, .. } => {
            // A busy refusal is a *soft* no: the UI keeps polling
            // `update.status` and re-prompts when idle. Any other
            // error is a hard failure.
            let reason = error_message(&error);
            if is_update_busy(&error) {
                ok_value(UpdateApplyValue {
                    applied: false,
                    deferred_reason: Some(reason),
                })
            } else {
                err_value(error)
            }
        }
    }
}

/// Shared `actions.list` implementation (`AUDIT-04`, `AUDIT-17`): uses the
/// indexed `list_notes_with_actions` query instead of full-vault pagination.
async fn actions_list_from(repo: &dyn crate::ports::NoteRepo, now_iso: &str) -> Value {
    match repo.list_notes_with_actions().await {
        NeutronResult::OkResult { value: notes, .. } => {
            ok_value(crate::actions::list_value(&notes, now_iso, &chrono::Local))
        }
        err => result_value(err),
    }
}

/// `actions.toggle` / `reorder` / `set_due` / `remove`: apply `edit` to the note's
/// items (and body, which only toggle changes), save with the rev bumped and
/// `updated_at` now, and answer the edited item plus a `note.changed`.
async fn edit_action(
    repo: &dyn crate::ports::NoteRepo,
    note_id: &str,
    now_iso: &str,
    edit: impl FnOnce(
        &mut [crate::actions::ParsedAction],
        &mut String,
    ) -> Result<crate::actions::ParsedAction, String>,
) -> (Value, Vec<PendingEvent>) {
    let mut note = match repo.load(note_id).await {
        NeutronResult::OkResult {
            value: Some(note), ..
        } => note,
        NeutronResult::OkResult { value: None, .. } => return (not_found("note", note_id), vec![]),
        err => return (result_value(err), vec![]),
    };
    let mut items = crate::actions::parse_meta_actions(&note.meta);
    let updated = match edit(&mut items, &mut note.body) {
        Ok(it) => it,
        Err(msg) => return (not_found("action", &msg), vec![]),
    };
    note.meta.insert(
        "actions".to_string(),
        crate::actions::serialize_meta_actions(&items),
    );
    note.rev += 1;
    note.updated_at = now_iso.to_string();
    match repo.save(note).await {
        NeutronResult::OkResult { value: saved, .. } => {
            match try_note_changed(&saved.id, saved.rev, NoteChangedPayloadChange::Updated) {
                Ok(event) => (
                    ok_value(crate::actions::to_contract_public(
                        &saved,
                        &updated,
                        &chrono::Local,
                    )),
                    vec![event],
                ),
                Err(e) => (err_value(e), vec![]),
            }
        }
        err => (result_value(err), vec![]),
    }
}

/// Transactional settings commit (`AUDIT-30`):
/// 1. Strips any synthetic `"github"` provider entry (`AUDIT-02`).
/// 2. Persists `candidate` atomically to `state.settings_path` FIRST via
///    `save_settings_atomic`, with the keys this build does not know.
/// 3. ONLY on `Ok(())` commits `state.settings = candidate`, clears
///    `settings_dirty`, and updates the lock-free snapshot (`AUDIT-04`).
///
/// If the disk write fails, host memory, `rev`, and the snapshot remain
/// untouched and consistent with disk.
fn commit_settings(state: &mut HostState, mut candidate: Settings) -> Result<(), NeutronError> {
    crate::settings::sanitize_settings(&mut candidate);
    if let Some(path) = &state.settings_path {
        crate::settings::save_settings_atomic(path, &candidate, &state.settings_unknown_keys)
            .map_err(|e| io_failed("settings.io", e.to_string()))?;
    }
    state.settings = candidate;
    state.settings_dirty = false;
    state.sync_snapshots();
    Ok(())
}

fn apply_settings_patch(settings: &mut Settings, patch: SettingsPatch) {
    if let Some(timezone) = patch.timezone {
        settings.timezone = Some(timezone);
    }
    // Task 16: the first-run onboarding flow stamps completion.
    if let Some(stamp) = patch.onboarding_completed_at {
        settings.onboarding_completed_at = Some(stamp);
    }
    // H18: "Not now" on the carry-over screen stamps it too.
    if let Some(stamp) = patch.carryover_completed_at {
        settings.carryover_completed_at = Some(stamp);
    }
    // Appearance merges field by field. A settings doc from before these
    // keys has none, so an unset field falls back to the design default and
    // the stored object is complete after the first patch.
    if let Some(patched) = patch.appearance {
        let current = settings.appearance.take().unwrap_or_default();
        let base = crate::settings::default_appearance();
        settings.appearance = Some(Appearance {
            text_step: patched.text_step.or(current.text_step).or(base.text_step),
            density: patched.density.or(current.density).or(base.density),
            theme: patched.theme.or(current.theme).or(base.theme),
            skin: patched.skin.or(current.skin).or(base.skin),
        });
    }
    if let Some(motion) = patch.motion {
        settings.motion = Some(motion);
    }
    if let Some(on) = patch.sounds {
        settings.sounds = Some(on);
    }
    if let Some(id) = patch.default_provider_id {
        if let Ok(parsed) = String::from(id).parse() {
            settings.default_provider_id = Some(parsed);
        }
    }
    if let Some(companion) = patch.companion {
        settings.companion = Some(companion);
    }
    if let Some(prestige) = patch.prestige {
        settings.prestige = Some(prestige);
    }
    // The look is replaced whole: the UI always sends every slot it wants kept.
    if let Some(look) = patch.mur_look {
        settings.mur_look = Some(look);
    }
    // Wave 2: color names merge name by name, like appearance.
    if let Some(patched) = patch.color_names {
        let current = settings.color_names.take().unwrap_or_default();
        settings.color_names = Some(ColorNames {
            orange: patched.orange.or(current.orange),
            yellow: patched.yellow.or(current.yellow),
            green: patched.green.or(current.green),
            teal: patched.teal.or(current.teal),
            blue: patched.blue.or(current.blue),
            violet: patched.violet.or(current.violet),
            pink: patched.pink.or(current.pink),
            gray: patched.gray.or(current.gray),
        });
    }
    // Wave 3A: a starter is a companion and its skin together, so the skin
    // always follows the companion (Tally: Instrument; Mur: Gallery).
    let skin = match settings.companion {
        Some(Companion::Tally) => AppearanceSkin::Instrument,
        _ => AppearanceSkin::Gallery,
    };
    let mut appearance = settings
        .appearance
        .take()
        .unwrap_or_else(crate::settings::default_appearance);
    appearance.skin = Some(skin);
    settings.appearance = Some(appearance);
    settings.rev += 1;
}

/// Everyone starts as Mur. Tally joins at Edition II (`prestige >= 1`); anyone
/// already on Tally keeps it, and Mur is always allowed.
fn repick_locked(settings: &Settings, patch: &SettingsPatch) -> bool {
    patch.companion == Some(Companion::Tally)
        && settings.companion != Some(Companion::Tally)
        && settings.prestige.unwrap_or(0) < 1
}

/// What the generated types cannot say: typify keeps `textStep >= 1`
/// (`NonZeroU64`) but drops the `<= 5`, `hotkeys` must go through
/// `hotkey.rebind` so OS registrations never desync (`AUDIT-30`), and stable
/// has no AI provider to make the default.
fn validate_settings_patch(patch: &SettingsPatch) -> Result<(), NeutronError> {
    if !patch.hotkeys.is_empty() {
        return Err(io_failed(
            "settings.update",
            "cannot modify hotkeys via settings.update; use hotkey.rebind instead",
        ));
    }
    let step = patch.appearance.as_ref().and_then(|a| a.text_step);
    if step.is_some_and(|n| n.get() > 5) {
        return Err(io_failed(
            "settings.update",
            "appearance.textStep must be between 1 and 5",
        ));
    }
    if patch.prestige.is_some_and(|p| !(0..=10).contains(&p)) {
        return Err(io_failed(
            "settings.update",
            "prestige must be between 0 and 10",
        ));
    }
    if patch.mur_look.as_ref().is_some_and(|look| look.len() > 32) {
        return Err(io_failed(
            "settings.update",
            "Mur's look has at most 32 slots",
        ));
    }
    if patch.default_provider_id.is_some() {
        return Err(io_failed(
            "settings.update",
            "stable has no AI providers; defaultProviderId cannot be set",
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Dispatcher plumbing: mpsc channel + single-writer task + event sink
// ---------------------------------------------------------------------------

struct DispatchMsg {
    cmd: HostCommand,
    reply: oneshot::Sender<Value>,
}

// `EventSink` lives in `ports` (task 13) so tauri-free modules can emit;
// re-exported here for the existing import sites.
/// Most suggestions `relations.suggest` returns.
const RELATION_SUGGESTIONS: usize = 8;

/// `relations.suggest` (Wave 4A), shared by the writer and the off-writer path.
async fn relations_suggest_from(store: &dyn RelationStore, req: &RelationsSuggestRequest) -> Value {
    let rows = match store
        .suggest_relations(
            &req.kind.to_string(),
            req.prefix.as_str(),
            RELATION_SUGGESTIONS,
        )
        .await
    {
        NeutronResult::OkResult { value, .. } => value,
        NeutronResult::ErrResult { error, .. } => return err_value(error),
    };
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let key = match RelationSuggestionKey::try_from(r.key.as_str()) {
            Ok(k) => k,
            Err(e) => {
                return err_value(io_failed(
                    "relations.suggest",
                    format!("bad key '{}': {e}", r.key),
                ));
            }
        };
        let note_id = match r.note_id.as_deref().map(try_contract_ulid).transpose() {
            Ok(id) => id,
            Err(e) => return err_value(e),
        };
        items.push(RelationSuggestion {
            key,
            label: r.label,
            count: r.count,
            note_id,
        });
    }
    ok_value(RelationsSuggestValue { items })
}

/// `relations.query` (Wave 4A), shared by the writer and the off-writer path.
async fn relations_query_from(store: &dyn RelationStore, req: &RelationsQueryRequest) -> Value {
    // Keys are stored lowercase; a note target's key is its ULID as given.
    let key = match req.target_kind {
        RelationKind::Note => req.target_key.to_string(),
        _ => req.target_key.to_lowercase(),
    };
    let (notes, blocks) = match store
        .query_relations(&req.target_kind.to_string(), &key)
        .await
    {
        NeutronResult::OkResult { value, .. } => value,
        NeutronResult::ErrResult { error, .. } => return err_value(error),
    };
    let mut out_notes = Vec::with_capacity(notes.len());
    for n in notes {
        let note_id = match try_contract_ulid(&n.note_id) {
            Ok(id) => id,
            Err(e) => return err_value(e),
        };
        let updated_at = match try_contract_time(&n.updated_at) {
            Ok(t) => t,
            Err(e) => return err_value(e),
        };
        out_notes.push(RelatedNote {
            note_id,
            note_title: n.title,
            updated_at,
        });
    }
    let mut out_blocks = Vec::with_capacity(blocks.len());
    for b in blocks {
        let note_id = match try_contract_ulid(&b.note_id) {
            Ok(id) => id,
            Err(e) => return err_value(e),
        };
        out_blocks.push(RelatedBlock {
            note_id,
            note_title: b.title,
            block_index: b.block_index,
            block_snippet: b.snippet,
        });
    }
    ok_value(RelationsQueryValue {
        notes: out_notes,
        blocks: out_blocks,
    })
}

/// `capture.stats` (Wave 3A), shared by the writer and the off-writer path.
async fn capture_stats_from(repo: &dyn crate::ports::NoteRepo) -> Value {
    let read = |r: NeutronResult<i64>| match r {
        NeutronResult::OkResult { value, .. } => Ok(value),
        NeutronResult::ErrResult { error, .. } => Err(error),
    };
    let counts = (|| async {
        Ok::<_, NeutronError>(CaptureStatsValue {
            lifetime_captures: read(repo.lifetime_captures().await)?,
            notes: read(repo.counter("notes").await)?,
            actions_done: read(repo.counter("actions_done").await)?,
        })
    })()
    .await;
    match counts {
        Ok(stats) => ok_value(stats),
        Err(error) => err_value(error),
    }
}

pub use crate::ports::EventSink;

/// Handle to the single-writer dispatcher task plus shared lock-free/Arc
/// handles for off-writer read-only, network, and bulk commands (`AUDIT-04`).
/// `Clone`able; every `#[tauri::command]` handler holds one via Tauri state.
#[derive(Clone)]
pub struct DispatcherHandle {
    tx: mpsc::Sender<DispatchMsg>,
    repo: Arc<dyn crate::ports::NoteRepo>,
    attachments: Arc<dyn AttachmentStore>,
    relations: Arc<dyn RelationStore>,
    updater: Arc<dyn crate::ports::Updater>,
    permissions: Arc<dyn PermissionService>,
    leases: Arc<BusyLeases>,
    settings_snapshot: Arc<arc_swap::ArcSwap<Settings>>,
}

impl DispatcherHandle {
    /// Direct handle to the shared busy-lease counters (`AUDIT-04`, `AUDIT-14`)
    /// so `capture.rs` toggles the capture lease synchronously without `block_on`.
    pub fn leases(&self) -> &Arc<BusyLeases> {
        &self.leases
    }

    /// Lock-free snapshot of the latest committed [`Settings`] (`AUDIT-04`,
    /// `AUDIT-29`).
    pub fn settings_snapshot(&self) -> Arc<Settings> {
        self.settings_snapshot.load_full()
    }

    async fn send_writer_command(&self, cmd: HostCommand) -> Value {
        let (reply_tx, reply_rx) = oneshot::channel();
        if self
            .tx
            .send(DispatchMsg {
                cmd,
                reply: reply_tx,
            })
            .await
            .is_err()
        {
            return err_value(io_failed("ipc.dispatch", "dispatcher shut down"));
        }
        match reply_rx.await {
            Ok(v) => v,
            Err(_) => err_value(io_failed("ipc.dispatch", "dispatcher dropped the reply")),
        }
    }

    /// Dispatch a command.
    ///
    /// Slow, network, read-only, and bulk commands run concurrently off the
    /// single-writer `mpsc` loop (`AUDIT-04`) so 60 s update checks, 256 MiB
    /// downloads, exports, and carry-over imports NEVER
    /// head-of-line block `capture.save` or `flush_settings`.
    pub async fn dispatch(&self, cmd: HostCommand) -> Value {
        match cmd {
            // -- Off-writer updater & lease commands -------------------------
            HostCommand::UpdateStatus => match self.updater.status().await {
                NeutronResult::OkResult { value, .. } => ok_value(value),
                NeutronResult::ErrResult { error, .. } => err_value(error),
            },
            HostCommand::UpdateCheck => match self.updater.check().await {
                NeutronResult::OkResult { value, .. } => ok_value(value),
                NeutronResult::ErrResult { error, .. } => err_value(error),
            },
            HostCommand::UpdateDownload => match self.updater.download_and_stage().await {
                NeutronResult::OkResult { value, .. } => ok_value(value),
                NeutronResult::ErrResult { error, .. } => err_value(error),
            },
            HostCommand::UpdateHold(req) => {
                match self.updater.acquire_lease(LeaseKind::from(req.kind)).await {
                    NeutronResult::OkResult { .. } => match self.updater.status().await {
                        NeutronResult::OkResult { value, .. } => ok_value(value),
                        NeutronResult::ErrResult { error, .. } => err_value(error),
                    },
                    NeutronResult::ErrResult { error, .. } => err_value(error),
                }
            }
            HostCommand::UpdateUnhold(req) => {
                match self.updater.release_lease(LeaseKind::from(req.kind)).await {
                    NeutronResult::OkResult { .. } => match self.updater.status().await {
                        NeutronResult::OkResult { value, .. } => ok_value(value),
                        NeutronResult::ErrResult { error, .. } => err_value(error),
                    },
                    NeutronResult::ErrResult { error, .. } => err_value(error),
                }
            }
            HostCommand::UpdateDefer => match self.updater.defer().await {
                NeutronResult::OkResult { value, .. } => ok_value(value),
                NeutronResult::ErrResult { error, .. } => err_value(error),
            },
            HostCommand::UpdateRollback => match self.updater.rollback().await {
                NeutronResult::OkResult { value, .. } => ok_value(value),
                NeutronResult::ErrResult { error, .. } => err_value(error),
            },
            HostCommand::UpdateApply => {
                let flushed = self.send_writer_command(HostCommand::FlushSettings).await;
                if flushed.get("ok").and_then(Value::as_bool) != Some(true) {
                    return flushed;
                }
                update_apply_after_flush(self.updater.as_ref()).await
            }
            // -- Off-writer read-only queries --------------------------------
            HostCommand::ActionsList => {
                let now = InMemoryClock::now();
                actions_list_from(self.repo.as_ref(), &now).await
            }
            // Wave 4A: per-keystroke `#` / `@` suggestions never queue behind
            // a save.
            HostCommand::RelationsSuggest(req) => {
                relations_suggest_from(self.relations.as_ref(), &req).await
            }
            HostCommand::RelationsQuery(req) => {
                relations_query_from(self.relations.as_ref(), &req).await
            }
            HostCommand::CaptureStats => capture_stats_from(self.repo.as_ref()).await,
            HostCommand::SystemAccessibilityStatus => {
                match self.permissions.accessibility_status().await {
                    NeutronResult::OkResult { value, .. } => {
                        ok_value(SystemAccessibilityStatusValue { status: value })
                    }
                    NeutronResult::ErrResult { error, .. } => err_value(error),
                }
            }
            // -- Off-writer bulk export --------------------------------------
            HostCommand::ExportRun(req) => {
                crate::export::export_run(self.repo.as_ref(), self.attachments.as_ref(), &req).await
            }
            // -- Serialized single-writer state mutations --------------------
            other => self.send_writer_command(other).await,
        }
    }

    /// Flush pending settings edits to disk. Called on window hide, app
    /// quit, and before update-restart (task 8.4); harmless when clean.
    pub async fn flush_settings(&self) {
        let _ = self.send_writer_command(HostCommand::FlushSettings).await;
    }
}

/// Spawn the single-writer task. It owns a fresh [`HostState`]; `sink`
/// receives every `*.changed` event wrapped in the wire [`EventEnvelope`].
pub fn spawn_dispatcher<S: EventSink>(sink: S) -> DispatcherHandle {
    spawn_dispatcher_with_state(HostState::default(), sink)
}

/// Spawn the single-writer task owning the given state. Production passes
/// [`HostState::durable`]; tests use the default in-memory state.
pub fn spawn_dispatcher_with_state<S: EventSink>(state: HostState, sink: S) -> DispatcherHandle {
    let event_sink: Arc<dyn EventSink> = Arc::new(sink);
    // Ensure snapshots reflect any mutations callers made to `state` before
    // spawning (e.g. test harnesses populating `settings`).
    state.sync_snapshots();

    let handle_fields = (
        state.repo.clone(),
        state.attachments.clone(),
        state.relations.clone(),
        state.updater.clone(),
        state.permissions.clone(),
        state.leases.clone(),
        state.settings_snapshot.clone(),
    );
    let (tx, mut rx) = mpsc::channel::<DispatchMsg>(64);
    tokio::spawn(async move {
        let mut state = state;
        while let Some(msg) = rx.recv().await {
            let now = InMemoryClock::now();
            // AUDIT-05: catch unexpected panics per-command so a single bug or
            // corrupted row returns `io_failed` instead of permanently killing
            // the single-writer task.
            let outcome = std::panic::AssertUnwindSafe(apply(&mut state, msg.cmd, &now))
                .catch_unwind()
                .await;

            match outcome {
                Ok((reply, events)) => {
                    state.sync_snapshots();
                    for (name, payload) in events {
                        let envelope = EventEnvelope {
                            v: IPC_VERSION,
                            name: name.clone(),
                            at: now.clone(),
                            payload,
                        };
                        let wire =
                            serde_json::to_value(envelope).expect("event envelope serializes");
                        event_sink.emit(&name, wire).await;
                    }
                    let _ = msg.reply.send(reply);
                }
                Err(panic_payload) => {
                    let detail = if let Some(s) = panic_payload.downcast_ref::<&str>() {
                        (*s).to_string()
                    } else if let Some(s) = panic_payload.downcast_ref::<String>() {
                        s.clone()
                    } else {
                        "unexpected panic".to_string()
                    };
                    let safe = crate::logging::redact(&detail);
                    tracing::error!(
                        event = "dispatcher.command.panicked",
                        detail = %safe,
                        "single-writer command panicked; keeping dispatcher alive"
                    );
                    let _ = msg.reply.send(err_value(io_failed(
                        "dispatcher.panic",
                        format!("command panicked: {safe}"),
                    )));
                }
            }
        }
    });
    let (repo, attachments, relations, updater, permissions, leases, settings_snapshot) =
        handle_fields;
    DispatcherHandle {
        tx,
        repo,
        attachments,
        relations,
        updater,
        permissions,
        leases,
        settings_snapshot,
    }
}

// ---------------------------------------------------------------------------
// Envelope parsing (AD-4): version check before dispatch
// ---------------------------------------------------------------------------

/// Parse and validate the wire envelope, then the command payload.
/// Failures become typed `io_failed` results — never panics, never crashes.
/// Public so binary-side commands (e.g. `capture.summon` in `main.rs`,
/// which performs window management the lib cannot) share the envelope.
pub fn parse_envelope<T: serde::de::DeserializeOwned>(
    cmd_name: &'static str,
    args: Value,
) -> Result<T, Value> {
    let env: EnvelopedArgs = serde_json::from_value(args).map_err(|e| {
        err_value(io_failed(
            "ipc.envelope",
            format!("malformed envelope: {e}"),
        ))
    })?;
    if env.v != IPC_VERSION {
        return Err(err_value(io_failed(
            "ipc.envelope",
            format!("unsupported IPC version {}", env.v),
        )));
    }
    serde_json::from_value(env.payload)
        .map_err(|e| err_value(io_failed(cmd_name, format!("bad payload: {e}"))))
}

// ---------------------------------------------------------------------------
// #[tauri::command] handlers — thin shims over the dispatcher.
// main.rs registers them with `tauri::generate_handler!`.
//
// Handlers take `tauri::AppHandle` (not `State<'_, DispatcherHandle>`):
// tauri-macros require commands whose inputs contain references to
// return `Result`, but the wire contract fixes the response shape to the
// `{ ok, value | error }` envelope — a Tauri-level `Err` would surface as
// a rejected promise instead of the envelope, so handlers stay infallible
// and fetch the dispatcher from app state internally.
// ---------------------------------------------------------------------------

/// Fetch the single-writer dispatcher from managed app state.
fn dispatcher_of(app: &tauri::AppHandle) -> tauri::State<'_, DispatcherHandle> {
    app.state::<DispatcherHandle>()
}

#[tauri::command]
pub async fn note_create(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteCreateRequest>("note.create", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteCreate(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn capture_save(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<CaptureSaveRequest>("capture.save", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::CaptureSave(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn capture_dismiss(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<CaptureDismissRequest>("capture.dismiss", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::CaptureDismiss(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_get(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteGetRequest>("note.get", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteGet(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_list(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteListRequest>("note.list", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteList(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_search(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteSearchRequest>("note.search", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteSearch(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_count(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteCountRequest>("note.count", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteCount(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_update(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteUpdateRequest>("note.update", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteUpdate(req))
                .await
        }
        Err(e) => e,
    }
}

/// `note.set_color` — set or clear a note's color (Wave 2).
#[tauri::command]
pub async fn note_set_color(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NoteSetColorRequest>("note.set_color", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteSetColor(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_delete(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<IdRef>("note.delete", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteDelete(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_restore(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<IdRef>("note.restore", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteRestore(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_list_deleted(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("note.list_deleted", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NoteListDeleted)
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn note_purge(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<NotePurgeRequest>("note.purge", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::NotePurge(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn attachment_put(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<AttachmentPutRequest>("attachment.put", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::AttachmentPut(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn attachment_list(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<AttachmentListRequest>("attachment.list", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::AttachmentList(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn attachment_delete(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<AttachmentDeleteRequest>("attachment.delete", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::AttachmentDelete(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn settings_get(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("settings.get", args) {
        Ok(_) => dispatcher_of(&app).dispatch(HostCommand::SettingsGet).await,
        Err(e) => e,
    }
}

/// Envelope -> typed command for `settings.update`. Split from the Tauri
/// shim so tests exercise exactly the parse the wire goes through.
fn settings_update_command(args: Value) -> Result<HostCommand, Value> {
    parse_envelope::<SettingsUpdateRequest>("settings.update", args)
        .map(|req| HostCommand::SettingsUpdate(Box::new(req)))
}

#[tauri::command]
pub async fn settings_update(app: tauri::AppHandle, args: Value) -> Value {
    match settings_update_command(args) {
        Ok(cmd) => dispatcher_of(&app).dispatch(cmd).await,
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn hotkey_rebind(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<HotkeyRebindRequest>("hotkey.rebind", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::HotkeyRebind(req))
                .await
        }
        Err(e) => e,
    }
}

/// Task 16 (CAP-13): `autostart.set` / `autostart.status`.
#[tauri::command]
pub async fn autostart_set(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<AutostartSetRequest>("autostart.set", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::AutostartSet {
                    enabled: req.enabled,
                })
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn autostart_status(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("autostart.status", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::AutostartStatus)
                .await
        }
        Err(e) => e,
    }
}

/// Task 16 (S17): `system.open_settings`.
#[tauri::command]
pub async fn system_open_settings(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<SystemOpenSettingsRequest>("system.open_settings", args) {
        Ok(req) => {
            let pane = match req.pane {
                crate::contracts_gen::SystemOpenSettingsRequestPane::Keyboard => {
                    crate::ports::SettingsPane::Keyboard
                }
                crate::contracts_gen::SystemOpenSettingsRequestPane::Accessibility => {
                    crate::ports::SettingsPane::Accessibility
                }
            };
            dispatcher_of(&app)
                .dispatch(HostCommand::SystemOpenSettings { pane })
                .await
        }
        Err(e) => e,
    }
}

/// N4 / H20 (S17): `system.accessibility_status`. Main window only.
#[tauri::command]
pub async fn system_accessibility_status(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("system.accessibility_status", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::SystemAccessibilityStatus)
                .await
        }
        Err(e) => e,
    }
}

/// N4 / H20 (S17): `system.restart`. Flushes durable state and relaunches the app.
/// Main window only.
#[tauri::command]
pub async fn system_restart(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("system.restart", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::SystemRestart)
                .await
        }
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Task 17 (CAP-18): signed-feed updater + in-app uninstall commands.
// Main window only (see permissions/ipc.toml).
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn update_check(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.check", args) {
        Ok(_) => dispatcher_of(&app).dispatch(HostCommand::UpdateCheck).await,
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_download(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.download", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::UpdateDownload)
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_status(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.status", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::UpdateStatus)
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_hold(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<UpdateHoldRequest>("update.hold", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::UpdateHold(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_unhold(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<UpdateHoldRequest>("update.unhold", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::UpdateUnhold(req))
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_apply(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.apply", args) {
        Ok(_) => dispatcher_of(&app).dispatch(HostCommand::UpdateApply).await,
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_defer(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.defer", args) {
        Ok(_) => dispatcher_of(&app).dispatch(HostCommand::UpdateDefer).await,
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn update_rollback(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("update.rollback", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::UpdateRollback)
                .await
        }
        Err(e) => e,
    }
}

#[tauri::command]
pub async fn system_uninstall(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("system.uninstall", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::SystemUninstall)
                .await
        }
        Err(e) => e,
    }
}

/// `capture.stats` — the lifetime capture counter (Wave 3A). Main window only.
#[tauri::command]
pub async fn capture_stats(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("capture.stats", args) {
        Ok(_) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::CaptureStats)
                .await
        }
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Wave 4A (Rich Input Phase 3): relations commands. Main window only (see
// permissions/ipc.toml). Read-only, served off the writer.
// ---------------------------------------------------------------------------

/// `relations.suggest` — tags, people or notes for a typed `#` / `@` prefix.
#[tauri::command]
pub async fn relations_suggest(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<RelationsSuggestRequest>("relations.suggest", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::RelationsSuggest(req))
                .await
        }
        Err(e) => e,
    }
}

/// `relations.query` — the notes and bullets that tag, mention or link a target.
#[tauri::command]
pub async fn relations_query(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<RelationsQueryRequest>("relations.query", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::RelationsQuery(req))
                .await
        }
        Err(e) => e,
    }
}

// ---------------------------------------------------------------------------
// Task 19 (CAP-11/FR-23): actions commands. Main window only (see
// permissions/ipc.toml).
// ---------------------------------------------------------------------------

/// `actions.list` — all action items grouped by due date.
#[tauri::command]
pub async fn actions_list(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("actions.list", args) {
        Ok(_) => dispatcher_of(&app).dispatch(HostCommand::ActionsList).await,
        Err(e) => e,
    }
}

/// `actions.toggle` — flip an action item's done state.
#[tauri::command]
pub async fn actions_toggle(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsToggleRequest>("actions.toggle", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsToggle(req))
                .await
        }
        Err(e) => e,
    }
}

/// `actions.reorder` — move an action item one step up/down.
#[tauri::command]
pub async fn actions_reorder(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsReorderRequest>("actions.reorder", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsReorder(req))
                .await
        }
        Err(e) => e,
    }
}

/// `actions.set_due` — set or clear an action item's due date.
#[tauri::command]
pub async fn actions_set_due(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsSetDueRequest>("actions.set_due", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsSetDue(req))
                .await
        }
        Err(e) => e,
    }
}

/// `actions.create` — wave 2 E: turn a line into a manual action.
#[tauri::command]
pub async fn actions_create(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsCreateRequest>("actions.create", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsCreate(req))
                .await
        }
        Err(e) => e,
    }
}

/// `actions.reset` — forget a note's open actions and removals and find them
/// again, or put a snapshot back (Undo).
#[tauri::command]
pub async fn actions_reset(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsResetRequest>("actions.reset", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsReset(req))
                .await
        }
        Err(e) => e,
    }
}

/// `actions.remove` — hide an action, or bring it back (Undo).
#[tauri::command]
pub async fn actions_remove(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ActionsRemoveRequest>("actions.remove", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ActionsRemove(req))
                .await
        }
        Err(e) => e,
    }
}

/// `export.run` — export all notes + app data in the open format.
#[tauri::command]
pub async fn export_run(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<ExportRunRequest>("export.run", args) {
        Ok(req) => {
            dispatcher_of(&app)
                .dispatch(HostCommand::ExportRun(req))
                .await
        }
        Err(e) => e,
    }
}

/// `app.platform` is read-only and needs no serialization: it validates
/// the envelope like every other command, then answers directly from
/// [`platform`] without touching the dispatcher (AD-13).
#[tauri::command]
pub async fn app_platform(app: tauri::AppHandle, args: Value) -> Value {
    match parse_envelope::<serde_json::Map<String, Value>>("app.platform", args) {
        Ok(_) => {
            let version = app.package_info().version.to_string();
            ok_value(platform::platform_info(&version))
        }
        Err(e) => e,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contracts_gen::{CaptureSaveRequestMaterial, CaptureSaveRequestSource};
    use crate::contracts_gen::{HotkeyBinding, HotkeyBindingAction, NoteColor, UpdateStatus};

    fn state() -> HostState {
        HostState::default()
    }

    fn run_value(value: &Value) -> &Value {
        value.get("value").expect("an ok result")
    }

    const NOW: &str = "2026-09-29T23:00:00.000Z";

    async fn create_note(state: &mut HostState, body: &str) -> String {
        let (value, events) = apply(
            state,
            HostCommand::NoteCreate(NoteCreateRequest {
                title: None,
                body: body.to_string(),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        value
            .get("value")
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
            .expect("created note has id")
            .to_string()
    }

    fn ulid_of(id: &str) -> Ulid {
        Ulid::try_from(id).expect("test id is a valid ULID")
    }

    fn search_query(q: &str) -> NoteSearchRequest {
        NoteSearchRequest {
            limit: None,
            query: q.parse().expect("query parses"),
        }
    }

    /// A beta build keeps Actions, Enrich and colors in a note's `meta`. An
    /// edit and save in stable (`note.update`, what the editor's autosave
    /// sends) must leave that meta byte for byte as the beta wrote it, in the
    /// real SQLite store.
    #[tokio::test]
    async fn an_edit_in_stable_keeps_beta_meta_byte_for_byte() {
        let dir = std::env::temp_dir().join(format!("neutron-beta-meta-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("neutron.db");
        let repo = Arc::new(crate::store::SqliteNoteRepo::open(&db).unwrap());
        let mut state = state();
        state.repo = repo.clone();
        state.attachments = repo.clone();
        state.relations = repo.clone();

        let id = ulid::Ulid::new().to_string();
        let meta: serde_json::Map<String, Value> = serde_json::from_str(
            r#"{"actions":[{"id":"a1","text":"Call the plumber","done":false,"due":"2026-10-03","order":0,"source":"enrich","createdAt":"2026-10-01"},{"id":"a2","text":"Pay rent","done":true,"doneAt":"2026-10-02T08:00:00.000Z","order":1,"source":"manual"}],"enrichedBy":"01K6N9T5QZ0000000000000099","summary":"Home chores for the week.","color":"teal","capture":{"source":"hotkey","enrich":true},"futureKey":{"nested":[1,2.5,"x",null]}}"#,
        )
        .unwrap();
        let record = NoteRecord {
            id: id.clone(),
            rev: 3,
            title: "Chores".to_string(),
            body: "- plumber\n- rent".to_string(),
            tags: vec!["home".to_string()],
            meta,
            created_at: NOW.to_string(),
            updated_at: NOW.to_string(),
            legacy_id: None,
            content_hash: String::new(),
        };
        assert!(matches!(
            crate::ports::NoteRepo::save(repo.as_ref(), record).await,
            NeutronResult::OkResult { .. }
        ));
        let raw_meta = || -> String {
            rusqlite::Connection::open(&db)
                .unwrap()
                .query_row("SELECT meta FROM notes WHERE id = ?1", [&id], |r| r.get(0))
                .unwrap()
        };
        let before = raw_meta();

        let (value, _) = apply(
            &mut state,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(&id),
                rev: 3,
                title: Some("Chores this week".to_string()),
                body: Some("- plumber\n- rent\n- groceries".to_string()),
                tags: vec![],
            }),
            "2026-10-04T10:00:00.000Z",
        )
        .await;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(value["value"]["rev"], 4);
        assert_eq!(
            raw_meta(),
            before,
            "meta survives a stable edit byte for byte"
        );
        drop(state);
        drop(repo);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn envelope_with_wrong_version_is_rejected_typed() {
        let args = serde_json::json!({ "v": 999, "payload": {} });
        let err = parse_envelope::<NoteListRequest>("note.list", args).expect_err("rejects");
        assert_eq!(err.get("ok").and_then(Value::as_bool), Some(false));
        let class = err
            .get("error")
            .and_then(|e| e.get("class"))
            .and_then(Value::as_str);
        assert_eq!(class, Some("io_failed"));
    }

    fn capture_req(
        body: &str,
        tags: &[&str],
        material: Option<CaptureSaveRequestMaterial>,
        enrich: Option<bool>,
    ) -> CaptureSaveRequest {
        CaptureSaveRequest {
            attachments: vec![],
            body: body.to_string(),
            source: Some(CaptureSaveRequestSource::Hotkey),
            tags: tags
                .iter()
                .map(|t| t.parse().expect("tag parses"))
                .collect(),
            material,
            enrich,
        }
    }

    #[tokio::test]
    async fn capture_save_persists_note_with_variant_meta() {
        let mut state = state();
        let (value, events) = apply(
            &mut state,
            HostCommand::CaptureSave(capture_req(
                "from the clipboard",
                &["inbox"],
                Some(CaptureSaveRequestMaterial::Clipboard),
                Some(true),
            )),
            NOW,
        )
        .await;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        let note = value
            .get("value")
            .and_then(|v| v.get("note"))
            .expect("ok value");
        assert_eq!(
            note.get("body").and_then(Value::as_str),
            Some("from the clipboard")
        );
        let number = |v: &Value| {
            v.get("value")
                .and_then(|v| v.get("captureNumber"))
                .and_then(Value::as_u64)
        };
        assert_eq!(number(&value), Some(1), "first lifetime capture");
        assert_eq!(
            note.get("tags").and_then(|t| t.as_array()).map(|a| a.len()),
            Some(1)
        );
        let capture = note
            .get("meta")
            .and_then(|m| m.get("capture"))
            .expect("meta.capture markers");
        assert_eq!(
            capture.get("source").and_then(Value::as_str),
            Some("hotkey")
        );
        assert_eq!(
            capture.get("material").and_then(Value::as_str),
            Some("clipboard")
        );
        assert_eq!(capture.get("enrich").and_then(Value::as_bool), Some(true));
        // Durable: the saved note round-trips through the repo.
        let id = note.get("id").and_then(Value::as_str).expect("note id");
        let (got, _) = apply(
            &mut state,
            HostCommand::NoteGet(NoteGetRequest {
                id: id.parse().expect("id parses"),
            }),
            NOW,
        )
        .await;
        assert_eq!(
            got.get("value")
                .and_then(|v| v.get("body"))
                .and_then(Value::as_str),
            Some("from the clipboard")
        );
        // H16: note.create is not a capture; the next capture is N° 2.
        create_note(&mut state, "typed in the main window").await;
        let (next, _) = apply(
            &mut state,
            HostCommand::CaptureSave(capture_req("again", &[], None, None)),
            NOW,
        )
        .await;
        assert_eq!(number(&next), Some(2));
    }

    #[tokio::test]
    async fn capture_save_plain_has_no_capture_meta() {
        let mut state = state();
        let (value, _) = apply(
            &mut state,
            HostCommand::CaptureSave(CaptureSaveRequest {
                attachments: vec![],
                body: "plain".to_string(),
                source: None,
                tags: vec![],
                material: None,
                enrich: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        // `meta` is skipped on the wire when empty (contract); either way
        // there must be no `capture` variant markers.
        let capture = value
            .get("value")
            .and_then(|v| v.get("note"))
            .and_then(|v| v.get("meta"))
            .and_then(|m| m.get("capture"));
        assert!(capture.is_none(), "no variant markers");
    }

    #[tokio::test]
    async fn capture_save_is_durable_across_reopen() {
        // Task 10 explicit durability: a CaptureSave applied through the
        // dispatcher against a FILE-backed store must be readable after
        // the state (and its repo) is dropped and reopened — the ack
        // implies the write is on disk. The 100-cycle SIGKILL harness in
        // `tests/kill_harness.rs` proves acknowledged append-only saves
        // (the capture write pattern) survive kills at the repo layer;
        // this proves the dispatcher path lands there.
        let dir =
            std::env::temp_dir().join(format!("neutron-capture-durable-{}", std::process::id()));
        if dir.exists() {
            std::fs::remove_dir_all(&dir).unwrap();
        }
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("neutron.db");
        let settings = dir.join("settings.json");

        let id = {
            let mut state = HostState::durable(&db, &settings).expect("open store");
            let (value, _) = apply(
                &mut state,
                HostCommand::CaptureSave(CaptureSaveRequest {
                    attachments: vec![],
                    body: "durable thought".to_string(),
                    source: Some(CaptureSaveRequestSource::Hotkey),
                    tags: vec![],
                    material: None,
                    enrich: None,
                }),
                NOW,
            )
            .await;
            assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
            value
                .get("value")
                .and_then(|v| v.get("note"))
                .and_then(|v| v.get("id"))
                .and_then(Value::as_str)
                .expect("saved id")
                .to_string()
            // `state` drops here: nothing may linger in memory.
        };

        let reopened = HostState::durable(&db, &settings).expect("reopen store");
        match reopened.repo.load(&id).await {
            NeutronResult::OkResult {
                value: Some(note), ..
            } => assert_eq!(note.body, "durable thought"),
            other => panic!("expected the saved note back, got {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn capture_dismiss_acks_without_side_effects() {
        let mut state = state();
        let (value, events) = apply(
            &mut state,
            HostCommand::CaptureDismiss(CaptureDismissRequest { draft_id: None }),
            NOW,
        )
        .await;
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(
            value
                .get("value")
                .and_then(|v| v.get("dismissed"))
                .and_then(Value::as_bool),
            Some(true)
        );
        assert!(events.is_empty(), "dismiss emits no events");
    }

    #[tokio::test]
    async fn note_crud_round_trip() {
        let mut s = state();
        let id = create_note(&mut s, "hello").await;
        let (got, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(
            got.get("value")
                .and_then(|v| v.get("body"))
                .and_then(Value::as_str),
            Some("hello")
        );
        let (missing, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest {
                id: ulid_of("01J00000000000000000000000"),
            }),
            NOW,
        )
        .await;
        assert_eq!(missing.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[tokio::test]
    async fn note_update_detects_stale_rev() {
        let mut s = state();
        let id = create_note(&mut s, "v1").await;
        let (stale, _) = apply(
            &mut s,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(&id),
                rev: 999,
                title: None,
                body: Some("v2".into()),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(
            stale
                .get("error")
                .and_then(|e| e.get("class"))
                .and_then(Value::as_str),
            Some("stale_proposal")
        );
        let (updated, events) = apply(
            &mut s,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(&id),
                rev: 1,
                title: None,
                body: Some("v2".into()),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(
            updated
                .get("value")
                .and_then(|v| v.get("rev"))
                .and_then(Value::as_u64),
            Some(2)
        );
        assert_eq!(events[0].0, "note.changed");
    }

    /// Wave 2 (F2): a color lives in `meta.color`. Setting or clearing it
    /// moves the rev (views re-read) but never `updated_at` (the note keeps
    /// its date and its place), and the other meta keys survive.
    #[tokio::test]
    async fn note_set_color_keeps_the_date_the_place_and_other_meta() {
        let mut s = state();
        let older = create_note(&mut s, "older").await;
        let id = create_note(&mut s, "standup").await;
        let mut rec = ok(s.repo.load(&id).await).expect("note loads");
        rec.meta
            .insert("summary".to_string(), Value::String("kept".to_string()));
        let rev = ok(s.repo.save(rec).await).rev;
        let later = "2026-10-01T09:00:00.000Z";
        let set = |color| {
            HostCommand::NoteSetColor(NoteSetColorRequest {
                id: ulid_of(&id),
                color,
            })
        };
        let list = || {
            HostCommand::NoteList(NoteListRequest {
                tag: None,
                limit: None,
                cursor: None,
            })
        };
        let ids_of = |value: &Value| -> Vec<String> {
            run_value(value)["notes"]
                .as_array()
                .expect("notes")
                .iter()
                .filter_map(|n| n["id"].as_str().map(str::to_string))
                .collect()
        };
        let (before, _) = apply(&mut s, list(), later).await;
        let order = ids_of(&before);
        assert!(order.contains(&id) && order.contains(&older));

        let (value, events) = apply(&mut s, set(Some(NoteColor::Teal)), later).await;
        let wire = run_value(&value);
        assert_eq!(wire["meta"]["color"], "teal");
        assert_eq!(wire["meta"]["summary"], "kept");
        assert_eq!(wire["rev"].as_i64(), Some(rev + 1));
        assert_eq!(events[0].0, "note.changed");
        let saved = ok(s.repo.load(&id).await).expect("note loads");
        assert_eq!(saved.updated_at, NOW, "a color is not an edit");
        let (after, _) = apply(&mut s, list(), later).await;
        assert_eq!(ids_of(&after), order, "a color never moves the note");

        let (value, _) = apply(&mut s, set(None), later).await;
        let wire = run_value(&value);
        assert!(wire["meta"].get("color").is_none(), "{wire}");
        assert_eq!(wire["meta"]["summary"], "kept");
        let saved = ok(s.repo.load(&id).await).expect("note loads");
        assert_eq!(saved.updated_at, NOW);

        let (missing, _) = apply(
            &mut s,
            HostCommand::NoteSetColor(NoteSetColorRequest {
                id: ulid_of("01J00000000000000000000000"),
                color: None,
            }),
            later,
        )
        .await;
        assert_eq!(missing["error"]["class"], "not_found");
    }

    #[test]
    fn note_set_color_envelope_takes_a_color_or_null() {
        let wire = |color: Value| {
            serde_json::json!({ "v": IPC_VERSION, "payload": {
                "id": "01J00000000000000000000000", "color": color
            } })
        };
        let req = parse_envelope::<NoteSetColorRequest>("note.set_color", wire("pink".into()))
            .unwrap_or_else(|_| panic!("a color parses"));
        assert_eq!(req.color, Some(NoteColor::Pink));
        let req = parse_envelope::<NoteSetColorRequest>("note.set_color", wire(Value::Null))
            .unwrap_or_else(|_| panic!("null parses"));
        assert_eq!(req.color, None);
        assert!(
            parse_envelope::<NoteSetColorRequest>("note.set_color", wire("magenta".into()))
                .is_err()
        );
    }

    #[tokio::test]
    async fn note_delete_emits_and_forgets() {
        let mut s = state();
        let id = create_note(&mut s, "bye").await;
        let (deleted, events) = apply(
            &mut s,
            HostCommand::NoteDelete(IdRef { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(deleted.get("ok").and_then(Value::as_bool), Some(true));
        assert_eq!(events[0].0, "note.changed");
        let (missing, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(missing.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[tokio::test]
    async fn note_list_deleted_and_purge_enforce_trash_window_and_active_guard() {
        let mut s = state();
        let active_id = create_note(&mut s, "keep me active").await;
        let expired_id = create_note(&mut s, "expired over thirty days ago").await;
        let older_id = create_note(&mut s, "older   deleted\n\nwith   whitespace").await;
        let newer_id = create_note(&mut s, "newer deleted body").await;

        // NOW is 2026-09-29T23:00:00.000Z.
        // Soft-delete expired 31 days before NOW, older 10 days before NOW, newer 1 day before NOW.
        let (d0, _) = apply(
            &mut s,
            HostCommand::NoteDelete(IdRef {
                id: ulid_of(&expired_id),
            }),
            "2026-08-29T23:00:00.000Z",
        )
        .await;
        assert_eq!(d0["ok"], true);
        let (d1, _) = apply(
            &mut s,
            HostCommand::NoteDelete(IdRef {
                id: ulid_of(&older_id),
            }),
            "2026-09-19T23:00:00.000Z",
        )
        .await;
        assert_eq!(d1["ok"], true);
        let (d2, _) = apply(
            &mut s,
            HostCommand::NoteDelete(IdRef {
                id: ulid_of(&newer_id),
            }),
            "2026-09-28T23:00:00.000Z",
        )
        .await;
        assert_eq!(d2["ok"], true);

        // note.list_deleted returns newest-deleted first with daysRemaining and clean snippets.
        let (listed, events) = apply(&mut s, HostCommand::NoteListDeleted, NOW).await;
        assert_eq!(listed["ok"], true, "{listed}");
        assert!(events.is_empty());
        let arr = listed["value"]["notes"].as_array().expect("notes array");
        assert_eq!(arr.len(), 3);
        assert_eq!(arr[0]["id"], newer_id);
        assert_eq!(arr[0]["daysRemaining"], 29);
        assert_eq!(arr[0]["snippet"], "newer deleted body");
        assert_eq!(arr[1]["id"], older_id);
        assert_eq!(arr[1]["daysRemaining"], 20);
        assert_eq!(arr[1]["snippet"], "older deleted with whitespace");
        assert_eq!(arr[2]["id"], expired_id);
        assert_eq!(arr[2]["daysRemaining"], 0);

        // Refuses invalid purge requests (neither id nor all: true; or both).
        let (bad_empty, _) = apply(
            &mut s,
            HostCommand::NotePurge(NotePurgeRequest {
                id: None,
                all: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(bad_empty["ok"], false);
        assert_eq!(bad_empty["error"]["class"], "io_failed");

        let (bad_both, _) = apply(
            &mut s,
            HostCommand::NotePurge(NotePurgeRequest {
                id: Some(ulid_of(&older_id)),
                all: Some(true),
            }),
            NOW,
        )
        .await;
        assert_eq!(bad_both["ok"], false);
        assert_eq!(bad_both["error"]["class"], "io_failed");

        // Strictly refuses to purge an active note and leaves it readable.
        let (purge_active, _) = apply(
            &mut s,
            HostCommand::NotePurge(NotePurgeRequest {
                id: Some(ulid_of(&active_id)),
                all: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(purge_active["ok"], false);
        assert_eq!(purge_active["error"]["class"], "not_found");
        let (still_live, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest {
                id: ulid_of(&active_id),
            }),
            NOW,
        )
        .await;
        assert_eq!(still_live["ok"], true);

        // Purging one deleted note removes only that note.
        let (purge_one, _) = apply(
            &mut s,
            HostCommand::NotePurge(NotePurgeRequest {
                id: Some(ulid_of(&older_id)),
                all: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(purge_one["ok"], true);
        assert_eq!(purge_one["value"]["purged"], 1);

        // Emptying trash removes the remaining deleted notes without affecting active notes.
        let (purge_all, _) = apply(
            &mut s,
            HostCommand::NotePurge(NotePurgeRequest {
                id: None,
                all: Some(true),
            }),
            NOW,
        )
        .await;
        assert_eq!(purge_all["ok"], true);
        assert_eq!(purge_all["value"]["purged"], 2);

        let (after, _) = apply(&mut s, HostCommand::NoteListDeleted, NOW).await;
        assert_eq!(after["value"]["notes"].as_array().unwrap().len(), 0);
        let (live_after, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest {
                id: ulid_of(&active_id),
            }),
            NOW,
        )
        .await;
        assert_eq!(live_after["ok"], true);
    }

    #[tokio::test]
    async fn note_restore_brings_a_deleted_note_back_and_says_so() {
        let mut s = state();
        let id = create_note(&mut s, "oops").await;
        let ok = |v: &Value| v.get("ok").and_then(Value::as_bool);
        apply(
            &mut s,
            HostCommand::NoteDelete(IdRef { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        let (count, _) = apply(
            &mut s,
            HostCommand::NoteCount(NoteCountRequest { tag: None }),
            NOW,
        )
        .await;
        assert_eq!(
            count.get("value").and_then(|v| v.get("count")),
            Some(&Value::from(0)),
            "a deleted note is not counted"
        );

        let (restored, events) = apply(
            &mut s,
            HostCommand::NoteRestore(IdRef { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(ok(&restored), Some(true));
        assert_eq!(events[0].0, "note.changed");
        assert_eq!(
            events[0].1.get("change").and_then(Value::as_str),
            Some("updated"),
            "views re-read the note"
        );
        let (back, _) = apply(
            &mut s,
            HostCommand::NoteGet(NoteGetRequest { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(ok(&back), Some(true));

        // Restoring a live note, or one that never existed, is not_found.
        let (again, events) = apply(
            &mut s,
            HostCommand::NoteRestore(IdRef { id: ulid_of(&id) }),
            NOW,
        )
        .await;
        assert_eq!(ok(&again), Some(false));
        assert!(events.is_empty());
    }

    #[tokio::test]
    async fn note_list_paginates_with_cursor() {
        let mut s = state();
        for i in 0..3 {
            create_note(&mut s, &format!("note {i}")).await;
        }
        let (p1, _) = apply(
            &mut s,
            HostCommand::NoteList(NoteListRequest {
                cursor: None,
                limit: Some(2.try_into().unwrap()),
                tag: None,
            }),
            NOW,
        )
        .await;
        let p1v = p1.get("value").expect("ok value");
        assert_eq!(
            p1v.get("notes").and_then(Value::as_array).map(Vec::len),
            Some(2)
        );
        let cursor = p1v
            .get("nextCursor")
            .and_then(Value::as_str)
            .expect("cursor")
            .to_string();
        let (p2, _) = apply(
            &mut s,
            HostCommand::NoteList(NoteListRequest {
                cursor: Some(cursor),
                limit: Some(2.try_into().unwrap()),
                tag: None,
            }),
            NOW,
        )
        .await;
        let p2v = p2.get("value").expect("ok value");
        assert_eq!(
            p2v.get("notes").and_then(Value::as_array).map(Vec::len),
            Some(1)
        );
        assert!(p2v.get("nextCursor").is_none());
    }

    #[tokio::test]
    async fn note_search_finds_by_body() {
        let mut s = state();
        create_note(&mut s, "the quick brown fox").await;
        create_note(&mut s, "unrelated content here").await;
        let (found, _) = apply(
            &mut s,
            HostCommand::NoteSearch(search_query("quick fox")),
            NOW,
        )
        .await;
        let v = found.get("value").expect("ok value");
        assert_eq!(v.get("total").and_then(Value::as_u64), Some(1));
        assert_eq!(
            v.get("results").and_then(Value::as_array).map(Vec::len),
            Some(1)
        );
    }

    #[tokio::test]
    async fn hotkey_rebind_requires_at_least_one_binding() {
        let mut s = state();
        let (err, _) = apply(
            &mut s,
            HostCommand::NoteCreate(NoteCreateRequest {
                title: None,
                body: "x".into(),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(err.get("ok").and_then(Value::as_bool), Some(true));
        let (err, _) = apply(
            &mut s,
            HostCommand::HotkeyRebind(HotkeyRebindRequest { bindings: vec![] }),
            NOW,
        )
        .await;
        assert_eq!(err.get("ok").and_then(Value::as_bool), Some(false));
    }

    fn hk(action: HotkeyBindingAction, id: &str, keys: &str) -> HotkeyBinding {
        HotkeyBinding {
            action,
            id: id.parse().expect("literal parses"),
            keys: keys.parse().expect("literal parses"),
        }
    }

    #[tokio::test]
    async fn hotkey_rebind_rejects_the_same_key_twice() {
        let mut s = state();
        let before = serde_json::to_value(&s.settings.hotkeys).unwrap();
        let (res, _) = apply(
            &mut s,
            HostCommand::HotkeyRebind(HotkeyRebindRequest {
                bindings: vec![
                    hk(HotkeyBindingAction::CaptureQuick, "capture", "F9"),
                    hk(HotkeyBindingAction::AppToggle, "open", "f9"),
                ],
            }),
            NOW,
        )
        .await;
        assert_eq!(res.get("ok").and_then(Value::as_bool), Some(false));
        assert_eq!(serde_json::to_value(&s.settings.hotkeys).unwrap(), before);
        // F9 was never registered: registering it now succeeds.
        assert!(matches!(
            s.hotkeys.register("F9".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
    }

    #[tokio::test]
    async fn hotkey_rebind_turning_open_spark_off_releases_its_key() {
        let mut s = state();
        let both = vec![
            hk(HotkeyBindingAction::CaptureQuick, "capture", "F9"),
            hk(HotkeyBindingAction::AppToggle, "open", "Ctrl+F9"),
        ];
        let (res, _) = apply(
            &mut s,
            HostCommand::HotkeyRebind(HotkeyRebindRequest { bindings: both }),
            NOW,
        )
        .await;
        assert_eq!(res.get("ok").and_then(Value::as_bool), Some(true));
        let (res, _) = apply(
            &mut s,
            HostCommand::HotkeyRebind(HotkeyRebindRequest {
                bindings: vec![hk(HotkeyBindingAction::CaptureQuick, "capture", "F9")],
            }),
            NOW,
        )
        .await;
        assert_eq!(res.get("ok").and_then(Value::as_bool), Some(true));
        assert!(matches!(
            s.hotkeys.register("Ctrl+F9".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            s.hotkeys.register("F9".to_string()).await,
            crate::wire::NeutronResult::ErrResult { .. }
        ));
    }

    /// Companion progression: `capture.stats` reports what the store counted.
    #[tokio::test]
    async fn capture_stats_reports_notes_and_actions_done() {
        let mut s = state();
        create_note(&mut s, "hello").await;
        let note_id = ulid::Ulid::new().to_string();
        let mut meta = serde_json::Map::new();
        meta.insert(
            "actions".to_string(),
            serde_json::json!([{"id": "a1", "text": "Send it", "done": false, "order": 0}]),
        );
        ok(s.repo
            .save(NoteRecord {
                id: note_id.clone(),
                rev: 1,
                title: String::new(),
                body: "with an action".to_string(),
                tags: vec![],
                meta,
                created_at: NOW.to_string(),
                updated_at: NOW.to_string(),
                legacy_id: None,
                content_hash: String::new(),
            })
            .await);
        let (toggled, _) = apply(
            &mut s,
            HostCommand::ActionsToggle(ActionsToggleRequest {
                note_id: note_id.parse().expect("valid ulid"),
                action_id: "a1".parse().expect("valid action id"),
                done: true,
            }),
            NOW,
        )
        .await;
        assert_eq!(toggled["ok"], true, "{toggled}");
        let (stats, _) = apply(&mut s, HostCommand::CaptureStats, NOW).await;
        assert_eq!(stats["value"]["notes"], 2, "{stats}");
        assert_eq!(stats["value"]["actionsDone"], 1, "{stats}");
    }

    /// Companion progression: Mur's look and prestige persist; prestige never goes down.
    #[tokio::test]
    async fn look_and_prestige_persist_and_prestige_never_goes_down() {
        let mut s = state();
        let update = |rev: i64, patch: Value| {
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev,
                patch: serde_json::from_value(patch).expect("a valid patch"),
            }))
        };
        let (saved, _) = {
            let cmd = update(
                s.settings.rev,
                serde_json::json!({ "prestige": 2, "murLook": { "color": "bubblegum" } }),
            );
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(saved["ok"], true, "{saved}");
        assert_eq!(saved["value"]["prestige"], 2);
        assert_eq!(saved["value"]["murLook"]["color"], "bubblegum");

        let (lowered, _) = {
            let cmd = update(s.settings.rev, serde_json::json!({ "prestige": 1 }));
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(lowered["ok"], false, "{lowered}");
        assert_eq!(s.settings.prestige, Some(2));

        let (too_high, _) = {
            let cmd = update(s.settings.rev, serde_json::json!({ "prestige": 11 }));
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(too_high["ok"], false, "{too_high}");
        assert_eq!(s.settings.prestige, Some(2));

        let crowded: serde_json::Map<String, Value> = (0..33)
            .map(|i| (format!("slot{i}"), Value::from("x")))
            .collect();
        let (too_many, _) = {
            let cmd = update(s.settings.rev, serde_json::json!({ "murLook": crowded }));
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(too_many["ok"], false, "{too_many}");

        let (same, _) = {
            let cmd = update(
                s.settings.rev,
                serde_json::json!({ "prestige": 2, "murLook": { "head": "appleStem" } }),
            );
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(same["ok"], true, "{same}");
        assert_eq!(
            same["value"]["murLook"],
            serde_json::json!({ "head": "appleStem" }),
            "the look is replaced whole"
        );
    }

    /// Everyone starts as Mur; Tally joins at Edition II (`prestige >= 1`).
    /// Anyone already on Tally keeps it, and Mur is always allowed.
    #[tokio::test]
    async fn tally_joins_at_edition_ii() {
        let mut s = state();
        let pick = |rev: i64, companion: Companion| {
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev,
                patch: SettingsPatch {
                    companion: Some(companion),
                    ..Default::default()
                },
            }))
        };

        // Edition I: Tally is not on offer, first run or not.
        let (locked, _) = {
            let cmd = pick(s.settings.rev, Companion::Tally);
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(locked["ok"], false, "{locked}");
        assert!(
            locked.to_string().contains("Tally joins at Edition II"),
            "{locked}"
        );
        assert_ne!(s.settings.companion, Some(Companion::Tally));

        // Edition II: Tally can be picked, and the skin follows.
        let (up, _) = {
            let cmd = HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev: s.settings.rev,
                patch: SettingsPatch {
                    prestige: Some(1),
                    ..Default::default()
                },
            }));
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(up["ok"], true, "{up}");
        let (picked, _) = {
            let cmd = pick(s.settings.rev, Companion::Tally);
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(picked["ok"], true, "{picked}");
        assert_eq!(picked["value"]["companion"], "tally");
        assert_eq!(picked["value"]["appearance"]["skin"], "instrument");

        // Back to Mur is always allowed.
        let (back, _) = {
            let cmd = pick(s.settings.rev, Companion::Mur);
            apply(&mut s, cmd, NOW)
        }
        .await;
        assert_eq!(back["ok"], true, "{back}");
        assert_eq!(back["value"]["appearance"]["skin"], "gallery");

        // Someone who already picked Tally keeps it at Edition I, and may leave it.
        let mut old = state();
        old.settings.companion = Some(Companion::Tally);
        let (same, _) = {
            let cmd = pick(old.settings.rev, Companion::Tally);
            apply(&mut old, cmd, NOW)
        }
        .await;
        assert_eq!(same["ok"], true, "{same}");
        let (left, _) = {
            let cmd = pick(old.settings.rev, Companion::Mur);
            apply(&mut old, cmd, NOW)
        }
        .await;
        assert_eq!(left["ok"], true, "{left}");
        assert_eq!(old.settings.companion, Some(Companion::Mur));
    }

    #[tokio::test]
    async fn settings_patch_bumps_rev_and_emits() {
        let mut s = state();
        let (value, events) = apply(
            &mut s,
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev: 0,
                patch: SettingsPatch {
                    hotkeys: vec![],
                    timezone: Some("America/Chicago".into()),
                    onboarding_completed_at: None,
                    ..Default::default()
                },
            })),
            NOW,
        )
        .await;
        assert_eq!(
            value
                .get("value")
                .and_then(|v| v.get("rev"))
                .and_then(Value::as_u64),
            Some(1)
        );
        assert_eq!(events[0].0, "settings.changed");
    }

    #[tokio::test]
    async fn settings_update_envelope_carries_rev_and_patch() {
        let mut s = state();
        let wire = |rev: i64, patch: Value| serde_json::json!({ "v": IPC_VERSION, "payload": { "rev": rev, "patch": patch } });
        let cmd = settings_update_command(wire(
            0,
            serde_json::json!({ "timezone": "America/Chicago" }),
        ))
        .expect("{rev, patch} envelope parses");
        let (value, events) = apply(&mut s, cmd, NOW).await;
        assert_eq!(
            value.get("ok").and_then(Value::as_bool),
            Some(true),
            "{value}"
        );
        assert_eq!(s.settings.rev, 1);
        assert_eq!(s.settings.timezone.as_deref(), Some("America/Chicago"));
        assert_eq!(events[0].0, "settings.changed");

        // A stale rev is refused like note.update, and nothing is applied.
        let cmd =
            settings_update_command(wire(0, serde_json::json!({ "timezone": "Europe/Paris" })))
                .expect("envelope parses");
        let (stale, events) = apply(&mut s, cmd, NOW).await;
        let error = stale.get("error").expect("stale rev is an error");
        assert_eq!(
            error.get("class").and_then(Value::as_str),
            Some("stale_proposal")
        );
        assert_eq!(error.get("expectedRev").and_then(Value::as_i64), Some(0));
        assert_eq!(error.get("actualRev").and_then(Value::as_i64), Some(1));
        assert!(events.is_empty());
        assert_eq!(s.settings.rev, 1, "a refused update does not bump rev");
        assert_eq!(s.settings.timezone.as_deref(), Some("America/Chicago"));

        // The old bare-patch shape is no longer accepted.
        let bare = serde_json::json!({ "v": IPC_VERSION, "payload": { "timezone": "x" } });
        assert!(settings_update_command(bare).is_err());
    }

    /// Drive a `settings.update` the way the wire does, at the current rev.
    async fn patch_via_wire(s: &mut HostState, patch: Value) -> Value {
        let args = serde_json::json!({
            "v": IPC_VERSION,
            "payload": { "rev": s.settings.rev, "patch": patch },
        });
        match settings_update_command(args) {
            Ok(cmd) => apply(s, cmd, NOW).await.0,
            Err(refused) => refused,
        }
    }

    fn settings_of(value: &Value) -> &Value {
        assert_eq!(
            value.get("ok").and_then(Value::as_bool),
            Some(true),
            "{value}"
        );
        value.get("value").expect("ok value")
    }

    #[tokio::test]
    async fn appearance_patch_merges_field_by_field() {
        let mut s = state();
        let first = patch_via_wire(
            &mut s,
            serde_json::json!({ "appearance": { "theme": "dark" } }),
        )
        .await;
        assert_eq!(
            settings_of(&first).get("appearance"),
            Some(&serde_json::json!({
                "textStep": 3, "density": "comfortable", "theme": "dark", "skin": "gallery"
            })),
            "one field changes, the rest keep their defaults"
        );
        let second = patch_via_wire(
            &mut s,
            serde_json::json!({ "appearance": { "textStep": 5, "density": "compact" }, "motion": "reduced" }),
        )
        .await;
        let doc = settings_of(&second);
        assert_eq!(
            doc.get("appearance"),
            Some(&serde_json::json!({
                "textStep": 5, "density": "compact", "theme": "dark", "skin": "gallery"
            })),
            "theme survives a patch that does not name it"
        );
        assert_eq!(doc.get("motion"), Some(&serde_json::json!("reduced")));
        assert_eq!(s.settings.rev, 2);
    }

    /// Wave 2 (F7): Settings -> Colors renames one color at a time; the
    /// other names survive, and an empty name is kept (the UI shows the
    /// color's own name for it).
    #[tokio::test]
    async fn sounds_patch_sets_it_and_absent_keeps_it() {
        let mut s = state();
        let off = patch_via_wire(&mut s, serde_json::json!({ "sounds": false })).await;
        assert_eq!(settings_of(&off).get("sounds"), Some(&Value::Bool(false)));
        let other = patch_via_wire(&mut s, serde_json::json!({ "motion": "reduced" })).await;
        assert_eq!(settings_of(&other).get("sounds"), Some(&Value::Bool(false)));
        let on = patch_via_wire(&mut s, serde_json::json!({ "sounds": true })).await;
        assert_eq!(settings_of(&on).get("sounds"), Some(&Value::Bool(true)));
    }

    #[tokio::test]
    async fn color_names_patch_merges_name_by_name() {
        let mut s = state();
        let first = patch_via_wire(
            &mut s,
            serde_json::json!({ "colorNames": { "orange": "Q1 launch", "blue": "1:1s" } }),
        )
        .await;
        assert_eq!(
            settings_of(&first).get("colorNames"),
            Some(&serde_json::json!({ "orange": "Q1 launch", "blue": "1:1s" }))
        );
        let second = patch_via_wire(
            &mut s,
            serde_json::json!({ "colorNames": { "orange": "" } }),
        )
        .await;
        assert_eq!(
            settings_of(&second).get("colorNames"),
            Some(&serde_json::json!({ "orange": "", "blue": "1:1s" }))
        );
        let refused = patch_via_wire(
            &mut s,
            serde_json::json!({ "colorNames": { "magenta": "x" } }),
        )
        .await;
        assert_eq!(refused.get("ok").and_then(Value::as_bool), Some(false));
    }

    #[tokio::test]
    async fn appearance_patch_on_an_older_install_starts_from_defaults() {
        // A settings doc written before these keys existed loads with none.
        let mut s = state();
        s.settings.appearance = None;
        s.settings.motion = None;
        let value = patch_via_wire(
            &mut s,
            serde_json::json!({ "appearance": { "theme": "system" } }),
        )
        .await;
        assert_eq!(
            settings_of(&value).get("appearance"),
            Some(&serde_json::json!({
                "textStep": 3, "density": "comfortable", "theme": "system", "skin": "gallery"
            }))
        );
    }

    #[tokio::test]
    async fn out_of_contract_appearance_values_are_refused() {
        let mut s = state();
        let before = serde_json::to_value(&s.settings).unwrap();
        for patch in [
            serde_json::json!({ "appearance": { "textStep": 6 } }),
            serde_json::json!({ "appearance": { "textStep": 0 } }),
            serde_json::json!({ "appearance": { "theme": "sepia" } }),
            serde_json::json!({ "appearance": { "density": "spacious" } }),
            // Wave 3A: Instrument is in contract now; Studio / Puni stay parked.
            serde_json::json!({ "appearance": { "skin": "studio" } }),
            serde_json::json!({ "companion": "puni" }),
            serde_json::json!({ "motion": "full" }),
            serde_json::json!({ "defaultProviderId": "" }),
        ] {
            let value = patch_via_wire(&mut s, patch.clone()).await;
            assert_eq!(
                value.get("ok").and_then(Value::as_bool),
                Some(false),
                "{patch} must be refused, got {value}"
            );
        }
        assert_eq!(
            serde_json::to_value(&s.settings).unwrap(),
            before,
            "nothing applied"
        );
    }

    #[tokio::test]
    async fn default_provider_cannot_be_set_in_stable() {
        let mut s = state();
        let refused = patch_via_wire(
            &mut s,
            serde_json::json!({ "defaultProviderId": "deepseek" }),
        )
        .await;
        assert_eq!(
            refused
                .get("error")
                .and_then(|e| e.get("class"))
                .and_then(Value::as_str),
            Some("io_failed"),
            "{refused}"
        );
        assert!(s.settings.default_provider_id.is_none());
    }

    #[tokio::test]
    async fn flush_settings_persists_atomically() {
        let dir =
            std::env::temp_dir().join(format!("neutron-dispatch-flush-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let mut s = state();
        s.settings_path = Some(path.clone());
        apply(
            &mut s,
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev: 0,
                patch: SettingsPatch {
                    hotkeys: vec![],
                    timezone: Some("America/Chicago".into()),
                    onboarding_completed_at: None,
                    ..Default::default()
                },
            })),
            NOW,
        )
        .await;
        // The settings arm flushes before resolving: the file exists now.
        let loaded = crate::settings::load_settings(&path).unwrap();
        assert_eq!(loaded.rev, 1);
        assert!(!s.settings_dirty, "flush clears the dirty flag");
        // A second flush with nothing pending is a no-op reporting false.
        let (value, _) = apply(&mut s, HostCommand::FlushSettings, NOW).await;
        assert_eq!(
            value
                .get("value")
                .and_then(|v| v.get("flushed"))
                .and_then(Value::as_bool),
            Some(false)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn settings_update_still_takes_betas_carryover_stamp() {
        let mut s = state();
        assert!(s.settings.carryover_completed_at.is_none());
        let (value, events) = apply(
            &mut s,
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev: 0,
                patch: SettingsPatch {
                    carryover_completed_at: Some(NOW.to_string()),
                    ..Default::default()
                },
            })),
            NOW,
        )
        .await;
        assert_eq!(run_value(&value)["carryoverCompletedAt"], NOW);
        assert_eq!(events[0].0, "settings.changed");
        assert_eq!(s.settings.carryover_completed_at.as_deref(), Some(NOW));
    }

    /// A fresh dir whose `settings.json` holds `settings`; returns its path.
    fn write_settings_file(name: &str, settings: Value) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("neutron-dispatch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let doc = serde_json::json!({ "doc_version": 1, "settings": settings });
        std::fs::write(&path, serde_json::to_vec_pretty(&doc).unwrap()).unwrap();
        path
    }

    fn durable_at(settings_path: &std::path::Path) -> HostState {
        let db = settings_path.with_file_name("neutron.db");
        HostState::durable(&db, settings_path).expect("open state")
    }

    #[tokio::test]
    async fn actions_toggle_derives_done_at_and_updated_at_from_single_now_iso() {
        let mut s = state();
        let note_id = ulid::Ulid::new().to_string();
        let mut meta = serde_json::Map::new();
        meta.insert(
            "actions".to_string(),
            serde_json::json!([
                {"id": "a1", "text": "Finish audit", "due": "2026-09-30", "done": false, "order": 0}
            ]),
        );
        ok(s.repo
            .save(NoteRecord {
                id: note_id.clone(),
                rev: 1,
                title: "Checklist".to_string(),
                body: "body".to_string(),
                tags: vec![],
                meta,
                created_at: NOW.to_string(),
                updated_at: NOW.to_string(),
                legacy_id: None,
                content_hash: String::new(),
            })
            .await);

        let midnight_edge = "2026-09-30T23:59:59Z";
        let (value, _) = apply(
            &mut s,
            HostCommand::ActionsToggle(ActionsToggleRequest {
                note_id: note_id.parse().expect("valid ulid"),
                action_id: "a1".parse().expect("valid action id"),
                done: true,
            }),
            midnight_edge,
        )
        .await;
        let item = run_value(&value);
        assert_eq!(item["done"], true);
        assert_eq!(item["doneAt"], "2026-09-30T23:59:59Z");

        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.updated_at, midnight_edge);
        let parsed = crate::actions::parse_meta_actions(&saved.meta);
        assert_eq!(parsed[0].done_at.as_deref(), Some("2026-09-30T23:59:59Z"));
    }

    /// `actions.set_due` persists like `actions.toggle`: the note's rev moves,
    /// `updated_at` is now, a `note.changed` goes out, and `null` clears.
    #[tokio::test]
    async fn actions_set_due_sets_and_clears_with_the_toggle_rev_handling() {
        let mut s = state();
        let note_id = ulid::Ulid::new().to_string();
        let mut meta = serde_json::Map::new();
        meta.insert(
            "actions".to_string(),
            serde_json::json!([{"id": "a1", "text": "Book it", "done": false, "order": 0}]),
        );
        ok(s.repo
            .save(NoteRecord {
                id: note_id.clone(),
                rev: 1,
                title: "Checklist".to_string(),
                body: "body".to_string(),
                tags: vec![],
                meta,
                created_at: NOW.to_string(),
                updated_at: NOW.to_string(),
                legacy_id: None,
                content_hash: String::new(),
            })
            .await);
        let set_due = |due: Value| {
            HostCommand::ActionsSetDue(
                serde_json::from_value(
                    serde_json::json!({"noteId": note_id, "actionId": "a1", "due": due}),
                )
                .expect("valid request"),
            )
        };

        let later = "2026-10-01T09:00:00Z";
        let (value, events) = apply(&mut s, set_due("2026-10-05".into()), later).await;
        assert_eq!(run_value(&value)["due"], "2026-10-05");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 2);
        assert_eq!(saved.updated_at, later);
        assert_eq!(saved.meta["actions"][0]["due"], "2026-10-05");

        let (value, _) = apply(&mut s, set_due(Value::Null), later).await;
        assert!(run_value(&value).get("due").is_none());
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 3);
        assert!(saved.meta["actions"][0].get("due").is_none());
    }

    #[tokio::test]
    async fn actions_set_due_rejects_a_day_the_calendar_lacks() {
        let mut s = state();
        let note_id = note_with_actions(
            &mut s,
            serde_json::json!([{"id": "a1", "text": "Book it", "done": false, "order": 0}]),
        )
        .await;
        let req = serde_json::from_value(
            serde_json::json!({"noteId": note_id, "actionId": "a1", "due": "2026-02-30"}),
        )
        .expect("date-shaped");
        let (value, events) = apply(&mut s, HostCommand::ActionsSetDue(req), NOW).await;
        assert_eq!(value["ok"], false, "{value}");
        assert_eq!(value["error"]["class"], "io_failed");
        assert!(events.is_empty());
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 1);
        assert!(saved.meta["actions"][0].get("due").is_none());
    }

    async fn note_with_actions(s: &mut HostState, actions: Value) -> String {
        let note_id = ulid::Ulid::new().to_string();
        let mut meta = serde_json::Map::new();
        meta.insert("actions".to_string(), actions);
        ok(s.repo
            .save(NoteRecord {
                id: note_id.clone(),
                rev: 1,
                title: "Standup".to_string(),
                body: "Call Bob\n- Book the room".to_string(),
                tags: vec![],
                meta,
                created_at: NOW.to_string(),
                updated_at: NOW.to_string(),
                legacy_id: None,
                content_hash: String::new(),
            })
            .await);
        note_id
    }

    fn create_req(note_id: &str, text: &str, due: Option<&str>) -> HostCommand {
        HostCommand::ActionsCreate(ActionsCreateRequest {
            note_id: note_id.parse().expect("valid ulid"),
            text: text.parse().expect("non-empty text"),
            lines: Vec::new(),
            due: due.map(|d| d.parse().expect("date-shaped")),
        })
    }

    async fn saved_note(s: &mut HostState, id: &str) -> NoteRecord {
        ok(s.repo.load(id).await).expect("note loads")
    }

    #[tokio::test]
    async fn note_create_finds_actions() {
        let mut s = state();
        let id = create_note(&mut s, "- Video for FDE").await;
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.meta["actions"][0]["source"], "auto");
        assert_eq!(saved.meta["actions"][0]["text"], "Video for FDE");
    }

    async fn toggle_first_action(s: &mut HostState, id: &str, done: bool) {
        let saved = saved_note(s, id).await;
        let action_id = saved.meta["actions"][0]["id"].as_str().expect("an id");
        let (value, _) = apply(
            s,
            HostCommand::ActionsToggle(ActionsToggleRequest {
                note_id: ulid_of(id),
                action_id: action_id.parse().expect("valid action id"),
                done,
            }),
            NOW,
        )
        .await;
        assert_eq!(value["ok"], true, "{value}");
    }

    #[tokio::test]
    async fn toggling_a_checkbox_action_ticks_its_line() {
        let mut s = state();
        let id = create_note(&mut s, "- [ ] Send invoice\r\n- [ ] Book a room\r\n").await;
        toggle_first_action(&mut s, &id, true).await;
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.body, "- [x] Send invoice\r\n- [ ] Book a room\r\n");
        assert_eq!(saved.rev, 2);
        toggle_first_action(&mut s, &id, false).await;
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.body, "- [ ] Send invoice\r\n- [ ] Book a room\r\n");
    }

    async fn update_body(s: &mut HostState, id: &str, rev: i64, body: &str) {
        let (value, _) = apply(
            s,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(id),
                rev,
                title: None,
                body: Some(body.into()),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(value["ok"], true, "{value}");
    }

    #[tokio::test]
    async fn a_save_reopens_a_done_action_only_when_its_box_was_unticked() {
        let mut s = state();
        let id = create_note(&mut s, "- [ ] Send invoice").await;
        toggle_first_action(&mut s, &id, true).await;
        // The editor was dirty and saves the box it had, unticked.
        update_body(&mut s, &id, 2, "- [ ] Send invoice").await;
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.meta["actions"][0]["done"], false);
        // An action finished before boxes followed it: its box stayed open.
        let old = note_with_actions(
            &mut s,
            serde_json::json!([{"id": "a1", "text": "Call Bob", "done": true,
                "doneAt": NOW, "order": 0, "source": "manual"}]),
        )
        .await;
        let mut record = saved_note(&mut s, &old).await;
        record.body = "- [ ] Call Bob".to_string();
        ok(s.repo.save(record).await);
        update_body(&mut s, &old, 1, "- [ ] Call Bob\n- Book the room").await;
        let saved = saved_note(&mut s, &old).await;
        assert_eq!(saved.meta["actions"][0]["done"], true);
    }

    #[tokio::test]
    async fn toggling_a_plain_line_action_leaves_the_body() {
        let mut s = state();
        let id = create_note(&mut s, "- Video for FDE").await;
        toggle_first_action(&mut s, &id, true).await;
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.body, "- Video for FDE");
    }

    #[tokio::test]
    async fn capture_save_finds_actions() {
        let mut s = state();
        let (value, _) = apply(
            &mut s,
            HostCommand::CaptureSave(capture_req("- Video for FDE", &[], None, None)),
            NOW,
        )
        .await;
        let id = value["value"]["note"]["id"].as_str().expect("note id");
        let saved = saved_note(&mut s, id).await;
        assert_eq!(saved.meta["actions"][0]["source"], "auto");
    }

    #[tokio::test]
    async fn note_update_with_a_body_reconciles() {
        let mut s = state();
        let id = create_note(&mut s, "- Video for FDE").await;
        let (value, _) = apply(
            &mut s,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(&id),
                rev: 1,
                title: None,
                body: Some("- Video for FDE\n- Book a room".into()),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(value["ok"], true, "{value}");
        let saved = saved_note(&mut s, &id).await;
        let items = saved.meta["actions"].as_array().expect("an array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[1]["text"], "Book a room");
        assert_eq!(items[1]["source"], "auto");
    }

    #[tokio::test]
    async fn note_update_without_a_body_leaves_actions() {
        let mut s = state();
        // The body ("Call Bob\n- Book the room") does not hold this action's line.
        let id = note_with_actions(
            &mut s,
            serde_json::json!([
                {"id": "a1", "text": "Video for FDE", "done": false, "order": 0, "source": "auto"}
            ]),
        )
        .await;
        let (value, _) = apply(
            &mut s,
            HostCommand::NoteUpdate(NoteUpdateRequest {
                id: ulid_of(&id),
                rev: 1,
                title: Some("Renamed".into()),
                body: None,
                tags: vec![],
            }),
            NOW,
        )
        .await;
        assert_eq!(value["ok"], true, "{value}");
        let saved = saved_note(&mut s, &id).await;
        assert_eq!(saved.title, "Renamed");
        assert_eq!(saved.meta["actions"].as_array().map(Vec::len), Some(1));
        assert_eq!(saved.meta["actions"][0]["id"], "a1");
    }

    #[tokio::test]
    async fn actions_remove_hides_and_undo_restores() {
        let mut s = state();
        let note_id = note_with_actions(
            &mut s,
            serde_json::json!([{"id": "a1", "text": "Call Bob", "done": false, "order": 0}]),
        )
        .await;
        let remove = |removed: bool| {
            HostCommand::ActionsRemove(ActionsRemoveRequest {
                note_id: note_id.parse().expect("valid ulid"),
                action_id: "a1".parse().expect("valid action id"),
                removed,
            })
        };
        async fn listed(s: &mut HostState) -> bool {
            let (value, _) = apply(s, HostCommand::ActionsList, NOW).await;
            run_value(&value)["groups"].to_string().contains("Call Bob")
        }
        assert!(listed(&mut s).await);

        let (value, events) = apply(&mut s, remove(true), NOW).await;
        assert_eq!(run_value(&value)["text"], "Call Bob");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        assert!(!listed(&mut s).await);
        let saved = saved_note(&mut s, &note_id).await;
        assert_eq!(saved.rev, 2);
        assert_eq!(saved.meta["actions"][0]["removed"], true);

        let (value, events) = apply(&mut s, remove(false), NOW).await;
        assert_eq!(run_value(&value)["text"], "Call Bob");
        assert_eq!(events[0].0, "note.changed");
        assert!(listed(&mut s).await);
    }

    #[tokio::test]
    async fn actions_reset_then_restore_round_trips() {
        let mut s = state();
        let original = serde_json::json!([
            {"id": "m1", "text": "Ping Yash", "done": false, "order": 0, "source": "manual"},
            {"id": "r1", "text": "Book the room", "done": false, "order": 1,
             "source": "auto", "removed": true},
            {"id": "d1", "text": "Send invoice", "done": true, "doneAt": NOW,
             "order": 2, "source": "manual"}
        ]);
        let note_id = note_with_actions(&mut s, original.clone()).await;
        let reset = |restore: Option<String>| {
            HostCommand::ActionsReset(ActionsResetRequest {
                note_id: note_id.parse().expect("valid ulid"),
                restore,
                clear: None,
            })
        };

        let (value, events) = apply(&mut s, reset(None), NOW).await;
        let snapshot = run_value(&value)["snapshot"]
            .as_str()
            .expect("a snapshot")
            .to_string();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        let saved = saved_note(&mut s, &note_id).await;
        assert_eq!(saved.rev, 2);
        let texts: Vec<_> = saved.meta["actions"]
            .as_array()
            .expect("an array")
            .iter()
            .map(|a| a["text"].as_str().expect("text").to_string())
            .collect();
        assert_eq!(texts, ["Send invoice", "Call Bob", "Book the room"]);
        assert_ne!(saved.meta["actions"], original);

        let (value, events) = apply(&mut s, reset(Some(snapshot)), NOW).await;
        assert_eq!(value["ok"], true, "{value}");
        assert_eq!(events[0].0, "note.changed");
        let saved = saved_note(&mut s, &note_id).await;
        assert_eq!(saved.rev, 3);
        assert_eq!(saved.meta["actions"], original);

        let (value, events) = apply(&mut s, reset(Some("{}".into())), NOW).await;
        assert_eq!(value["ok"], false, "{value}");
        assert!(events.is_empty());
        assert_eq!(saved_note(&mut s, &note_id).await.rev, 3);
    }

    #[tokio::test]
    async fn actions_reset_clear_writes_and_undoes() {
        let mut s = state();
        let original = serde_json::json!([
            {"id": "m1", "text": "Ping Yash", "done": false, "order": 0, "source": "manual"},
            {"id": "d1", "text": "Send invoice", "done": true, "doneAt": NOW,
             "order": 1, "source": "manual"}
        ]);
        let note_id = note_with_actions(&mut s, original.clone()).await;
        let req = |clear: Option<bool>, restore: Option<String>| {
            HostCommand::ActionsReset(ActionsResetRequest {
                note_id: note_id.parse().expect("valid ulid"),
                restore,
                clear,
            })
        };

        let (value, events) = apply(&mut s, req(Some(true), None), NOW).await;
        let snapshot = run_value(&value)["snapshot"]
            .as_str()
            .expect("a snapshot")
            .to_string();
        assert_eq!(events[0].0, "note.changed");
        let saved = saved_note(&mut s, &note_id).await;
        assert_eq!(saved.rev, 2);
        assert_eq!(saved.meta["actions"][0]["removed"], true);
        assert!(saved.meta["actions"][1].get("removed").is_none());

        let (_, events) = apply(&mut s, req(None, Some(snapshot)), NOW).await;
        assert_eq!(events[0].0, "note.changed");
        let saved = saved_note(&mut s, &note_id).await;
        assert_eq!(saved.rev, 3);
        assert_eq!(saved.meta["actions"], original);
    }

    #[tokio::test]
    async fn actions_create_appends_a_manual_action_like_toggle_persists() {
        let mut s = state();
        let old = serde_json::json!(
            {"id": "a0", "text": "Old", "done": false, "order": 2, "source": "enrich", "later": 1}
        );
        let note_id = note_with_actions(&mut s, serde_json::json!([old.clone()])).await;
        let now = "2026-12-08T15:00:00Z";

        let (value, events) = apply(
            &mut s,
            create_req(&note_id, "Call Bob", Some("2026-12-09")),
            now,
        )
        .await;

        let item = run_value(&value);
        assert_eq!(item["text"], "Call Bob");
        assert_eq!(item["done"], false);
        assert_eq!(item["order"], 3);
        assert_eq!(item["due"], "2026-12-09");
        assert_eq!(item["noteId"], note_id.as_str());
        assert_eq!(item["noteTitle"], "Standup");
        let today = crate::actions::local_date(now, &chrono::Local).to_string();
        assert_eq!(item["createdAt"], today.as_str());

        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 2);
        assert_eq!(saved.updated_at, now);
        assert_eq!(saved.body, "Call Bob\n- Book the room");
        let arr = saved.meta["actions"].as_array().expect("an array");
        assert_eq!(arr.len(), 2);
        assert_eq!(arr[0], old);
        assert_eq!(arr[1]["id"], item["id"]);
        assert_eq!(arr[1]["createdAt"], today.as_str());
        assert_eq!(arr[1]["source"], "manual");

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].0, "note.changed");
        assert_eq!(events[0].1["rev"], 2);
    }

    #[tokio::test]
    async fn actions_create_returns_the_open_action_with_that_text_instead_of_a_duplicate() {
        let mut s = state();
        let note_id = note_with_actions(
            &mut s,
            serde_json::json!([{"id": "d0", "text": "Call Bob", "done": true, "order": 0}]),
        )
        .await;

        let (first, events) = apply(&mut s, create_req(&note_id, "Call Bob", None), NOW).await;
        let first = run_value(&first).clone();
        assert_ne!(first["id"], "d0", "a done action is no match");
        assert_eq!(events.len(), 1);

        let (again, events) = apply(
            &mut s,
            create_req(&note_id, " Call Bob ", Some("2026-12-09")),
            NOW,
        )
        .await;
        assert_eq!(run_value(&again)["id"], first["id"]);
        assert!(run_value(&again).get("due").is_none(), "returned as it is");
        assert!(events.is_empty(), "no write, no note.changed");
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 2);
        assert_eq!(saved.meta["actions"].as_array().map(Vec::len), Some(2));
    }

    #[tokio::test]
    async fn actions_create_with_lines_returns_lines() {
        let mut s = state();
        let note_id = note_with_actions(
            &mut s,
            serde_json::json!([{"id": "a1", "text": "intro", "done": false, "order": 0}]),
        )
        .await;
        let HostCommand::ActionsCreate(mut req) = create_req(&note_id, "Create deck", None) else {
            unreachable!()
        };
        req.lines = ["Create deck:", "intro", "approach"]
            .map(|l| l.parse().expect("non-empty line"))
            .to_vec();

        let (value, events) = apply(&mut s, HostCommand::ActionsCreate(req), NOW).await;

        let item = run_value(&value);
        assert_eq!(item["lines"].as_array().map(Vec::len), Some(3), "{item}");
        assert_eq!(events.len(), 1);
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        let arr = saved.meta["actions"].as_array().expect("an array");
        assert_eq!(arr.len(), 1, "intro folded in");
        assert_eq!(arr[0]["id"], item["id"]);
    }

    #[tokio::test]
    async fn actions_create_rejects_empty_text_bad_dates_and_unknown_notes() {
        let mut s = state();
        let note_id = note_with_actions(&mut s, serde_json::json!([])).await;

        for cmd in [
            create_req(&note_id, "   ", None),
            create_req(&note_id, "Call Bob", Some("2026-02-30")),
        ] {
            let (value, events) = apply(&mut s, cmd, NOW).await;
            assert_eq!(value["ok"], false, "{value}");
            assert_eq!(value["error"]["class"], "io_failed");
            assert!(events.is_empty());
        }
        let saved = ok(s.repo.load(&note_id).await).expect("note loads");
        assert_eq!(saved.rev, 1);
        assert_eq!(saved.meta["actions"], serde_json::json!([]));

        let missing = ulid::Ulid::new().to_string();
        let (value, _) = apply(&mut s, create_req(&missing, "Call Bob", None), NOW).await;
        assert_eq!(value["error"]["class"], "not_found");
    }

    /// A newer build's key rides through every save untouched: the one
    /// `settings.update` makes, and the dirty flush on hide/quit.
    #[tokio::test]
    async fn a_key_this_build_does_not_know_survives_settings_update_byte_for_byte() {
        let mut settings = crate::settings::beta_settings_fixture();
        settings["futureThing"] = serde_json::json!({ "a": 1 });
        let path = write_settings_file("unknown-key", settings);
        // `futureThing` as serde_json's pretty printer writes it inside
        // `settings`: the bytes the test wrote, and the bytes a save must keep.
        let written = "\"futureThing\": {\n      \"a\": 1\n    }";
        assert!(std::fs::read_to_string(&path).unwrap().contains(written));
        let mut s = durable_at(&path);

        let value = patch_via_wire(&mut s, serde_json::json!({ "motion": "system" })).await;
        assert_eq!(settings_of(&value)["motion"], "system");
        let saved = std::fs::read_to_string(&path).unwrap();
        assert!(saved.contains("\"motion\": \"system\""), "{saved}");
        assert!(saved.contains(written), "futureThing lost on save: {saved}");

        s.touch_settings();
        assert!(s.flush_settings().unwrap());
        let flushed = std::fs::read_to_string(&path).unwrap();
        assert!(
            flushed.contains(written),
            "futureThing lost on flush: {flushed}"
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    /// The beta document through the real `settings.update` path: a stable
    /// edit must not cost beta its providers, Connect repo, Tally or skin.
    #[tokio::test]
    async fn a_beta_settings_file_keeps_its_beta_fields_through_settings_update() {
        let beta = crate::settings::beta_settings_fixture();
        let path = write_settings_file("beta-update", beta.clone());
        let mut s = durable_at(&path);

        let value = patch_via_wire(&mut s, serde_json::json!({ "motion": "system" })).await;
        assert_eq!(settings_of(&value)["motion"], "system");
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let saved = &saved["settings"];
        assert_eq!(saved["motion"], "system");
        assert_eq!(saved["providers"], beta["providers"]);
        assert_eq!(saved["defaultProviderId"], "deepseek");
        assert_eq!(saved["githubRepo"], "octocat/notes");
        assert_eq!(saved["companion"], "tally");
        assert_eq!(saved["appearance"]["skin"], "instrument");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // ---- AUDIT-04: Off-writer concurrency (no head-of-line blocking) -------

    #[tokio::test]
    async fn slow_update_check_does_not_block_capture_save() {
        use tokio::sync::Notify;

        struct BlockingUpdater {
            entered: Arc<Notify>,
            release: Arc<Notify>,
        }

        #[async_trait::async_trait]
        impl crate::ports::Updater for BlockingUpdater {
            async fn check(&self) -> NeutronResult<UpdateStatus> {
                self.entered.notify_one();
                self.release.notified().await;
                crate::fakes::InMemoryUpdater::default().status().await
            }
            async fn download_and_stage(&self) -> NeutronResult<UpdateStatus> {
                crate::fakes::InMemoryUpdater::default().status().await
            }
            async fn status(&self) -> NeutronResult<UpdateStatus> {
                crate::fakes::InMemoryUpdater::default().status().await
            }
            async fn acquire_lease(&self, _kind: LeaseKind) -> NeutronResult<()> {
                ok_result(())
            }
            async fn release_lease(&self, _kind: LeaseKind) -> NeutronResult<()> {
                ok_result(())
            }
            async fn apply_staged(&self) -> NeutronResult<()> {
                ok_result(())
            }
            async fn defer(&self) -> NeutronResult<UpdateStatus> {
                crate::fakes::InMemoryUpdater::default().status().await
            }
            async fn rollback(&self) -> NeutronResult<UpdateStatus> {
                crate::fakes::InMemoryUpdater::default().status().await
            }
            async fn uninstall(&self) -> NeutronResult<()> {
                ok_result(())
            }
            async fn check_rollback_on_launch(&self) -> NeutronResult<bool> {
                ok_result(false)
            }
            fn note_healthy(&self) -> NeutronResult<()> {
                ok_result(())
            }
            fn note_clean_exit(&self) -> NeutronResult<()> {
                ok_result(())
            }
        }

        let update_entered = Arc::new(Notify::new());
        let update_release = Arc::new(Notify::new());

        let mut s = state();
        s.updater = Arc::new(BlockingUpdater {
            entered: update_entered.clone(),
            release: update_release.clone(),
        });

        let handle = spawn_dispatcher_with_state(s, crate::ports::NullSink);

        // Synchronous lease toggle works without queueing or block_on.
        handle.leases().set_capture_held(true);
        assert_eq!(handle.leases().busy_count(), 1);
        handle.leases().set_capture_held(false);
        assert_eq!(handle.leases().busy_count(), 0);

        let h1 = handle.clone();
        let update_task = tokio::spawn(async move { h1.dispatch(HostCommand::UpdateCheck).await });

        // Wait until the slow network command is actively in flight.
        update_entered.notified().await;

        // `capture.save` MUST complete immediately without waiting for it!
        let save_req: CaptureSaveRequest =
            serde_json::from_value(serde_json::json!({ "body": "instant capture" })).unwrap();
        let saved = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            handle.dispatch(HostCommand::CaptureSave(save_req)),
        )
        .await
        .expect("capture.save must NOT be blocked by an in-flight update.check");
        assert_eq!(saved["ok"], true, "{saved}");

        // Now release the slow command and verify it finishes cleanly.
        update_release.notify_one();
        let upd_res = update_task.await.unwrap();
        assert_eq!(upd_res["ok"], true, "{upd_res}");
    }

    // ---- AUDIT-05: Fallible decoding + dispatcher panic isolation ----------

    #[tokio::test]
    async fn corrupted_stored_ulid_and_timestamp_return_io_failed_without_panicking() {
        let mut s = state();
        ok(s.repo
            .save(NoteRecord {
                id: "NOT-A-VALID-ULID".to_string(),
                rev: 1,
                title: "Bad id".to_string(),
                body: "body".to_string(),
                tags: vec![],
                meta: serde_json::Map::new(),
                created_at: "not-a-timestamp".to_string(),
                updated_at: "not-a-timestamp".to_string(),
                legacy_id: None,
                content_hash: String::new(),
            })
            .await);

        let (listed, _) = apply(
            &mut s,
            HostCommand::NoteList(NoteListRequest {
                cursor: None,
                limit: None,
                tag: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(listed["ok"], false);
        assert_eq!(listed["error"]["class"], "io_failed");
    }

    #[tokio::test]
    async fn dispatcher_survives_command_panic_and_serves_subsequent_commands() {
        struct PanicOnceRepo {
            inner: crate::fakes::InMemoryNoteRepo,
            armed: std::sync::atomic::AtomicBool,
        }

        #[async_trait::async_trait]
        impl crate::ports::NoteRepo for PanicOnceRepo {
            async fn save(&self, note: NoteRecord) -> NeutronResult<NoteRecord> {
                self.inner.save(note).await
            }
            async fn save_capture(&self, note: NoteRecord) -> NeutronResult<(NoteRecord, i64)> {
                self.inner.save_capture(note).await
            }
            async fn load(&self, id: &str) -> NeutronResult<Option<NoteRecord>> {
                if self.armed.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    panic!("simulated bug with sk-secret999999");
                }
                self.inner.load(id).await
            }
            async fn delete(&self, id: &str) -> NeutronResult<bool> {
                self.inner.delete(id).await
            }
            async fn soft_delete(&self, id: &str, now: &str) -> NeutronResult<bool> {
                self.inner.soft_delete(id, now).await
            }
            async fn restore(&self, id: &str) -> NeutronResult<bool> {
                self.inner.restore(id).await
            }
            async fn list_deleted(&self) -> NeutronResult<Vec<crate::ports::DeletedNoteRecord>> {
                self.inner.list_deleted().await
            }
            async fn purge_deleted(&self, id: &str) -> NeutronResult<bool> {
                self.inner.purge_deleted(id).await
            }
            async fn purge_all_deleted(&self) -> NeutronResult<usize> {
                self.inner.purge_all_deleted().await
            }
            async fn list(
                &self,
                cursor: Option<&str>,
                limit: usize,
                tag: Option<&str>,
            ) -> NeutronResult<crate::ports::NotePage> {
                self.inner.list(cursor, limit, tag).await
            }
            async fn search(
                &self,
                query: &str,
                cursor: Option<&str>,
                limit: usize,
            ) -> NeutronResult<crate::ports::SearchPage> {
                self.inner.search(query, cursor, limit).await
            }
            async fn count(&self, tag: Option<&str>) -> NeutronResult<i64> {
                self.inner.count(tag).await
            }
        }

        let mut s = state();
        s.repo = Arc::new(PanicOnceRepo {
            inner: crate::fakes::InMemoryNoteRepo::default(),
            armed: std::sync::atomic::AtomicBool::new(true),
        });
        let handle = spawn_dispatcher_with_state(s, crate::ports::NullSink);

        let panicked = handle
            .dispatch(HostCommand::NoteGet(NoteGetRequest {
                id: Ulid::try_from(ulid::Ulid::new().to_string()).unwrap(),
            }))
            .await;
        assert_eq!(panicked["ok"], false);
        assert_eq!(panicked["error"]["class"], "io_failed");
        let msg = panicked["error"]["message"].as_str().unwrap_or("");
        assert!(
            !msg.contains("sk-secret999999"),
            "panic error message must be redacted, got {msg}"
        );

        // Single-writer task MUST still be alive and serve subsequent commands!
        let created = handle
            .dispatch(HostCommand::NoteCreate(NoteCreateRequest {
                title: Some("Still alive".to_string()),
                body: "after panic".to_string(),
                tags: vec![],
            }))
            .await;
        assert_eq!(created["ok"], true, "{created}");
    }

    // ---- AUDIT-17: Performance wiring (actions index & ACP Keychain skip) --

    #[tokio::test]
    async fn actions_list_uses_list_notes_with_actions_not_full_vault_pagination() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct SpyActionsRepo {
            inner: crate::fakes::InMemoryNoteRepo,
            list_calls: AtomicUsize,
            actions_calls: AtomicUsize,
        }

        #[async_trait::async_trait]
        impl crate::ports::NoteRepo for SpyActionsRepo {
            async fn save(&self, note: NoteRecord) -> NeutronResult<NoteRecord> {
                self.inner.save(note).await
            }
            async fn save_capture(&self, note: NoteRecord) -> NeutronResult<(NoteRecord, i64)> {
                self.inner.save_capture(note).await
            }
            async fn load(&self, id: &str) -> NeutronResult<Option<NoteRecord>> {
                self.inner.load(id).await
            }
            async fn delete(&self, id: &str) -> NeutronResult<bool> {
                self.inner.delete(id).await
            }
            async fn soft_delete(&self, id: &str, now: &str) -> NeutronResult<bool> {
                self.inner.soft_delete(id, now).await
            }
            async fn restore(&self, id: &str) -> NeutronResult<bool> {
                self.inner.restore(id).await
            }
            async fn list_deleted(&self) -> NeutronResult<Vec<crate::ports::DeletedNoteRecord>> {
                self.inner.list_deleted().await
            }
            async fn purge_deleted(&self, id: &str) -> NeutronResult<bool> {
                self.inner.purge_deleted(id).await
            }
            async fn purge_all_deleted(&self) -> NeutronResult<usize> {
                self.inner.purge_all_deleted().await
            }
            async fn list(
                &self,
                cursor: Option<&str>,
                limit: usize,
                tag: Option<&str>,
            ) -> NeutronResult<crate::ports::NotePage> {
                self.list_calls.fetch_add(1, Ordering::SeqCst);
                self.inner.list(cursor, limit, tag).await
            }
            async fn list_notes_with_actions(&self) -> NeutronResult<Vec<NoteRecord>> {
                self.actions_calls.fetch_add(1, Ordering::SeqCst);
                self.inner.list_notes_with_actions().await
            }
            async fn search(
                &self,
                query: &str,
                cursor: Option<&str>,
                limit: usize,
            ) -> NeutronResult<crate::ports::SearchPage> {
                self.inner.search(query, cursor, limit).await
            }
            async fn count(&self, tag: Option<&str>) -> NeutronResult<i64> {
                self.inner.count(tag).await
            }
        }

        let spy = Arc::new(SpyActionsRepo {
            inner: crate::fakes::InMemoryNoteRepo::default(),
            list_calls: AtomicUsize::new(0),
            actions_calls: AtomicUsize::new(0),
        });
        let mut s = state();
        s.repo = spy.clone();
        let handle = spawn_dispatcher_with_state(s, crate::ports::NullSink);

        let res = handle.dispatch(HostCommand::ActionsList).await;
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(spy.actions_calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            spy.list_calls.load(Ordering::SeqCst),
            0,
            "actions.list must NOT fall back to full-vault repo.list pagination"
        );
    }

    // ---- AUDIT-30: Atomic settings write rollback + hotkey patch guard -----

    #[tokio::test]
    async fn failed_settings_write_rolls_back_memory_and_rev() {
        // Pointing `settings_path` at an existing directory guarantees
        // `save_settings_atomic`'s final rename fails cleanly on every OS.
        let dir =
            std::env::temp_dir().join(format!("neutron-audit30-unwritable-{}", ulid::Ulid::new()));
        let bad_target = dir.join("settings.json");
        std::fs::create_dir_all(&bad_target).unwrap();

        let mut s = state();
        let initial_rev = s.settings.rev;

        // Now enable persistence against the unwritable directory target.
        s.settings_path = Some(bad_target);

        // 1. SettingsUpdate failure leaves rev & timezone untouched.
        let (r1, ev1) = apply(
            &mut s,
            HostCommand::SettingsUpdate(Box::new(SettingsUpdateRequest {
                rev: initial_rev,
                patch: SettingsPatch {
                    timezone: Some("UTC".to_string()),
                    ..Default::default()
                },
            })),
            NOW,
        )
        .await;
        assert_eq!(r1["ok"], false);
        assert!(ev1.is_empty());
        assert_eq!(s.settings.rev, initial_rev);
        assert!(s.settings.timezone.is_none());

        // 2. HotkeyRebind failure leaves settings.hotkeys untouched AND rolls
        //    back the OS hotkey registration.
        let rebind_req: HotkeyRebindRequest = serde_json::from_value(serde_json::json!({
            "bindings": [{ "id": "capture", "action": "capture.quick", "keys": "Ctrl+Shift+N" }]
        }))
        .unwrap();
        let old_hotkeys = serde_json::to_value(&s.settings.hotkeys).unwrap();
        let (r5, ev5) = apply(&mut s, HostCommand::HotkeyRebind(rebind_req), NOW).await;
        assert_eq!(r5["ok"], false);
        assert!(ev5.is_empty());
        assert_eq!(s.settings.rev, initial_rev);
        assert_eq!(
            serde_json::to_value(&s.settings.hotkeys).unwrap(),
            old_hotkeys
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn settings_update_rejects_hotkeys_patch_to_prevent_os_desync() {
        let mut s = state();
        let before_hotkeys = serde_json::to_value(&s.settings.hotkeys).unwrap();
        let res = patch_via_wire(
            &mut s,
            serde_json::json!({
                "hotkeys": [{ "id": "capture", "action": "capture.quick", "keys": "F9" }]
            }),
        )
        .await;
        assert_eq!(
            res["ok"], false,
            "settings.update must reject hotkeys patch"
        );
        assert_eq!(res["error"]["class"], "io_failed");
        assert!(
            res["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains("hotkey.rebind"),
            "error should direct callers to hotkey.rebind, got {res}"
        );
        assert_eq!(s.settings.rev, 0);
        assert_eq!(
            serde_json::to_value(&s.settings.hotkeys).unwrap(),
            before_hotkeys
        );
    }

    #[tokio::test]
    async fn system_accessibility_status_reports_transitions_via_apply_and_handle() {
        let perms = Arc::new(crate::fakes::InMemoryPermissionService::with_status(
            crate::contracts_gen::AccessibilityStatus::Denied,
        ));
        let mut s = state();
        s.permissions = perms.clone();

        let (r1, ev1) = apply(&mut s, HostCommand::SystemAccessibilityStatus, NOW).await;
        assert_eq!(r1["ok"], true);
        assert_eq!(r1["value"]["status"], "denied");
        assert!(ev1.is_empty());

        perms.set_status(crate::contracts_gen::AccessibilityStatus::Granted);
        let handle = spawn_dispatcher_with_state(s, crate::ports::NullSink);
        let r2 = handle
            .dispatch(HostCommand::SystemAccessibilityStatus)
            .await;
        assert_eq!(r2["ok"], true);
        assert_eq!(r2["value"]["status"], "granted");

        perms.set_status(crate::contracts_gen::AccessibilityStatus::NotApplicable);
        let r3 = handle
            .dispatch(HostCommand::SystemAccessibilityStatus)
            .await;
        assert_eq!(r3["ok"], true);
        assert_eq!(r3["value"]["status"], "not_applicable");
        assert_eq!(perms.checks(), 3);
    }

    #[tokio::test]
    async fn system_restart_flushes_dirty_settings_before_restarting() {
        let dir = std::env::temp_dir().join(format!("neutron-restart-test-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings_file = dir.join("settings.json");

        let restarter = Arc::new(crate::fakes::InMemoryAppRestarter::default());
        let mut s = state();
        s.settings_path = Some(settings_file.clone());
        s.restarter = restarter.clone();
        s.settings.carryover_completed_at = Some("2026-12-06T00:00:00.000Z".to_string());
        s.touch_settings();
        assert!(s.settings_dirty);
        assert!(!settings_file.exists());

        let (res, events) = apply(&mut s, HostCommand::SystemRestart, NOW).await;
        assert_eq!(res["ok"], true);
        assert_eq!(res["value"]["restarted"], true);
        assert!(events.is_empty());
        assert!(
            !s.settings_dirty,
            "dirty settings must be flushed before restart"
        );
        assert!(
            settings_file.exists(),
            "settings.json must be written to disk"
        );
        assert_eq!(restarter.restarts(), 1);

        let loaded = crate::settings::load_settings(&settings_file).unwrap();
        assert_eq!(
            loaded.carryover_completed_at.as_deref(),
            Some("2026-12-06T00:00:00.000Z")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn system_restart_aborts_without_restarting_when_flush_fails() {
        let dir =
            std::env::temp_dir().join(format!("neutron-restart-flush-fail-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        // Point settings_path at an existing directory so atomic write fails.
        let bad_target = dir.join("settings-dir");
        std::fs::create_dir_all(&bad_target).unwrap();

        let restarter = Arc::new(crate::fakes::InMemoryAppRestarter::default());
        let mut s = state();
        s.settings_path = Some(bad_target);
        s.restarter = restarter.clone();
        s.touch_settings();

        let (res, _) = apply(&mut s, HostCommand::SystemRestart, NOW).await;
        assert_eq!(res["ok"], false);
        assert_eq!(res["error"]["class"], "io_failed");
        assert_eq!(
            restarter.restarts(),
            0,
            "must not invoke restarter if durable settings flush failed"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn system_restart_propagates_restarter_error() {
        let restarter = Arc::new(crate::fakes::InMemoryAppRestarter::default());
        restarter.set_fail(Some("relaunch failed".to_string()));
        let mut s = state();
        s.restarter = restarter.clone();

        let (res, _) = apply(&mut s, HostCommand::SystemRestart, NOW).await;
        assert_eq!(res["ok"], false);
        assert_eq!(res["error"]["class"], "io_failed");
        assert_eq!(restarter.restarts(), 0);
    }

    /// Capture image paste: pasted images save with the capture, atomically;
    /// one bad image refuses the whole save and nothing is written.
    #[tokio::test]
    async fn capture_save_with_images_is_atomic_and_refuses_a_bad_image() {
        use crate::contracts_gen::CaptureAttachment;
        use base64::Engine;
        let b64 = |bytes: &[u8]| {
            base64::engine::general_purpose::STANDARD
                .encode(bytes)
                .parse()
                .unwrap()
        };
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let gif = b"GIF89a\x01\x00\x01\x00";
        let save = |body: &str, attachments: Vec<CaptureAttachment>| {
            HostCommand::CaptureSave(CaptureSaveRequest {
                attachments,
                body: body.to_string(),
                source: None,
                tags: vec![],
                material: None,
                enrich: None,
            })
        };
        let mut s = HostState::default();

        // A bad image (not a PNG) refuses everything: no note, no count.
        let (refused, events) = apply(
            &mut s,
            save(
                "with a bad one",
                vec![
                    CaptureAttachment {
                        mime: AttachmentMime::ImagePng,
                        data_base64: b64(png),
                    },
                    CaptureAttachment {
                        mime: AttachmentMime::ImagePng,
                        data_base64: b64(b"nope"),
                    },
                ],
            ),
            NOW,
        )
        .await;
        assert_eq!(refused["ok"], false, "{refused}");
        assert!(events.is_empty());
        let (count, _) = apply(
            &mut s,
            HostCommand::NoteCount(NoteCountRequest { tag: None }),
            NOW,
        )
        .await;
        assert_eq!(count["value"]["count"], 0);
        let (stats, _) = apply(&mut s, HostCommand::CaptureStats, NOW).await;
        assert_eq!(stats["value"]["lifetimeCaptures"], 0);

        // Two good images: one note, both attached, both in the body, one capture.
        let (saved, events) = apply(
            &mut s,
            save(
                "receipt and chart",
                vec![
                    CaptureAttachment {
                        mime: AttachmentMime::ImagePng,
                        data_base64: b64(png),
                    },
                    CaptureAttachment {
                        mime: AttachmentMime::ImageGif,
                        data_base64: b64(gif),
                    },
                ],
            ),
            NOW,
        )
        .await;
        assert_eq!(saved["ok"], true, "{saved}");
        assert_eq!(events.len(), 1);
        assert_eq!(saved["value"]["captureNumber"], 1);
        let note_id: Ulid = saved["value"]["note"]["id"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        let (listed, _) = apply(
            &mut s,
            HostCommand::AttachmentList(AttachmentListRequest {
                note_id: note_id.clone(),
            }),
            NOW,
        )
        .await;
        let atts = listed["value"]["attachments"].as_array().unwrap().clone();
        assert_eq!(atts.len(), 2);
        let body = saved["value"]["note"]["body"].as_str().unwrap().to_string();
        let lines: Vec<&str> = body.lines().collect();
        assert_eq!(lines[0], "receipt and chart");
        for (i, att) in atts.iter().enumerate() {
            let url = att["url"].as_str().unwrap();
            assert!(
                lines.contains(&format!("![image]({url})").as_str()),
                "line {i}: {body}"
            );
        }
        assert_eq!(lines.len(), 3);

        // Images alone are a capture too: the body is just their lines.
        let (alone, _) = apply(
            &mut s,
            save(
                "",
                vec![CaptureAttachment {
                    mime: AttachmentMime::ImagePng,
                    data_base64: b64(png),
                }],
            ),
            NOW,
        )
        .await;
        let body = alone["value"]["note"]["body"].as_str().unwrap();
        assert!(
            body.starts_with("![image](neutron-asset://") && !body.contains('\n'),
            "{body}"
        );
    }

    #[tokio::test]
    async fn relations_suggest_and_query_round_trip_on_and_off_the_writer() {
        let mut s = HostState::default();
        let (q3, _) = apply(
            &mut s,
            HostCommand::NoteCreate(NoteCreateRequest {
                title: Some("Q3 Planning".into()),
                body: "budget".into(),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        let q3_id = q3["value"]["id"].as_str().unwrap().to_string();
        let (weekly, _) = apply(
            &mut s,
            HostCommand::NoteCreate(NoteCreateRequest {
                title: Some("Weekly".into()),
                body: "see @q3-planning\n- ask @lina #Finance".into(),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        let weekly_id = weekly["value"]["id"].as_str().unwrap().to_string();

        let (suggested, _) = apply(
            &mut s,
            HostCommand::RelationsSuggest(RelationsSuggestRequest {
                kind: RelationKind::Note,
                prefix: "q3".parse().unwrap(),
            }),
            NOW,
        )
        .await;
        assert_eq!(suggested["ok"], true, "{suggested}");
        assert_eq!(suggested["value"]["items"][0]["key"], "q3-planning");
        assert_eq!(suggested["value"]["items"][0]["noteId"], q3_id.as_str());
        // A chip's handle finds its note too (`-` stands for the title's space).
        let (by_handle, _) = apply(
            &mut s,
            HostCommand::RelationsSuggest(RelationsSuggestRequest {
                kind: RelationKind::Note,
                prefix: "q3-planning".parse().unwrap(),
            }),
            NOW,
        )
        .await;
        assert_eq!(by_handle["value"]["items"][0]["noteId"], q3_id.as_str());

        // Off the writer: the handle serves both without queueing.
        let handle = spawn_dispatcher_with_state(s, crate::ports::NullSink);
        let res = handle
            .dispatch(HostCommand::RelationsQuery(RelationsQueryRequest {
                target_kind: RelationKind::Project,
                target_key: "FINANCE".parse().unwrap(),
            }))
            .await;
        assert_eq!(res["ok"], true, "{res}");
        assert_eq!(res["value"]["notes"][0]["noteId"], weekly_id.as_str());
        assert_eq!(res["value"]["blocks"][0]["blockIndex"], 1);
        assert_eq!(
            res["value"]["blocks"][0]["blockSnippet"],
            "ask @lina #Finance"
        );
        let backlinks = handle
            .dispatch(HostCommand::RelationsQuery(RelationsQueryRequest {
                target_kind: RelationKind::Note,
                target_key: q3_id.parse().unwrap(),
            }))
            .await;
        assert_eq!(backlinks["value"]["notes"][0]["noteId"], weekly_id.as_str());
        let people = handle
            .dispatch(HostCommand::RelationsSuggest(RelationsSuggestRequest {
                kind: RelationKind::Person,
                prefix: "".parse().unwrap(),
            }))
            .await;
        assert_eq!(people["value"]["items"][0]["key"], "lina");
        assert_eq!(people["value"]["items"][0]["count"], 1);
    }

    #[tokio::test]
    async fn attachment_put_list_delete_round_trip_and_rejects_bad_magic_bytes() {
        use base64::Engine;
        let mut s = HostState::default();
        let (created, _) = apply(
            &mut s,
            HostCommand::NoteCreate(NoteCreateRequest {
                title: Some("Images".into()),
                body: "hello".into(),
                tags: vec![],
            }),
            NOW,
        )
        .await;
        let note_id: Ulid = created["value"]["id"].as_str().unwrap().parse().unwrap();

        // Reject mismatched magic bytes.
        let bad_b64 = base64::engine::general_purpose::STANDARD.encode(b"not-a-png");
        let (bad_res, _) = apply(
            &mut s,
            HostCommand::AttachmentPut(AttachmentPutRequest {
                note_id: note_id.clone(),
                mime: AttachmentMime::ImagePng,
                data_base64: bad_b64.parse().unwrap(),
                width: None,
                height: None,
            }),
            NOW,
        )
        .await;
        assert_eq!(bad_res["ok"], false, "mismatched magic bytes must fail");

        // Valid PNG persists and returns canonical `neutron-asset://<id>`.
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(png);
        let (put_res, _) = apply(
            &mut s,
            HostCommand::AttachmentPut(AttachmentPutRequest {
                note_id: note_id.clone(),
                mime: AttachmentMime::ImagePng,
                data_base64: png_b64.parse().unwrap(),
                width: std::num::NonZeroU64::new(320),
                height: std::num::NonZeroU64::new(200),
            }),
            NOW,
        )
        .await;
        assert_eq!(put_res["ok"], true, "{put_res}");
        let att_id: Ulid = put_res["value"]["id"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            put_res["value"]["url"].as_str().unwrap(),
            format!("neutron-asset://{}", att_id.as_str())
        );
        assert_eq!(put_res["value"]["width"], 320);
        assert_eq!(put_res["value"]["height"], 200);

        // `attachment.list` returns it.
        let (list_res, _) = apply(
            &mut s,
            HostCommand::AttachmentList(AttachmentListRequest {
                note_id: note_id.clone(),
            }),
            NOW,
        )
        .await;
        assert_eq!(list_res["ok"], true, "{list_res}");
        let items = list_res["value"]["attachments"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], att_id.as_str());
        assert_eq!(
            items[0]["url"],
            format!("neutron-asset://{}", att_id.as_str())
        );

        // `attachment.delete` removes it cleanly.
        let (del_res, _) = apply(
            &mut s,
            HostCommand::AttachmentDelete(AttachmentDeleteRequest { id: att_id.clone() }),
            NOW,
        )
        .await;
        assert_eq!(del_res["ok"], true, "{del_res}");
        assert_eq!(del_res["value"]["deleted"], true);

        let (list_after, _) = apply(
            &mut s,
            HostCommand::AttachmentList(AttachmentListRequest { note_id }),
            NOW,
        )
        .await;
        assert!(list_after["value"]["attachments"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    fn ok<T>(r: NeutronResult<T>) -> T {
        match r {
            NeutronResult::OkResult { value, .. } => value,
            NeutronResult::ErrResult { error, .. } => panic!("unexpected error: {error:?}"),
        }
    }
}
