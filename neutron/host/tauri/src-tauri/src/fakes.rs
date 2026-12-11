//! In-memory fakes for the ports (task 7.1).
//!
//! Test doubles only: plain in-memory state, no I/O. Each fake passes its
//! port's generic contract suite (`suites.rs`). Real host adapters must
//! pass those same suites.

use std::collections::HashMap;
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::Value;

use crate::contracts_gen::{AccessibilityStatus, NeutronError, UpdateState, UpdateStatus};
use crate::ports::{
    content_hash_for, err_result, hotkey_taken, io_failed, ok_result, AppFocus, AppRestarter,
    AttachmentBlob, AttachmentRecord, AttachmentStore, AutostartService, Clock, DeletedNoteRecord,
    HotkeyService, HttpClient, NotePage, NoteRecord, NoteRepo, PermissionService, RelatedBlock,
    RelatedNote, RelationStore, RelationSuggestion, SearchHit, SearchPage, SettingsPane,
    SystemOpener, TrayService, Updater, WindowHost, WindowKind,
};
use crate::relations::Sigil;
use crate::updater::{BusyLeases, LeaseKind, PlatformInstaller};
use crate::wire::NeutronResult;

// ---------------------------------------------------------------------------
// NoteRepo
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct InMemoryNoteRepo {
    notes: Mutex<HashMap<String, NoteRecord>>,
    /// Soft-deleted notes (H17): `(note, deleted_at)` — out of every read,
    /// recoverable until [`NoteRepo::purge_trash`] removes expired rows.
    trash: Mutex<HashMap<String, (NoteRecord, String)>>,
    /// (note_id, rev) -> pre-apply snapshot, mirroring the durable
    /// adapter's `preimages` table (task 14, CAP-10).
    preimages: Mutex<HashMap<(String, i64), NoteRecord>>,
    /// Lifetime capture counter (H16), bumped only by `save_capture`.
    captures: Mutex<i64>,
    /// Lifetime counters by name, bumped like the store's (`counter_bumps`).
    counters: Mutex<HashMap<String, i64>>,
    /// Binary attachments keyed by attachment id (Wave 2B, migration v9).
    attachments: Mutex<HashMap<String, (AttachmentRecord, Vec<u8>)>>,
}

/// Naive substring search over the fake's notes. Mirrors the durable
/// adapter's AND-of-tokens semantics closely enough for the contract suite
/// (ranking is adapter-specific and not asserted).
fn fake_search_score(note: &NoteRecord, tokens: &[String]) -> Option<f64> {
    let haystack = format!("{} {} {}", note.title, note.body, note.tags.join(" ")).to_lowercase();
    let mut score = 0.0;
    for token in tokens {
        if haystack.contains(&token.to_lowercase()) {
            score += 1.0;
        } else {
            return None;
        }
    }
    Some(score)
}

fn fake_snippet(note: &NoteRecord, tokens: &[String]) -> String {
    const RADIUS: usize = 24;
    let body = note.body.as_str();
    let lower = body.to_lowercase();
    let pos = tokens
        .iter()
        .filter_map(|t| lower.find(&t.to_lowercase()))
        .min()
        .unwrap_or(0);
    let start = pos.saturating_sub(RADIUS);
    let end = (pos + RADIUS).min(body.len());
    // Keep char boundaries (bodies are short in tests; fall back to whole).
    let start = body.floor_char_boundary(start);
    let end = body.ceil_char_boundary(end);
    let mut s = String::new();
    if start > 0 {
        s.push('…');
    }
    s.push_str(&body[start..end]);
    if end < body.len() {
        s.push('…');
    }
    s
}

#[async_trait]
impl NoteRepo for InMemoryNoteRepo {
    async fn save(&self, mut note: NoteRecord) -> NeutronResult<NoteRecord> {
        if note.id.is_empty() {
            return err_result(io_failed("note.save", "note id must not be empty"));
        }
        note.content_hash = content_hash_for(&note.title, &note.body, &note.tags);
        let mut notes = self.notes.lock().expect("note repo lock");
        let mut trash = self.trash.lock().expect("note repo lock");
        trash.remove(&note.id);
        if let Some(ref lid) = note.legacy_id {
            for (t, _) in trash.values_mut() {
                if t.legacy_id.as_deref() == Some(lid.as_str()) {
                    t.legacy_id = None;
                }
            }
        }
        let (note_bump, action_bump) = crate::store::counter_bumps(notes.get(&note.id), &note);
        {
            let mut counters = self.counters.lock().expect("note repo lock");
            *counters.entry("notes".into()).or_default() += note_bump;
            *counters.entry("actions_done".into()).or_default() += action_bump;
        }
        notes.insert(note.id.clone(), note.clone());
        ok_result(note)
    }

    async fn save_capture(&self, note: NoteRecord) -> NeutronResult<(NoteRecord, i64)> {
        match self.save(note).await {
            NeutronResult::OkResult { value, .. } => {
                let mut captures = self.captures.lock().expect("note repo lock");
                *captures += 1;
                ok_result((value, *captures))
            }
            NeutronResult::ErrResult { error, .. } => err_result(error),
        }
    }

    async fn load(&self, id: &str) -> NeutronResult<Option<NoteRecord>> {
        let found = self.notes.lock().expect("note repo lock").get(id).cloned();
        ok_result(found)
    }

    async fn lifetime_captures(&self) -> NeutronResult<i64> {
        ok_result(*self.captures.lock().expect("note repo lock"))
    }

    async fn counter(&self, name: &str) -> NeutronResult<i64> {
        let counters = self.counters.lock().expect("note repo lock");
        ok_result(counters.get(name).copied().unwrap_or(0))
    }

    async fn delete(&self, id: &str) -> NeutronResult<bool> {
        let live = self
            .notes
            .lock()
            .expect("note repo lock")
            .remove(id)
            .is_some();
        let trashed = self
            .trash
            .lock()
            .expect("note repo lock")
            .remove(id)
            .is_some();
        self.preimages
            .lock()
            .expect("note repo lock")
            .retain(|(nid, _), _| nid != id);
        self.attachments
            .lock()
            .expect("note repo lock")
            .retain(|_, (a, _)| a.note_id != id);
        ok_result(live || trashed)
    }

    async fn soft_delete(&self, id: &str, now: &str) -> NeutronResult<bool> {
        let moved = self.notes.lock().expect("note repo lock").remove(id);
        let found = moved.is_some();
        if let Some(note) = moved {
            self.trash
                .lock()
                .expect("note repo lock")
                .insert(id.to_string(), (note, now.to_string()));
        }
        ok_result(found)
    }

    async fn restore(&self, id: &str) -> NeutronResult<bool> {
        let moved = self.trash.lock().expect("note repo lock").remove(id);
        let found = moved.is_some();
        if let Some((note, _)) = moved {
            self.notes
                .lock()
                .expect("note repo lock")
                .insert(id.to_string(), note);
        }
        ok_result(found)
    }

    async fn list_deleted(&self) -> NeutronResult<Vec<DeletedNoteRecord>> {
        let mut out: Vec<DeletedNoteRecord> = self
            .trash
            .lock()
            .expect("note repo lock")
            .values()
            .map(|(note, deleted_at)| DeletedNoteRecord {
                id: note.id.clone(),
                title: note.title.clone(),
                body: note.body.clone(),
                deleted_at: deleted_at.clone(),
            })
            .collect();
        out.sort_by(|a, b| {
            b.deleted_at
                .cmp(&a.deleted_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        ok_result(out)
    }

    async fn purge_deleted(&self, id: &str) -> NeutronResult<bool> {
        let removed = self
            .trash
            .lock()
            .expect("note repo lock")
            .remove(id)
            .is_some();
        if removed {
            self.preimages
                .lock()
                .expect("note repo lock")
                .retain(|(nid, _), _| nid != id);
            self.attachments
                .lock()
                .expect("note repo lock")
                .retain(|_, (a, _)| a.note_id != id);
        }
        ok_result(removed)
    }

    async fn purge_all_deleted(&self) -> NeutronResult<usize> {
        let drained: Vec<String> = {
            let mut trash = self.trash.lock().expect("note repo lock");
            let ids = trash.keys().cloned().collect();
            trash.clear();
            ids
        };
        let count = drained.len();
        if count > 0 {
            let id_set: std::collections::HashSet<&str> =
                drained.iter().map(String::as_str).collect();
            self.preimages
                .lock()
                .expect("note repo lock")
                .retain(|(nid, _), _| !id_set.contains(nid.as_str()));
            self.attachments
                .lock()
                .expect("note repo lock")
                .retain(|_, (a, _)| !id_set.contains(a.note_id.as_str()));
        }
        ok_result(count)
    }

    async fn list(
        &self,
        cursor: Option<&str>,
        limit: usize,
        tag: Option<&str>,
    ) -> NeutronResult<NotePage> {
        let limit = limit.max(1);
        let mut notes: Vec<NoteRecord> = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .filter(|n| cursor.is_none_or(|c| n.id.as_str() < c))
            .filter(|n| tag.is_none_or(|t| n.tags.iter().any(|x| x == t)))
            .cloned()
            .collect();
        // Newest first (ULIDs sort lexicographically by time).
        notes.sort_by(|a, b| b.id.cmp(&a.id));
        let next_cursor = if notes.len() > limit {
            notes.get(limit - 1).map(|n| n.id.clone())
        } else {
            None
        };
        notes.truncate(limit);
        ok_result(NotePage { notes, next_cursor })
    }

    async fn search(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> NeutronResult<SearchPage> {
        let limit = limit.max(1);
        let tokens: Vec<String> = query.split_whitespace().map(str::to_string).collect();
        if tokens.is_empty() {
            return ok_result(SearchPage {
                hits: vec![],
                next_cursor: None,
                total: 0,
            });
        }
        let mut scored: Vec<(f64, NoteRecord)> = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .filter_map(|n| fake_search_score(n, &tokens).map(|s| (s, n.clone())))
            .collect();
        // Best match first; id breaks ties deterministically.
        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.id.cmp(&b.1.id))
        });
        let total = scored.len() as i64;
        let start = cursor
            .and_then(|c| c.parse::<usize>().ok())
            .unwrap_or(0)
            .min(scored.len());
        let end = (start + limit + 1).min(scored.len());
        let window = &scored[start..end];
        let next_cursor = if window.len() > limit {
            Some((start + limit).to_string())
        } else {
            None
        };
        let hits = window
            .iter()
            .take(limit)
            .map(|(score, note)| SearchHit {
                snippet: fake_snippet(note, &tokens),
                note: note.clone(),
                score: *score,
            })
            .collect();
        ok_result(SearchPage {
            hits,
            next_cursor,
            total,
        })
    }

    async fn count(&self, tag: Option<&str>) -> NeutronResult<i64> {
        let n = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .filter(|n| tag.is_none_or(|t| n.tags.iter().any(|x| x == t)))
            .count() as i64;
        ok_result(n)
    }

    async fn list_notes_with_actions(&self) -> NeutronResult<Vec<NoteRecord>> {
        let mut out: Vec<NoteRecord> = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .filter(|n| {
                n.meta
                    .get("actions")
                    .and_then(|v| v.as_array())
                    .is_some_and(|arr| !arr.is_empty())
            })
            .cloned()
            .collect();
        out.sort_by(|a, b| b.id.cmp(&a.id));
        ok_result(out)
    }

    async fn save_notes_batch(&self, notes: Vec<NoteRecord>) -> NeutronResult<Vec<NoteRecord>> {
        for note in &notes {
            if note.id.is_empty() {
                return err_result(io_failed("note.save", "note id must not be empty"));
            }
        }
        let mut live = self.notes.lock().expect("note repo lock");
        let mut trash = self.trash.lock().expect("note repo lock");
        let mut saved = Vec::with_capacity(notes.len());
        for mut note in notes {
            note.content_hash = content_hash_for(&note.title, &note.body, &note.tags);
            trash.remove(&note.id);
            if let Some(ref lid) = note.legacy_id {
                for (t, _) in trash.values_mut() {
                    if t.legacy_id.as_deref() == Some(lid.as_str()) {
                        t.legacy_id = None;
                    }
                }
            }
            live.insert(note.id.clone(), note.clone());
            saved.push(note);
        }
        ok_result(saved)
    }

    async fn purge_trash(&self, now_iso: &str) -> NeutronResult<usize> {
        let now = match chrono::DateTime::parse_from_rfc3339(now_iso) {
            Ok(dt) => dt.with_timezone(&chrono::Utc),
            Err(e) => {
                return err_result(io_failed(
                    "note.purge_trash",
                    format!("invalid timestamp: {e}"),
                ))
            }
        };
        let cutoff = (now - chrono::Duration::days(crate::store::schema::TRASH_DAYS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut trash = self.trash.lock().expect("note repo lock");
        let expired: Vec<String> = trash
            .iter()
            .filter(|(_, (_, deleted_at))| deleted_at.as_str() < cutoff.as_str())
            .map(|(id, _)| id.clone())
            .collect();
        let count = expired.len();
        for id in &expired {
            trash.remove(id);
        }
        drop(trash);
        if count > 0 {
            let expired_set: std::collections::HashSet<&str> =
                expired.iter().map(String::as_str).collect();
            self.preimages
                .lock()
                .expect("note repo lock")
                .retain(|(nid, _), _| !expired_set.contains(nid.as_str()));
            self.attachments
                .lock()
                .expect("note repo lock")
                .retain(|_, (a, _)| !expired_set.contains(a.note_id.as_str()));
        }
        ok_result(count)
    }
}

/// Relations derived from the live notes on every call (the durable adapter
/// indexes them on save). Same rules: `relations::parse_body`, an `@handle`
/// links the newest other live note whose title answers to it, else it is a
/// person; a project is any note with the tag in its body or its tags.
#[async_trait]
impl RelationStore for InMemoryNoteRepo {
    async fn suggest_relations(
        &self,
        kind: &str,
        prefix: &str,
        limit: usize,
    ) -> NeutronResult<Vec<RelationSuggestion>> {
        let prefix = prefix.to_lowercase();
        let mut notes: Vec<NoteRecord> = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .cloned()
            .collect();
        notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        if kind == "note" {
            let out = notes
                .iter()
                .filter_map(|n| {
                    let key = crate::relations::handle_of(&n.title);
                    crate::relations::note_matches(&n.title, &key, &prefix).then(|| {
                        RelationSuggestion {
                            key,
                            label: n.title.clone(),
                            count: 0,
                            note_id: Some(n.id.clone()),
                        }
                    })
                })
                .take(limit)
                .collect();
            return ok_result(out);
        }
        let mut counts: HashMap<String, i64> = HashMap::new();
        for n in &notes {
            let mut keys: Vec<String> = fake_relations(&notes, n)
                .into_iter()
                .filter(|(k, _, _)| k == kind)
                .map(|(_, key, _)| key)
                .collect();
            if kind == "project" {
                keys.extend(n.tags.iter().cloned());
            }
            keys.sort();
            keys.dedup();
            for k in keys {
                *counts.entry(k).or_default() += 1;
            }
        }
        let sigil = if kind == "person" {
            Sigil::Mention
        } else {
            Sigil::Tag
        };
        let mut out: Vec<RelationSuggestion> = counts
            .into_iter()
            .filter(|(k, _)| k.starts_with(&prefix) && crate::relations::is_key(sigil, k))
            .map(|(key, count)| RelationSuggestion {
                label: key.clone(),
                key,
                count,
                note_id: None,
            })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.key.cmp(&b.key)));
        out.truncate(limit);
        ok_result(out)
    }

    async fn query_relations(
        &self,
        kind: &str,
        key: &str,
    ) -> NeutronResult<(Vec<RelatedNote>, Vec<RelatedBlock>)> {
        let mut notes: Vec<NoteRecord> = self
            .notes
            .lock()
            .expect("note repo lock")
            .values()
            .cloned()
            .collect();
        notes.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        let mut related = Vec::new();
        let mut blocks = Vec::new();
        for n in &notes {
            let hits: Vec<_> = fake_relations(&notes, n)
                .into_iter()
                .filter(|(k, target, _)| k == kind && target == key)
                .collect();
            let tagged = kind == "project" && n.tags.iter().any(|t| t.eq_ignore_ascii_case(key));
            if hits.is_empty() && !tagged {
                continue;
            }
            related.push(RelatedNote {
                note_id: n.id.clone(),
                title: n.title.clone(),
                updated_at: n.updated_at.clone(),
            });
            for (_, _, r) in hits {
                if r.in_item {
                    blocks.push(RelatedBlock {
                        note_id: n.id.clone(),
                        title: n.title.clone(),
                        block_index: i64::try_from(r.line).unwrap_or(i64::MAX),
                        snippet: r.snippet.unwrap_or_default(),
                    });
                }
            }
        }
        ok_result((related, blocks))
    }
}

/// `(target_kind, target_key, ref)` for each token in `note`'s body.
fn fake_relations(
    notes: &[NoteRecord],
    note: &NoteRecord,
) -> Vec<(String, String, crate::relations::BodyRef)> {
    crate::relations::parse_body(&note.body)
        .into_iter()
        .map(|r| match r.sigil {
            Sigil::Tag => ("project".to_string(), r.key.clone(), r),
            Sigil::Mention => {
                let linked = notes
                    .iter()
                    .find(|n| n.id != note.id && crate::relations::handle_of(&n.title) == r.key);
                match linked {
                    Some(n) => ("note".to_string(), n.id.clone(), r),
                    None => ("person".to_string(), r.key.clone(), r),
                }
            }
        })
        .collect()
}

#[async_trait]
impl AttachmentStore for InMemoryNoteRepo {
    async fn put_attachment(
        &self,
        record: AttachmentRecord,
        bytes: Vec<u8>,
    ) -> NeutronResult<AttachmentRecord> {
        let live = self
            .notes
            .lock()
            .expect("note repo lock")
            .contains_key(&record.note_id);
        if !live {
            return err_result(io_failed(
                "attachment.put",
                format!("note '{}' does not exist or is deleted", record.note_id),
            ));
        }
        let mut attachments = self.attachments.lock().expect("note repo lock");
        if let Some((existing, _)) = attachments.get(&record.id) {
            return ok_result(existing.clone());
        }
        attachments.insert(record.id.clone(), (record.clone(), bytes));
        ok_result(record)
    }

    async fn save_capture_with_attachments(
        &self,
        note: NoteRecord,
        attachments: Vec<(AttachmentRecord, Vec<u8>)>,
    ) -> NeutronResult<(NoteRecord, i64)> {
        let (saved, number) = match self.save_capture(note).await {
            NeutronResult::OkResult { value, .. } => value,
            NeutronResult::ErrResult { error, .. } => return err_result(error),
        };
        let mut stored = self.attachments.lock().expect("note repo lock");
        for (mut record, bytes) in attachments {
            record.note_id = saved.id.clone();
            stored.insert(record.id.clone(), (record, bytes));
        }
        ok_result((saved, number))
    }

    async fn list_attachments(&self, note_id: &str) -> NeutronResult<Vec<AttachmentRecord>> {
        let notes = self.notes.lock().expect("note repo lock");
        if !notes.contains_key(note_id) {
            return ok_result(vec![]);
        }
        let mut out: Vec<AttachmentRecord> = self
            .attachments
            .lock()
            .expect("note repo lock")
            .values()
            .filter(|(a, _)| a.note_id == note_id)
            .map(|(a, _)| a.clone())
            .collect();
        out.sort_by(|a, b| (&a.created_at, &a.id).cmp(&(&b.created_at, &b.id)));
        ok_result(out)
    }

    async fn get_attachment(&self, id: &str) -> NeutronResult<Option<AttachmentRecord>> {
        let notes = self.notes.lock().expect("note repo lock");
        let found = self
            .attachments
            .lock()
            .expect("note repo lock")
            .get(id)
            .filter(|(a, _)| notes.contains_key(&a.note_id))
            .map(|(a, _)| a.clone());
        ok_result(found)
    }

    async fn delete_attachment(&self, id: &str) -> NeutronResult<bool> {
        let removed = self
            .attachments
            .lock()
            .expect("note repo lock")
            .remove(id)
            .is_some();
        ok_result(removed)
    }

    fn read_attachment_blob(&self, id: &str) -> NeutronResult<Option<AttachmentBlob>> {
        let notes = self.notes.lock().expect("note repo lock");
        let found = self
            .attachments
            .lock()
            .expect("note repo lock")
            .get(id)
            .filter(|(a, _)| notes.contains_key(&a.note_id))
            .map(|(record, bytes)| AttachmentBlob {
                record: record.clone(),
                bytes: bytes.clone(),
            });
        ok_result(found)
    }
}

// ---------------------------------------------------------------------------
// HttpClient
// ---------------------------------------------------------------------------

/// A recorded outbound request: `(method, url, body)`.
pub type RecordedRequest = (String, String, Option<Value>);

#[derive(Debug, Default)]
pub struct InMemoryHttpClient {
    last_request: Mutex<Option<RecordedRequest>>,
    /// Scripted bodies (or errors) for `download_bytes`, consumed in order.
    bytes_script: Mutex<std::collections::VecDeque<NeutronResult<Vec<u8>>>>,
    /// Scripted JSON values (or errors) for `request`, consumed in order.
    /// When empty, `request` returns `Value::Bool(true)` (legacy default).
    request_script: Mutex<std::collections::VecDeque<NeutronResult<Value>>>,
}

impl InMemoryHttpClient {
    /// Test helper: the last request seen by the fake (`(method, url, body)`).
    pub fn last_request(&self) -> Option<RecordedRequest> {
        self.last_request.lock().expect("http client lock").clone()
    }

    /// Test helper: queue bodies for the next `download_bytes` calls.
    pub fn script_download_bytes(&self, bodies: Vec<NeutronResult<Vec<u8>>>) {
        *self.bytes_script.lock().expect("http client lock") = bodies.into_iter().collect();
    }

    /// Test helper: queue JSON values for the next `request` calls.
    pub fn script_request(&self, values: Vec<NeutronResult<Value>>) {
        *self.request_script.lock().expect("http client lock") = values.into_iter().collect();
    }
}

#[async_trait]
impl HttpClient for InMemoryHttpClient {
    async fn request(
        &self,
        method: String,
        url: String,
        body: Option<Value>,
    ) -> NeutronResult<Value> {
        *self.last_request.lock().expect("http client lock") = Some((method, url, body));
        self.request_script
            .lock()
            .expect("http client lock")
            .pop_front()
            .unwrap_or_else(|| ok_result(Value::Bool(true)))
    }

    async fn download_bytes(&self, url: String) -> NeutronResult<Vec<u8>> {
        *self.last_request.lock().expect("http client lock") = Some(("GET".to_string(), url, None));
        self.bytes_script
            .lock()
            .expect("http client lock")
            .pop_front()
            .unwrap_or_else(|| ok_result(Vec::new()))
    }
}

// ---------------------------------------------------------------------------
// HotkeyService
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct InMemoryHotkeyService {
    registered: Mutex<HashMap<String, ()>>,
}

#[async_trait]
impl HotkeyService for InMemoryHotkeyService {
    async fn register(&self, accelerator: String) -> NeutronResult<()> {
        let mut registered = self.registered.lock().expect("hotkey lock");
        if registered.contains_key(&accelerator) {
            return err_result(hotkey_taken(&accelerator));
        }
        registered.insert(accelerator, ());
        ok_result(())
    }

    async fn unregister(&self, accelerator: String) -> NeutronResult<()> {
        self.registered
            .lock()
            .expect("hotkey lock")
            .remove(&accelerator);
        ok_result(())
    }
}

// ---------------------------------------------------------------------------
// AutostartService (task 16)
// ---------------------------------------------------------------------------

/// In-memory launch-at-login switch (task 16, CAP-13).
#[derive(Debug, Default)]
pub struct InMemoryAutostartService {
    enabled: Mutex<bool>,
}

#[async_trait]
impl AutostartService for InMemoryAutostartService {
    async fn set_enabled(&self, enabled: bool) -> NeutronResult<()> {
        *self.enabled.lock().expect("autostart lock") = enabled;
        ok_result(())
    }

    async fn is_enabled(&self) -> NeutronResult<bool> {
        ok_result(*self.enabled.lock().expect("autostart lock"))
    }
}

// ---------------------------------------------------------------------------
// SystemOpener (task 16)
// ---------------------------------------------------------------------------

/// Records requested settings panes instead of opening them (task 16, S17).
#[derive(Debug, Default)]
pub struct InMemorySystemOpener {
    opened: Mutex<Vec<SettingsPane>>,
}

impl InMemorySystemOpener {
    /// Test helper: panes requested so far, in order.
    pub fn opened(&self) -> Vec<SettingsPane> {
        self.opened.lock().expect("opener lock").clone()
    }
}

#[async_trait]
impl SystemOpener for InMemorySystemOpener {
    async fn open_settings_pane(&self, pane: SettingsPane) -> NeutronResult<bool> {
        self.opened.lock().expect("opener lock").push(pane);
        ok_result(true)
    }
}

// ---------------------------------------------------------------------------
// PermissionService & AppRestarter (N4 / H20, S17)
// ---------------------------------------------------------------------------

/// In-memory [`PermissionService`]: defaults to `NotApplicable` and lets tests
/// mutate the live status to simulate macOS Accessibility permission changes.
#[derive(Debug)]
pub struct InMemoryPermissionService {
    status: Mutex<AccessibilityStatus>,
    checks: Mutex<usize>,
}

impl Default for InMemoryPermissionService {
    fn default() -> Self {
        Self::with_status(AccessibilityStatus::NotApplicable)
    }
}

impl InMemoryPermissionService {
    pub fn with_status(status: AccessibilityStatus) -> Self {
        Self {
            status: Mutex::new(status),
            checks: Mutex::new(0),
        }
    }

    pub fn set_status(&self, status: AccessibilityStatus) {
        *self.status.lock().expect("permission lock") = status;
    }

    pub fn checks(&self) -> usize {
        *self.checks.lock().expect("permission lock")
    }
}

#[async_trait]
impl PermissionService for InMemoryPermissionService {
    async fn accessibility_status(&self) -> NeutronResult<AccessibilityStatus> {
        *self.checks.lock().expect("permission lock") += 1;
        ok_result(*self.status.lock().expect("permission lock"))
    }
}

/// In-memory [`AppRestarter`]: records restart invocations without exiting the
/// test process, and can be configured to fail for error-path tests.
#[derive(Debug, Default)]
pub struct InMemoryAppRestarter {
    restarts: Mutex<usize>,
    fail_with: Mutex<Option<String>>,
}

impl InMemoryAppRestarter {
    pub fn restarts(&self) -> usize {
        *self.restarts.lock().expect("restarter lock")
    }

    pub fn set_fail(&self, message: Option<String>) {
        *self.fail_with.lock().expect("restarter lock") = message;
    }
}

#[async_trait]
impl AppRestarter for InMemoryAppRestarter {
    async fn restart(&self) -> NeutronResult<()> {
        if let Some(msg) = self.fail_with.lock().expect("restarter lock").clone() {
            return err_result(io_failed("system.restart", msg));
        }
        *self.restarts.lock().expect("restarter lock") += 1;
        ok_result(())
    }
}

// ---------------------------------------------------------------------------
// TrayService
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct InMemoryTrayService {
    tooltip: Mutex<String>,
}

impl InMemoryTrayService {
    /// Test helper: the last tooltip set.
    pub fn tooltip(&self) -> String {
        self.tooltip.lock().expect("tray lock").clone()
    }
}

#[async_trait]
impl TrayService for InMemoryTrayService {
    async fn set_tooltip(&self, text: String) {
        *self.tooltip.lock().expect("tray lock") = text;
    }
}

// ---------------------------------------------------------------------------
// WindowHost
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct InMemoryWindowHost {
    visible: Mutex<HashMap<WindowKind, bool>>,
}

impl InMemoryWindowHost {
    /// Test helper: is the window currently visible?
    pub fn is_visible(&self, window: WindowKind) -> bool {
        *self
            .visible
            .lock()
            .expect("window host lock")
            .get(&window)
            .unwrap_or(&false)
    }
}

#[async_trait]
impl WindowHost for InMemoryWindowHost {
    async fn show(&self, window: WindowKind) {
        self.visible
            .lock()
            .expect("window host lock")
            .insert(window, true);
    }

    async fn hide(&self, window: WindowKind) {
        self.visible
            .lock()
            .expect("window host lock")
            .insert(window, false);
    }
}

// ---------------------------------------------------------------------------
// AppFocus
// ---------------------------------------------------------------------------

/// In-memory [`AppFocus`]: records a synthetic focus snapshot and replays a
/// canned window center. `restore_recorded` flips a flag the suite asserts.
#[derive(Debug, Default)]
pub struct InMemoryAppFocus {
    state: Mutex<InMemoryFocusState>,
}

#[derive(Debug, Default)]
struct InMemoryFocusState {
    recorded: bool,
    restored: bool,
    center: Option<(f64, f64)>,
}

impl InMemoryAppFocus {
    /// Test helper: pretend the focused window is centered here.
    pub fn set_center(&self, center: Option<(f64, f64)>) {
        self.state.lock().expect("focus lock").center = center;
    }

    /// Test helper: was focus restored after a record?
    pub fn restored(&self) -> bool {
        let s = self.state.lock().expect("focus lock");
        s.recorded && s.restored
    }
}

#[async_trait]
impl AppFocus for InMemoryAppFocus {
    async fn record_active(&self) {
        let mut s = self.state.lock().expect("focus lock");
        s.recorded = true;
        s.restored = false;
    }

    async fn restore_recorded(&self) {
        let mut s = self.state.lock().expect("focus lock");
        if s.recorded {
            s.restored = true;
        }
    }

    async fn focus_center(&self) -> Option<(f64, f64)> {
        self.state.lock().expect("focus lock").center
    }
}

// ---------------------------------------------------------------------------
// Event sink (recording, for updater/driver tests)
// ---------------------------------------------------------------------------

/// Recording [`EventSink`]: captures `(event, payload)` pairs for
/// assertions. The production impl wraps Tauri's emitter.
#[derive(Debug, Default)]
pub struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    pub fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().expect("sink lock").clone()
    }

    pub fn event_names(&self) -> Vec<String> {
        self.events().into_iter().map(|(name, _)| name).collect()
    }

    /// Every recorded event must be the wire envelope `{ v, name, at,
    /// payload }` that `parseEvent` on the webview side requires: it throws
    /// on a bare payload and the view silently drops the event.
    pub fn assert_all_enveloped(&self) {
        for (name, wire) in self.events() {
            assert_eq!(
                wire.get("v").and_then(Value::as_u64),
                Some(u64::from(crate::wire::IPC_VERSION)),
                "{name}: missing or wrong envelope version in {wire}"
            );
            assert_eq!(
                wire.get("name").and_then(Value::as_str),
                Some(name.as_str()),
                "{name}: envelope name mismatch in {wire}"
            );
            let at = wire.get("at").and_then(Value::as_str).unwrap_or("");
            assert!(
                chrono::DateTime::parse_from_rfc3339(at).is_ok(),
                "{name}: envelope `at` is not RFC-3339 in {wire}"
            );
            assert!(
                wire.get("payload").is_some(),
                "{name}: no payload in {wire}"
            );
        }
    }
}

#[async_trait]
impl crate::ports::EventSink for RecordingSink {
    async fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .expect("sink lock")
            .push((event.to_string(), payload));
    }
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------

/// Scripted [`Updater`] fake for the contract suite: returns a canned
/// status and records calls. Deep driver behavior (verify-before-stage,
/// leases, rollback) is covered by `UpdateDriver` tests in `suites.rs`,
/// which use the real driver with a [`FakePlatformInstaller`].
#[derive(Debug, Default)]
pub struct InMemoryUpdater {
    available: bool,
    staged: Mutex<bool>,
    leases: BusyLeases,
    calls: Mutex<Vec<String>>,
}

impl InMemoryUpdater {
    pub fn with_available(available: bool) -> Self {
        Self {
            available,
            ..Default::default()
        }
    }

    fn status(&self) -> UpdateStatus {
        UpdateStatus {
            state: if self.available {
                UpdateState::Available
            } else {
                UpdateState::Idle
            },
            current_version: "0.1.0".parse().expect("literal valid"),
            latest_version: self.available.then(|| "0.2.0".to_string()),
            staged_version: None,
            busy_lease_count: self.leases.busy_count() as i64,
            enrich_busy: false,
            rollback_available: false,
            last_check_at: None,
            error: None,
        }
    }
}

#[async_trait]
impl Updater for InMemoryUpdater {
    async fn check(&self) -> NeutronResult<UpdateStatus> {
        self.calls
            .lock()
            .expect("updater lock")
            .push("check".to_string());
        ok_result(self.status())
    }

    async fn download_and_stage(&self) -> NeutronResult<UpdateStatus> {
        *self.staged.lock().expect("updater lock") = true;
        let mut status = self.status();
        status.state = UpdateState::Staged;
        status.staged_version = Some("0.2.0".to_string());
        ok_result(status)
    }

    async fn defer(&self) -> NeutronResult<UpdateStatus> {
        self.calls
            .lock()
            .expect("updater lock")
            .push("defer".to_string());
        ok_result(self.status())
    }

    async fn status(&self) -> NeutronResult<UpdateStatus> {
        ok_result(self.status())
    }

    async fn apply_staged(&self) -> NeutronResult<()> {
        if self.leases.is_busy() {
            return err_result(io_failed("update.apply", "deferred: busy".to_string()));
        }
        if !*self.staged.lock().expect("updater lock") {
            return err_result(io_failed("update.apply", "no staged update".to_string()));
        }
        ok_result(())
    }

    async fn rollback(&self) -> NeutronResult<UpdateStatus> {
        err_result(io_failed("update.rollback", "no backup".to_string()))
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

    async fn acquire_lease(&self, kind: LeaseKind) -> NeutronResult<()> {
        self.leases.acquire(kind);
        ok_result(())
    }

    async fn release_lease(&self, kind: LeaseKind) -> NeutronResult<()> {
        self.leases.release(kind);
        ok_result(())
    }

    async fn uninstall(&self) -> NeutronResult<()> {
        ok_result(())
    }
}

// ---------------------------------------------------------------------------
// Platform installer (fake)
// ---------------------------------------------------------------------------

/// [`PlatformInstaller`] fake: records calls and simulates bundle
/// replacement with plain directory moves inside a temp root, so driver
/// tests exercise the real file choreography without touching the OS.
#[derive(Debug, Default)]
pub struct FakePlatformInstaller {
    pub calls: Mutex<Vec<String>>,
    /// When set, `install_staged` fails with this message.
    pub fail_install: Mutex<Option<String>>,
}

#[async_trait]
impl PlatformInstaller for FakePlatformInstaller {
    async fn install_staged(
        &self,
        staged_artifact: &std::path::Path,
        backup_dir: &std::path::Path,
    ) -> NeutronResult<()> {
        self.calls
            .lock()
            .expect("installer lock")
            .push(format!("install_staged:{}", staged_artifact.display()));
        if let Some(msg) = self.fail_install.lock().expect("installer lock").clone() {
            return err_result(io_failed("update.install", msg));
        }
        // Simulate: "current bundle" marker -> backup dir; staged bytes land
        // in the backup dir's parent as the "installed" artifact.
        let r: Result<(), NeutronError> = (|| {
            std::fs::create_dir_all(backup_dir)
                .map_err(|e| io_failed("update.install", format!("fake backup: {e:?}")))?;
            std::fs::write(backup_dir.join("previous.marker"), b"previous-version")
                .map_err(|e| io_failed("update.install", format!("fake backup: {e:?}")))?;
            let installed = backup_dir
                .parent()
                .unwrap_or(backup_dir)
                .join("installed.bin");
            std::fs::copy(staged_artifact, &installed)
                .map_err(|e| io_failed("update.install", format!("fake install: {e:?}")))?;
            Ok(())
        })();
        match r {
            Ok(()) => ok_result(()),
            Err(e) => err_result(e),
        }
    }

    async fn restart(&self) -> NeutronResult<()> {
        self.calls
            .lock()
            .expect("installer lock")
            .push("restart".to_string());
        // The real restart never returns; the fake records and returns.
        ok_result(())
    }

    async fn restore_backup(&self, backup_dir: &std::path::Path) -> NeutronResult<()> {
        self.calls
            .lock()
            .expect("installer lock")
            .push("restore_backup".to_string());
        if !backup_dir.join("previous.marker").exists() {
            return err_result(io_failed(
                "update.rollback",
                "fake: no backup marker".to_string(),
            ));
        }
        let installed = backup_dir
            .parent()
            .unwrap_or(backup_dir)
            .join("installed.bin");
        match std::fs::write(&installed, b"previous-version") {
            Ok(()) => ok_result(()),
            Err(e) => err_result(io_failed("update.rollback", format!("fake restore: {e:?}"))),
        }
    }

    async fn uninstall(&self) -> NeutronResult<()> {
        self.calls
            .lock()
            .expect("installer lock")
            .push("uninstall".to_string());
        ok_result(())
    }
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
pub struct InMemoryClock;

impl InMemoryClock {
    /// System-clock ISO-8601 without an instance; used by the dispatcher.
    pub fn now() -> String {
        Self.now_iso()
    }
}

impl Clock for InMemoryClock {
    fn now_iso(&self) -> String {
        // UTC ISO-8601 via the system clock, no external crates: epoch
        // seconds plus a days-to-civil-date conversion below.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock before epoch");
        format_epoch_iso(now.as_secs(), now.subsec_millis())
    }
}

/// Convert Unix epoch seconds to a `YYYY-MM-DDTHH:MM:SS.sssZ` string.
/// Days-to-civil-date (Howard Hinnant's algorithm), no dependencies.
fn format_epoch_iso(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    // Civil date from days since 1970-01-01.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year,
        m,
        d,
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60,
        millis
    )
}
