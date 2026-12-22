//! Durable note store (task 8, AD-9).
//!
//! [`SqliteNoteRepo`] implements the [`NoteRepo`](crate::ports::NoteRepo)
//! port on SQLite via rusqlite (bundled build — no system dependency):
//! - `journal_mode=WAL`, `synchronous=FULL`, `foreign_keys=ON`, set and
//!   verified at open. If WAL cannot be engaged the open fails loudly —
//!   the durability contract is not negotiable.
//! - ONE writer connection, owned by the host's single-writer dispatcher
//!   task. The repo holds it behind a `Mutex`; `rusqlite::Connection` is
//!   `Send`, and the dispatcher task is the only thread that touches it,
//!   so there is never lock contention in production.
//! - Every mutation runs in a transaction and the port method returns only
//!   after `commit()` — the durable ack. With `synchronous=FULL`, commit
//!   has fsync'd the WAL: an acknowledged write survives SIGKILL.
//! - FTS5 (`note_fts`) powers search; triggers keep it in sync with `notes`.
//! - Overwrites and deletes record the previous row into `preimages`
//!   (bounded per note) for undo.
//!
//! Schema and migrations live in [`schema`]; the runner in [`migrate`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use async_trait::async_trait;
use rusqlite::{params, Connection, OptionalExtension};

use crate::attachments::{remove_blob_best_effort, resolve_blob_path, write_blob_atomic};
use crate::ports::{
    content_hash_for, err_result, ok_result, AttachmentBlob, AttachmentRecord, AttachmentStore,
    DeletedNoteRecord, NotePage, NoteRecord, NoteRepo, RelatedBlock, RelatedNote, RelationStore,
    RelationSuggestion, SearchHit, SearchPage,
};
use crate::relations::Sigil;
use crate::store::migrate::StoreError;
use crate::store::schema::PROD_MIGRATIONS;
use crate::wire::NeutronResult;

pub mod migrate;
pub mod schema;

/// Columns selected for a full [`NoteRecord`], in mapping order.
const NOTE_COLS: &str =
    "id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash";

const SQL_GET_BY_ID: &str = "SELECT id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash FROM notes WHERE id = ?1";
const SQL_GET_LIVE: &str = "SELECT id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash FROM notes WHERE id = ?1 AND deleted_at IS NULL";

const SQL_LIST_ALL: &str = "SELECT id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash FROM notes WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ?1";
const SQL_LIST_ALL_CURSOR: &str = "SELECT id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash FROM notes WHERE id < ?1 AND deleted_at IS NULL ORDER BY id DESC LIMIT ?2";
const SQL_LIST_TAG: &str = "SELECT n.id, n.rev, n.title, n.body, n.tags, n.meta, n.created_at, n.updated_at, n.legacy_id, n.content_hash FROM notes n JOIN note_tags t ON t.note_id = n.id WHERE t.tag = ?1 AND n.deleted_at IS NULL ORDER BY n.id DESC LIMIT ?2";
const SQL_LIST_TAG_CURSOR: &str = "SELECT n.id, n.rev, n.title, n.body, n.tags, n.meta, n.created_at, n.updated_at, n.legacy_id, n.content_hash FROM notes n JOIN note_tags t ON t.note_id = n.id WHERE t.tag = ?1 AND n.id < ?2 AND n.deleted_at IS NULL ORDER BY n.id DESC LIMIT ?3";
const SQL_LIST_WITH_ACTIONS: &str = "SELECT id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash FROM notes WHERE deleted_at IS NULL AND has_actions = 1 ORDER BY id DESC";

const SQL_COUNT_ALL: &str = "SELECT (SELECT count(*) FROM notes) - (SELECT count(*) FROM notes WHERE deleted_at IS NOT NULL)";
const SQL_COUNT_TAG: &str = "SELECT count(*) FROM notes n JOIN note_tags t ON t.note_id = n.id WHERE t.tag = ?1 AND n.deleted_at IS NULL";

const SQL_SEARCH_FIRST_PAGE: &str = "WITH matched AS (
    SELECT n.id AS id, bm25(note_fts) AS rank
    FROM note_fts
    JOIN notes n ON n.rowid = note_fts.rowid
    WHERE note_fts MATCH ?1 AND n.deleted_at IS NULL
)
SELECT id, rank, COUNT(*) OVER() AS total
FROM matched
ORDER BY rank, id
LIMIT ?2";

const SQL_SEARCH_CURSOR: &str = "WITH matched AS (
    SELECT n.id AS id, bm25(note_fts) AS rank
    FROM note_fts
    JOIN notes n ON n.rowid = note_fts.rowid
    WHERE note_fts MATCH ?1 AND n.deleted_at IS NULL
),
counted AS (
    SELECT id, rank, COUNT(*) OVER() AS total
    FROM matched
)
SELECT id, rank, total
FROM counted
WHERE rank > ?2 OR (rank = ?2 AND id > ?3)
ORDER BY rank, id
LIMIT ?4";

const SQL_SEARCH_COUNT: &str = "SELECT count(*) FROM note_fts JOIN notes n ON n.rowid = note_fts.rowid WHERE note_fts MATCH ?1 AND n.deleted_at IS NULL";

const SQL_UPSERT_NOTE: &str = "INSERT INTO notes (id, rev, title, body, tags, meta, created_at, updated_at, legacy_id, content_hash, has_actions)
 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
 ON CONFLICT (id) DO UPDATE SET
    rev = excluded.rev, title = excluded.title, body = excluded.body,
    tags = excluded.tags, meta = excluded.meta, updated_at = excluded.updated_at,
    legacy_id = excluded.legacy_id, content_hash = excluded.content_hash,
    has_actions = excluded.has_actions, deleted_at = NULL";

const SQL_CLEAR_DELETED_LEGACY_ID: &str =
    "UPDATE notes SET legacy_id = NULL WHERE legacy_id = ?1 AND id != ?2 AND deleted_at IS NOT NULL";
const SQL_DELETE_NOTE_TAGS: &str = "DELETE FROM note_tags WHERE note_id = ?1";
const SQL_INSERT_NOTE_TAG: &str = "INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?1, ?2)";
// Wave 4A (v10): body-derived relations, refreshed by `save_note_in`.
const SQL_DELETE_RELATIONS: &str = "DELETE FROM relations WHERE source_note_id = ?1";
const SQL_INSERT_RELATION: &str = "INSERT INTO relations (id, source_note_id, target_kind, target_key, relation_type, scope, block_index, block_snippet, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)";
/// Live notes whose title could answer to an `@handle` (ASCII-insensitive
/// `LIKE` prefilter; `relations::handle_of` decides).
const SQL_HANDLE_CANDIDATES: &str = "SELECT id, title FROM notes WHERE deleted_at IS NULL AND id != ?1 AND title LIKE ?2 ORDER BY updated_at DESC LIMIT 50";
const SQL_SUGGEST_TAGS: &str = "SELECT t.tag, count(*) FROM note_tags t JOIN notes n ON n.id = t.note_id WHERE n.deleted_at IS NULL AND t.tag LIKE ?1 ESCAPE '\\' GROUP BY t.tag ORDER BY count(*) DESC, t.tag LIMIT ?2";
const SQL_SUGGEST_PEOPLE: &str = "SELECT r.target_key, count(DISTINCT r.source_note_id) FROM relations r JOIN notes n ON n.id = r.source_note_id WHERE n.deleted_at IS NULL AND r.target_kind = 'person' AND r.target_key LIKE ?1 ESCAPE '\\' GROUP BY r.target_key ORDER BY 2 DESC, r.target_key LIMIT ?2";
/// `?1` is a loose pattern (`loose_pattern`): `relations::note_matches` decides.
const SQL_SUGGEST_NOTES: &str = "SELECT id, title FROM notes WHERE deleted_at IS NULL AND title LIKE ?1 ORDER BY updated_at DESC LIMIT ?2";
const SQL_TAGGED_NOTES: &str = "SELECT DISTINCT n.id, n.title, n.updated_at FROM note_tags t JOIN notes n ON n.id = t.note_id WHERE n.deleted_at IS NULL AND t.tag = ?1 COLLATE NOCASE ORDER BY n.updated_at DESC LIMIT 200";
const SQL_RELATED_NOTES: &str = "SELECT DISTINCT n.id, n.title, n.updated_at FROM relations r JOIN notes n ON n.id = r.source_note_id WHERE n.deleted_at IS NULL AND r.target_kind = ?1 AND r.target_key = ?2 ORDER BY n.updated_at DESC LIMIT 200";
const SQL_RELATED_BLOCKS: &str = "SELECT r.source_note_id, n.title, r.block_index, r.block_snippet FROM relations r JOIN notes n ON n.id = r.source_note_id WHERE n.deleted_at IS NULL AND r.target_kind = ?1 AND r.target_key = ?2 AND r.scope = 'block' ORDER BY n.updated_at DESC, r.source_note_id, r.block_index LIMIT 500";
const SQL_BUMP_CAPTURES: &str =
    "UPDATE counters SET value = value + 1 WHERE name = 'captures' RETURNING value";

/// What saving `new` over `old` adds to the companion's lifetime counters, as
/// `(notes, actions_done)`. A note counts once, on its first save, blank and imported
/// ones too (the spec: no anti-cheat); autosaves never count again. An action counts
/// each time it turns done, and switching it off never subtracts. Actions are read the
/// way the Actions list reads them (`parse_meta_actions`).
pub(crate) fn counter_bumps(old: Option<&NoteRecord>, new: &NoteRecord) -> (i64, i64) {
    let notes = i64::from(old.is_none());
    let was_done: std::collections::HashSet<String> = old
        .map(|o| {
            crate::actions::parse_meta_actions(&o.meta)
                .into_iter()
                .filter(|a| a.done)
                .map(|a| a.id)
                .collect()
        })
        .unwrap_or_default();
    let actions = crate::actions::parse_meta_actions(&new.meta)
        .iter()
        .filter(|a| a.done && !was_done.contains(&a.id))
        .count();
    (notes, i64::try_from(actions).unwrap_or(i64::MAX))
}

fn bump_counter(tx: &rusqlite::Transaction, name: &str, by: i64) -> Result<(), StoreError> {
    if by > 0 {
        tx.prepare_cached("UPDATE counters SET value = value + ?1 WHERE name = ?2")?
            .execute(params![by, name])?;
    }
    Ok(())
}

/// Seeds the companion's lifetime counters from what the store already holds:
/// `notes` is the larger of the capture counter and every stored note (trashed
/// ones too: deleting never costs); `actions_done` is the actions marked done now
/// (same rule as `parse_meta_actions`: an object with text). It fills only missing
/// rows, with no schema version bump, so older builds still open this store. The
/// nested CASEs keep JSON functions away from text that isn't JSON: SQLite doesn't
/// promise to short-circuit AND, and an error here would fail the open.
const SQL_SEED_COUNTERS: &str = r#"
INSERT OR IGNORE INTO counters (name, value) VALUES ('notes', max(
    coalesce((SELECT value FROM counters WHERE name = 'captures'), 0),
    (SELECT count(*) FROM notes)));
INSERT OR IGNORE INTO counters (name, value)
    SELECT 'actions_done', count(*) FROM notes,
        json_each(CASE WHEN json_valid(notes.meta) THEN
            CASE WHEN json_type(notes.meta, '$.actions') = 'array' THEN json_extract(notes.meta, '$.actions') END
        END) AS a
    WHERE CASE WHEN a.type = 'object' THEN
        json_extract(a.value, '$.done') = 1
        AND trim(coalesce(json_extract(a.value, '$.text'), '')) <> ''
    END;
"#;

fn seed_counters(conn: &Connection) -> Result<(), StoreError> {
    // Every open after the first: skip the scan (it reads every note's meta).
    let seeded: i64 = conn.query_row(
        "SELECT count(*) FROM counters WHERE name IN ('notes', 'actions_done')",
        [],
        |r| r.get(0),
    )?;
    if seeded < 2 {
        conn.execute_batch(SQL_SEED_COUNTERS)?;
    }
    Ok(())
}

/// True when `meta.actions` is a non-empty JSON array.
fn meta_has_actions(meta: &serde_json::Map<String, serde_json::Value>) -> bool {
    meta.get("actions")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| !arr.is_empty())
}

fn row_to_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteRecord> {
    let tags_text: String = row.get(4)?;
    let meta_text: String = row.get(5)?;
    let tags: Vec<String> = serde_json::from_str(&tags_text).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let meta: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&meta_text)
        .map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(e))
        })?;
    Ok(NoteRecord {
        id: row.get(0)?,
        rev: row.get(1)?,
        title: row.get(2)?,
        body: row.get(3)?,
        tags,
        meta,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        legacy_id: row.get(8)?,
        content_hash: row.get(9)?,
    })
}

/// The row as stored, deleted or not. The write path and the carry-over's
/// legacy lookup use it; everything a user can reach goes through [`get_live`].
fn get_by_id(conn: &Connection, id: &str) -> Result<Option<NoteRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(SQL_GET_BY_ID)?;
    Ok(stmt.query_row(params![id], row_to_record).optional()?)
}

/// The note, unless it is deleted (H17): a deleted note reads as gone.
fn get_live(conn: &Connection, id: &str) -> Result<Option<NoteRecord>, StoreError> {
    let mut stmt = conn.prepare_cached(SQL_GET_LIVE)?;
    Ok(stmt.query_row(params![id], row_to_record).optional()?)
}

/// Hard-purge the notes deleted before `cutoff` (H17) inside an open
/// transaction, with what hangs off them. Returns how many notes went and
/// the `rel_path`s of cascaded attachments to unlink after commit.
fn purge_trash_in(
    tx: &rusqlite::Transaction<'_>,
    cutoff: &str,
) -> Result<(usize, Vec<String>), StoreError> {
    let mut rel_paths = Vec::new();
    {
        let mut stmt = tx.prepare(
            "SELECT a.rel_path FROM attachments a
             JOIN notes n ON n.id = a.note_id
             WHERE n.deleted_at IS NOT NULL AND n.deleted_at < ?1",
        )?;
        let rows = stmt.query_map(params![cutoff], |row| row.get::<_, String>(0))?;
        for row in rows {
            rel_paths.push(row?);
        }
    }
    tx.execute(
        "DELETE FROM preimages WHERE note_id IN
         (SELECT id FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1)",
        params![cutoff],
    )?;
    // note_tags, proposals, and attachments cascade; the FTS delete trigger fires per row.
    let purged = tx.execute(
        "DELETE FROM notes WHERE deleted_at IS NOT NULL AND deleted_at < ?1",
        params![cutoff],
    )?;
    Ok((purged, rel_paths))
}

/// Durable [`NoteRepo`] on a single SQLite connection.
pub struct SqliteNoteRepo {
    conn: Mutex<Connection>,
    /// Local blob directory (`<app_data>/blobs`) for file-backed stores.
    /// `None` only for `:memory:` unit-test stores, which keep bytes in `mem_blobs`.
    blobs_dir: Option<PathBuf>,
    mem_blobs: Mutex<HashMap<String, Vec<u8>>>,
}

impl SqliteNoteRepo {
    /// Open (creating) the store at `path`: set durability pragmas,
    /// verify WAL engaged, run forward-only migrations. Trash purging is
    /// deferred to [`NoteRepo::purge_trash`] so cold-start open stays fast.
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        let mut conn = Connection::open(path).map_err(|e| {
            StoreError::new("store.open", format!("cannot open {}: {e}", path.display()))
        })?;
        Self::configure(&conn)?;
        migrate::migrate(&mut conn, PROD_MIGRATIONS)?;
        seed_counters(&conn)?;
        let blobs_dir = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."))
            .join("blobs");
        Ok(Self {
            conn: Mutex::new(conn),
            blobs_dir: Some(blobs_dir),
            mem_blobs: Mutex::new(HashMap::new()),
        })
    }

    /// In-memory store for unit tests (WAL is meaningless on `:memory:`,
    /// so the pragma check is skipped; migrations still run).
    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, StoreError> {
        let mut conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;
             PRAGMA temp_store=MEMORY;
             PRAGMA cache_size=-16000;",
        )?;
        conn.set_prepared_statement_cache_capacity(64);
        migrate::migrate(&mut conn, PROD_MIGRATIONS)?;
        seed_counters(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
            blobs_dir: None,
            mem_blobs: Mutex::new(HashMap::new()),
        })
    }

    fn cleanup_blobs(&self, rel_paths: &[String]) {
        if rel_paths.is_empty() {
            return;
        }
        if let Some(ref dir) = self.blobs_dir {
            for rel in rel_paths {
                remove_blob_best_effort(dir, rel);
            }
        } else if let Ok(mut blobs) = self.mem_blobs.lock() {
            for rel in rel_paths {
                blobs.remove(rel);
            }
        }
    }

    /// Isolated file-backed store in a fresh temp dir (integration tests,
    /// kill harness, benches). The dir is removed when the guard drops.
    pub fn open_temp() -> Result<TempStore, StoreError> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "neutron-store-test-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        // A folder an older run left under this name is stale.
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| {
            StoreError::new(
                "store.open",
                format!("cannot create {}: {e}", dir.display()),
            )
        })?;
        let repo = Self::open(&dir.join("neutron.db"))?;
        Ok(TempStore { repo, dir })
    }

    fn configure(conn: &Connection) -> Result<(), StoreError> {
        let journal_mode: String =
            conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
        if journal_mode.to_lowercase() != "wal" {
            return Err(StoreError::new(
                "store.open",
                format!("WAL journal mode not engaged (got '{journal_mode}') — refusing to open without the durability contract"),
            ));
        }
        conn.execute_batch(
            "PRAGMA synchronous=FULL;
             PRAGMA foreign_keys=ON;
             PRAGMA busy_timeout=5000;
             PRAGMA temp_store=MEMORY;
             PRAGMA cache_size=-16000;",
        )?;
        let synchronous: i64 = conn.query_row("PRAGMA synchronous", [], |row| row.get(0))?;
        if synchronous != 2 {
            return Err(StoreError::new(
                "store.open",
                format!("synchronous=FULL not engaged (got {synchronous})"),
            ));
        }
        conn.set_prepared_statement_cache_capacity(64);
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, StoreError> {
        self.conn
            .lock()
            .map_err(|e| StoreError::new("store.lock", format!("connection mutex poisoned: {e}")))
    }

    /// `PRAGMA integrity_check` — the kill test asserts this is `ok`.
    pub fn integrity_check(&self) -> Result<String, StoreError> {
        let conn = self.lock()?;
        Ok(conn.query_row("PRAGMA integrity_check", [], |row| row.get(0))?)
    }

    /// Current schema version (migrations table).
    pub fn schema_version(&self) -> Result<u32, StoreError> {
        let conn = self.lock()?;
        migrate::current_version(&conn)
    }

    /// Save a note; with `capture`, also bump the lifetime capture counter
    /// (H16) in the same transaction and return its new value (else 0).
    fn save_inner(
        &self,
        note: &NoteRecord,
        capture: bool,
    ) -> Result<(NoteRecord, i64), StoreError> {
        if note.id.is_empty() {
            return Err(StoreError::new("note.save", "note id must not be empty"));
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let saved = save_note_in(&tx, note)?;
        let number = if capture {
            let mut stmt = tx.prepare_cached(SQL_BUMP_CAPTURES)?;
            stmt.query_row([], |row| row.get(0))?
        } else {
            0
        };
        tx.commit()?;
        Ok((saved, number))
    }

    fn save_batch_inner(&self, notes: Vec<NoteRecord>) -> Result<Vec<NoteRecord>, StoreError> {
        if notes.is_empty() {
            return Ok(Vec::new());
        }
        for note in &notes {
            if note.id.is_empty() {
                return Err(StoreError::new("note.save", "note id must not be empty"));
            }
        }
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let mut saved = Vec::with_capacity(notes.len());
        for note in &notes {
            saved.push(save_note_in(&tx, note)?);
        }
        // An import can `@mention` a note that comes later in the same batch:
        // relink mentions once every title is in, so order never matters.
        if saved.len() > 1 {
            for note in saved.iter().filter(|n| n.body.contains('@')) {
                refresh_relations_in(&tx, &note.id, &note.body, &note.updated_at)?;
            }
        }
        tx.commit()?;
        Ok(saved)
    }

    fn list_inner(
        &self,
        cursor: Option<&str>,
        limit: usize,
        tag: Option<&str>,
    ) -> Result<NotePage, StoreError> {
        let limit = limit.clamp(1, 500);
        let fetch = limit + 1;
        let conn = self.lock()?;
        let mut notes = Vec::with_capacity(fetch);
        if let Some(tag) = tag {
            let mut stmt = conn.prepare_cached(if cursor.is_some() {
                SQL_LIST_TAG_CURSOR
            } else {
                SQL_LIST_TAG
            })?;
            let rows = match cursor {
                Some(c) => stmt.query_map(params![tag, c, fetch], row_to_record)?,
                None => stmt.query_map(params![tag, fetch], row_to_record)?,
            };
            for row in rows {
                notes.push(row?);
            }
        } else {
            let mut stmt = conn.prepare_cached(if cursor.is_some() {
                SQL_LIST_ALL_CURSOR
            } else {
                SQL_LIST_ALL
            })?;
            let rows = match cursor {
                Some(c) => stmt.query_map(params![c, fetch], row_to_record)?,
                None => stmt.query_map(params![fetch], row_to_record)?,
            };
            for row in rows {
                notes.push(row?);
            }
        }
        let next_cursor = if notes.len() > limit {
            notes.get(limit - 1).map(|n| n.id.clone())
        } else {
            None
        };
        notes.truncate(limit);
        Ok(NotePage { notes, next_cursor })
    }

    /// Build a safe FTS5 MATCH expression: each whitespace token becomes a
    /// quoted phrase (implicit AND). Returns the expression plus the raw
    /// tokens (for snippet building), or `None` for an empty query.
    fn match_parts(query: &str) -> Option<(String, Vec<String>)> {
        let raw: Vec<String> = query.split_whitespace().map(str::to_string).collect();
        if raw.is_empty() {
            return None;
        }
        let expr = raw
            .iter()
            .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" ");
        Some((expr, raw))
    }

    /// Plain-text snippet: up to 24 whitespace-separated tokens centered on
    /// the first case-insensitive match of any query token, with ellipsis
    /// marks when truncated. Built in Rust so search pays for snippets only
    /// on the returned page — FTS5's `snippet()` would run on every matched
    /// row before `LIMIT` and dominates latency at 100k notes.
    fn make_snippet(title: &str, body: &str, tokens: &[String]) -> String {
        const WINDOW: usize = 24;
        let words: Vec<&str> = title
            .split_whitespace()
            .chain(body.split_whitespace())
            .collect();
        if words.is_empty() {
            return String::new();
        }
        let lowered: Vec<String> = tokens
            .iter()
            .filter(|t| !t.is_empty())
            .map(|t| t.to_lowercase())
            .collect();
        let mut hit_idx = 0;
        if !lowered.is_empty() {
            let mut scratch = String::new();
            'outer: for (i, w) in words.iter().enumerate() {
                if w.is_ascii() {
                    for t in &lowered {
                        if t.is_ascii() && contains_ascii_ignore_case(w.as_bytes(), t.as_bytes()) {
                            hit_idx = i;
                            break 'outer;
                        }
                    }
                } else {
                    scratch.clear();
                    for ch in w.chars() {
                        for lc in ch.to_lowercase() {
                            scratch.push(lc);
                        }
                    }
                    if lowered.iter().any(|t| scratch.contains(t.as_str())) {
                        hit_idx = i;
                        break;
                    }
                }
            }
        }
        let end = (hit_idx + 16).min(words.len());
        let start = end.saturating_sub(WINDOW);
        let mut s = String::new();
        if start > 0 {
            s.push('…');
        }
        for (idx, w) in words[start..end].iter().enumerate() {
            if idx > 0 {
                s.push(' ');
            }
            s.push_str(w);
        }
        if end < words.len() {
            s.push('…');
        }
        s
    }

    fn search_inner(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SearchPage, StoreError> {
        let Some((m, tokens)) = Self::match_parts(query) else {
            return Ok(SearchPage {
                hits: vec![],
                next_cursor: None,
                total: 0,
            });
        };
        self.search_fts(&m, &tokens, cursor, limit)
    }

    fn search_fts(
        &self,
        match_expr: &str,
        tokens: &[String],
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<SearchPage, StoreError> {
        let limit = limit.clamp(1, 500);
        let fetch = limit + 1;
        // Keyset cursor: "rank:id" from the previous page (opaque to callers).
        let parsed_cursor: Option<(f64, &str)> = cursor.and_then(|c| {
            let (r, id) = c.split_once(':')?;
            let rank = r.parse::<f64>().ok()?;
            Some((rank, id))
        });
        let conn = self.lock()?;
        // Phase 1: single FTS5 scan with bm25() computed once per matched row
        // and total count carried by COUNT(*) OVER() so we avoid a second full
        // FTS5 scan and 3x bm25() evaluation.
        let mut ranked: Vec<(String, f64)> = Vec::with_capacity(fetch);
        let mut total: i64 = 0;
        if let Some((rank_after, id_after)) = parsed_cursor {
            let mut stmt = conn.prepare_cached(SQL_SEARCH_CURSOR)?;
            let rows = stmt.query_map(params![match_expr, rank_after, id_after, fetch], |row| {
                let id: String = row.get(0)?;
                let rank: f64 = row.get(1)?;
                let row_total: i64 = row.get(2)?;
                Ok((id, rank, row_total))
            })?;
            for row in rows {
                let (id, rank, row_total) = row?;
                total = row_total;
                ranked.push((id, rank));
            }
            drop(stmt);
            // If an explicit cursor landed past the final hit, keep `total`
            // accurate for the query as a whole.
            if ranked.is_empty() {
                let mut count_stmt = conn.prepare_cached(SQL_SEARCH_COUNT)?;
                total = count_stmt.query_row(params![match_expr], |r| r.get(0))?;
            }
        } else {
            let mut stmt = conn.prepare_cached(SQL_SEARCH_FIRST_PAGE)?;
            let rows = stmt.query_map(params![match_expr, fetch], |row| {
                let id: String = row.get(0)?;
                let rank: f64 = row.get(1)?;
                let row_total: i64 = row.get(2)?;
                Ok((id, rank, row_total))
            })?;
            for row in rows {
                let (id, rank, row_total) = row?;
                total = row_total;
                ranked.push((id, rank));
            }
        }

        let next_cursor = if ranked.len() > limit {
            let (ref id, rank) = ranked[limit - 1];
            Some(format!("{rank}:{id}"))
        } else {
            None
        };
        ranked.truncate(limit);

        if ranked.is_empty() {
            return Ok(SearchPage {
                hits: vec![],
                next_cursor,
                total,
            });
        }

        // Phase 2: batch-load full rows for the returned page in a single query
        // instead of N+1 point lookups, then reassemble in ranked order.
        let mut by_id: HashMap<String, NoteRecord> = HashMap::with_capacity(ranked.len());
        {
            let placeholders = (1..=ranked.len())
                .map(|i| format!("?{i}"))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!("SELECT {NOTE_COLS} FROM notes WHERE id IN ({placeholders})");
            let mut stmt = conn.prepare(&sql)?;
            let id_params: Vec<&dyn rusqlite::ToSql> = ranked
                .iter()
                .map(|(id, _)| id as &dyn rusqlite::ToSql)
                .collect();
            let rows = stmt.query_map(id_params.as_slice(), row_to_record)?;
            for row in rows {
                let note = row?;
                by_id.insert(note.id.clone(), note);
            }
        }

        let mut hits = Vec::with_capacity(ranked.len());
        for (id, rank) in &ranked {
            if let Some(note) = by_id.remove(id) {
                let snippet = Self::make_snippet(&note.title, &note.body, tokens);
                hits.push(SearchHit {
                    note,
                    score: *rank,
                    snippet,
                });
            }
        }
        Ok(SearchPage {
            hits,
            next_cursor,
            total,
        })
    }
}

/// Zero-allocation ASCII case-insensitive substring check where `needle_lower`
/// is already ASCII lowercase.
fn contains_ascii_ignore_case(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if needle_lower.is_empty() {
        return true;
    }
    if needle_lower.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle_lower.len()).any(|win| {
        win.iter()
            .zip(needle_lower.iter())
            .all(|(&h, &n)| h.to_ascii_lowercase() == n)
    })
}

/// Write a note inside an existing transaction: record the preimage of the
/// overwritten row, upsert the note, and refresh the tag index. Returns the
/// persisted [`NoteRecord`] (with computed `content_hash` and preserved
/// `created_at` on overwrite) so callers avoid redundant post-write read-backs.
/// The caller owns commit/rollback.
fn save_note_in(tx: &rusqlite::Transaction, note: &NoteRecord) -> Result<NoteRecord, StoreError> {
    let old = get_by_id(tx, &note.id)?;
    let preserved_created_at = if let Some(ref old) = old {
        record_preimage(tx, old)?;
        Some(old.created_at.clone())
    } else {
        None
    };
    let (notes_bump, actions_bump) = counter_bumps(old.as_ref(), note);
    if let Some(ref legacy_id) = note.legacy_id {
        let mut stmt = tx.prepare_cached(SQL_CLEAR_DELETED_LEGACY_ID)?;
        stmt.execute(params![legacy_id, note.id])?;
    }
    let hash = content_hash_for(&note.title, &note.body, &note.tags);
    let tags_json = serde_json::to_string(&note.tags).expect("tags serialize");
    let meta_json = serde_json::to_string(&note.meta).expect("meta serialize");
    let has_actions = i64::from(meta_has_actions(&note.meta));
    {
        let mut stmt = tx.prepare_cached(SQL_UPSERT_NOTE)?;
        stmt.execute(params![
            note.id,
            note.rev,
            note.title,
            note.body,
            tags_json,
            meta_json,
            note.created_at,
            note.updated_at,
            note.legacy_id,
            hash,
            has_actions,
        ])?;
    }
    {
        let mut del_stmt = tx.prepare_cached(SQL_DELETE_NOTE_TAGS)?;
        del_stmt.execute(params![note.id])?;
    }
    if !note.tags.is_empty() {
        let mut ins_stmt = tx.prepare_cached(SQL_INSERT_NOTE_TAG)?;
        for tag in &note.tags {
            ins_stmt.execute(params![note.id, tag])?;
        }
    }
    refresh_relations_in(tx, &note.id, &note.body, &note.updated_at)?;
    bump_counter(tx, "notes", notes_bump)?;
    bump_counter(tx, "actions_done", actions_bump)?;
    Ok(NoteRecord {
        id: note.id.clone(),
        rev: note.rev,
        title: note.title.clone(),
        body: note.body.clone(),
        tags: note.tags.clone(),
        meta: note.meta.clone(),
        created_at: preserved_created_at.unwrap_or_else(|| note.created_at.clone()),
        updated_at: note.updated_at.clone(),
        legacy_id: note.legacy_id.clone(),
        content_hash: hash,
    })
}

/// Re-derive a note's `relations` rows from its body and add its body
/// `#tags` to `note_tags` (Wave 4A, v10). Runs inside the note's own save
/// transaction, so the index can never disagree with the text.
///
/// `#tag` is a `project` tag. `@handle` links to the live note whose title
/// answers to it (`relations::handle_of`), else it mentions a `person`.
/// Items (bullets and tasks) are `block` scope with their line and a clean
/// snippet; anything else is `note` scope (line kept for jump-to).
fn refresh_relations_in(
    tx: &rusqlite::Transaction,
    note_id: &str,
    body: &str,
    at: &str,
) -> Result<(), StoreError> {
    tx.prepare_cached(SQL_DELETE_RELATIONS)?
        .execute(params![note_id])?;
    let refs = crate::relations::parse_body(body);
    if refs.is_empty() {
        return Ok(());
    }
    let mut insert = tx.prepare_cached(SQL_INSERT_RELATION)?;
    let mut tag = tx.prepare_cached(SQL_INSERT_NOTE_TAG)?;
    let mut handles: HashMap<String, Option<String>> = HashMap::new();
    for r in refs {
        let (kind, key, relation) = match r.sigil {
            Sigil::Tag => {
                tag.execute(params![note_id, r.key])?;
                ("project", r.key, "tag")
            }
            Sigil::Mention => {
                let target = match handles.get(&r.key) {
                    Some(t) => t.clone(),
                    None => {
                        let t = note_for_handle(tx, note_id, &r.key)?;
                        handles.insert(r.key.clone(), t.clone());
                        t
                    }
                };
                match target {
                    Some(id) => ("note", id, "link"),
                    None => ("person", r.key, "mention"),
                }
            }
        };
        insert.execute(params![
            new_ulid(),
            note_id,
            kind,
            key,
            relation,
            if r.in_item { "block" } else { "note" },
            i64::try_from(r.line).unwrap_or(i64::MAX),
            r.snippet,
            at,
        ])?;
    }
    Ok(())
}

/// The live note (not `self_id`) whose title answers to `handle`, newest first.
fn note_for_handle(
    tx: &rusqlite::Transaction,
    self_id: &str,
    handle: &str,
) -> Result<Option<String>, StoreError> {
    let pattern: String = handle
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '%' })
        .collect();
    let mut stmt = tx.prepare_cached(SQL_HANDLE_CANDIDATES)?;
    let rows = stmt.query_map(params![self_id, pattern], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (id, title) = row?;
        if crate::relations::handle_of(&title) == handle {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Migration v10's backfill: index every note already in the store.
fn backfill_relations(tx: &rusqlite::Transaction<'_>) -> Result<(), StoreError> {
    let notes: Vec<(String, String, String)> = {
        let mut stmt = tx.prepare("SELECT id, body, updated_at FROM notes")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        rows.collect::<Result<_, _>>()?
    };
    for (id, body, at) in notes {
        refresh_relations_in(tx, &id, &body, &at)?;
    }
    Ok(())
}

fn record_preimage(conn: &Connection, old: &NoteRecord) -> Result<(), StoreError> {
    let snapshot = serde_json::to_string(old).expect("note snapshot serializes");
    {
        let mut ins = conn.prepare_cached(
            "INSERT OR REPLACE INTO preimages (note_id, rev, snapshot, created_at)
             VALUES (?1, ?2, ?3, ?4)",
        )?;
        ins.execute(params![old.id, old.rev, snapshot, migrate::now_iso()])?;
    }
    {
        let mut prune = conn.prepare_cached(
            "DELETE FROM preimages WHERE note_id = ?1 AND rev NOT IN
             (SELECT rev FROM preimages WHERE note_id = ?1 ORDER BY rev DESC LIMIT ?2)",
        )?;
        prune.execute(params![old.id, schema::PREIMAGE_DEPTH])?;
    }
    Ok(())
}

/// File-backed store plus the temp dir it lives in; the dir is removed on
/// drop. Used by integration tests, the kill harness, and benches.
pub struct TempStore {
    pub repo: SqliteNoteRepo,
    dir: PathBuf,
}

impl TempStore {
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for TempStore {
    fn drop(&mut self) {
        // Close the database before deleting its folder: Windows won't delete
        // an open file, and a folder left behind was reopened by a later run
        // the OS gave the same process id (flaky attachment tests).
        if let (Ok(blank), Ok(mut conn)) = (Connection::open_in_memory(), self.repo.conn.lock()) {
            drop(std::mem::replace(&mut *conn, blank));
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Map a store `Result` onto the wire [`NeutronResult`], rewriting the
/// internal `store.*` op onto the domain op the caller sees.
fn to_result<T>(r: Result<T, StoreError>, domain_op: &'static str) -> NeutronResult<T> {
    match r {
        Ok(v) => ok_result(v),
        Err(e) => {
            let mut err = e.neutron_error();
            if let crate::contracts_gen::NeutronError::IoFailedError(ref mut inner) = err {
                inner.op = domain_op.to_string();
            }
            err_result(err)
        }
    }
}

#[async_trait]
impl NoteRepo for SqliteNoteRepo {
    async fn save(&self, note: NoteRecord) -> NeutronResult<NoteRecord> {
        // Runs on the dispatcher task (the single writer): no
        // spawn_blocking — the connection must stay on this thread.
        to_result(self.save_inner(&note, false).map(|(n, _)| n), "note.save")
    }

    async fn save_capture(&self, note: NoteRecord) -> NeutronResult<(NoteRecord, i64)> {
        to_result(self.save_inner(&note, true), "capture.save")
    }

    async fn load(&self, id: &str) -> NeutronResult<Option<NoteRecord>> {
        let conn = match self.lock() {
            Ok(c) => c,
            Err(e) => return err_result(e.neutron_error()),
        };
        match get_live(&conn, id) {
            Ok(v) => ok_result(v),
            Err(e) => err_result(e.neutron_error()),
        }
    }

    async fn delete(&self, id: &str) -> NeutronResult<bool> {
        // Hard delete (AUDIT-29): permanently remove the note and its orphan
        // preimages in a single transaction; note_tags, proposals, and
        // attachments cascade and the FTS delete trigger clears note_fts.
        // Orphan blob files are unlinked after commit.
        let r: Result<(bool, Vec<String>), StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let mut rel_paths = Vec::new();
            {
                let mut stmt = tx.prepare("SELECT rel_path FROM attachments WHERE note_id = ?1")?;
                let rows = stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
                for row in rows {
                    rel_paths.push(row?);
                }
            }
            tx.execute("DELETE FROM preimages WHERE note_id = ?1", params![id])?;
            let deleted = tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
            tx.commit()?;
            Ok((deleted > 0, rel_paths))
        })();
        match r {
            Ok((deleted, rel_paths)) => {
                if deleted {
                    self.cleanup_blobs(&rel_paths);
                }
                ok_result(deleted)
            }
            Err(e) => to_result(Err(e), "note.delete"),
        }
    }

    async fn soft_delete(&self, id: &str, now: &str) -> NeutronResult<bool> {
        let r: Result<bool, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(
                "UPDATE notes SET deleted_at = ?2 WHERE id = ?1 AND deleted_at IS NULL",
            )?;
            let marked = stmt.execute(params![id, now])?;
            Ok(marked > 0)
        })();
        to_result(r, "note.delete")
    }

    async fn restore(&self, id: &str) -> NeutronResult<bool> {
        let r: Result<bool, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(
                "UPDATE notes SET deleted_at = NULL WHERE id = ?1 AND deleted_at IS NOT NULL",
            )?;
            let cleared = stmt.execute(params![id])?;
            Ok(cleared > 0)
        })();
        to_result(r, "note.restore")
    }

    async fn list_deleted(&self) -> NeutronResult<Vec<DeletedNoteRecord>> {
        let r: Result<Vec<DeletedNoteRecord>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(
                "SELECT id, title, body, deleted_at FROM notes
                 WHERE deleted_at IS NOT NULL
                 ORDER BY deleted_at DESC, id DESC",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(DeletedNoteRecord {
                    id: row.get(0)?,
                    title: row.get(1)?,
                    body: row.get(2)?,
                    deleted_at: row.get(3)?,
                })
            })?;
            let mut notes = Vec::new();
            for row in rows {
                notes.push(row?);
            }
            Ok(notes)
        })();
        to_result(r, "note.list_deleted")
    }

    async fn purge_deleted(&self, id: &str) -> NeutronResult<bool> {
        let r: Result<(bool, Vec<String>), StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let mut rel_paths = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT a.rel_path FROM attachments a
                     JOIN notes n ON n.id = a.note_id
                     WHERE n.id = ?1 AND n.deleted_at IS NOT NULL",
                )?;
                let rows = stmt.query_map(params![id], |row| row.get::<_, String>(0))?;
                for row in rows {
                    rel_paths.push(row?);
                }
            }
            tx.execute(
                "DELETE FROM preimages WHERE note_id = ?1 AND EXISTS (
                     SELECT 1 FROM notes WHERE id = ?1 AND deleted_at IS NOT NULL
                 )",
                params![id],
            )?;
            // note_tags, proposals, and attachments cascade; the FTS delete trigger fires on notes.
            let purged = tx.execute(
                "DELETE FROM notes WHERE id = ?1 AND deleted_at IS NOT NULL",
                params![id],
            )?;
            tx.commit()?;
            Ok((purged > 0, rel_paths))
        })();
        match r {
            Ok((purged, rel_paths)) => {
                if purged {
                    self.cleanup_blobs(&rel_paths);
                }
                ok_result(purged)
            }
            Err(e) => to_result(Err(e), "note.purge"),
        }
    }

    async fn purge_all_deleted(&self) -> NeutronResult<usize> {
        let r: Result<(usize, Vec<String>), StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let mut rel_paths = Vec::new();
            {
                let mut stmt = tx.prepare(
                    "SELECT a.rel_path FROM attachments a
                     JOIN notes n ON n.id = a.note_id
                     WHERE n.deleted_at IS NOT NULL",
                )?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                for row in rows {
                    rel_paths.push(row?);
                }
            }
            tx.execute(
                "DELETE FROM preimages WHERE note_id IN (
                     SELECT id FROM notes WHERE deleted_at IS NOT NULL
                 )",
                [],
            )?;
            let purged = tx.execute("DELETE FROM notes WHERE deleted_at IS NOT NULL", [])?;
            tx.commit()?;
            Ok((purged, rel_paths))
        })();
        match r {
            Ok((purged, rel_paths)) => {
                if purged > 0 {
                    self.cleanup_blobs(&rel_paths);
                }
                ok_result(purged)
            }
            Err(e) => to_result(Err(e), "note.purge"),
        }
    }

    async fn list(
        &self,
        cursor: Option<&str>,
        limit: usize,
        tag: Option<&str>,
    ) -> NeutronResult<NotePage> {
        to_result(self.list_inner(cursor, limit, tag), "note.list")
    }

    async fn search(
        &self,
        query: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> NeutronResult<SearchPage> {
        to_result(self.search_inner(query, cursor, limit), "note.search")
    }

    async fn count(&self, tag: Option<&str>) -> NeutronResult<i64> {
        // Runs on the dispatcher task (the single writer): no
        // spawn_blocking — the connection must stay on this thread.
        let r: Result<i64, StoreError> = (|| {
            let conn = self.lock()?;
            if let Some(tag) = tag {
                let mut stmt = conn.prepare_cached(SQL_COUNT_TAG)?;
                stmt.query_row(params![tag], |row| row.get(0))
            } else {
                // All rows minus the deleted ones: the second count rides the
                // partial index, so a big store pays what it paid before (H17).
                let mut stmt = conn.prepare_cached(SQL_COUNT_ALL)?;
                stmt.query_row([], |row| row.get(0))
            }
            .map_err(StoreError::from)
        })();
        to_result(r, "note.count")
    }

    async fn list_notes_with_actions(&self) -> NeutronResult<Vec<NoteRecord>> {
        let r: Result<Vec<NoteRecord>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(SQL_LIST_WITH_ACTIONS)?;
            let rows = stmt.query_map([], row_to_record)?;
            let mut notes = Vec::new();
            for row in rows {
                notes.push(row?);
            }
            Ok(notes)
        })();
        to_result(r, "actions.list")
    }

    async fn lifetime_captures(&self) -> NeutronResult<i64> {
        self.counter("captures").await
    }

    async fn counter(&self, name: &str) -> NeutronResult<i64> {
        let r: Result<i64, StoreError> = (|| {
            let conn = self.lock()?;
            let n: Option<i64> = conn
                .query_row(
                    "SELECT value FROM counters WHERE name = ?1",
                    params![name],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(n.unwrap_or(0))
        })();
        to_result(r, "capture.stats")
    }

    async fn save_notes_batch(&self, notes: Vec<NoteRecord>) -> NeutronResult<Vec<NoteRecord>> {
        to_result(self.save_batch_inner(notes), "note.save")
    }

    async fn purge_trash(&self, now_iso: &str) -> NeutronResult<usize> {
        let r: Result<(usize, Vec<String>), StoreError> = (|| {
            let now = chrono::DateTime::parse_from_rfc3339(now_iso)
                .map_err(|e| {
                    StoreError::new("note.purge_trash", format!("invalid timestamp: {e}"))
                })?
                .with_timezone(&chrono::Utc);
            let cutoff = (now - chrono::Duration::days(schema::TRASH_DAYS))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let (purged, rel_paths) = purge_trash_in(&tx, &cutoff)?;
            tx.commit()?;
            if purged > 0 {
                tracing::info!(event = "store.trash.purged", notes = purged);
            }
            Ok((purged, rel_paths))
        })();
        match r {
            Ok((purged, rel_paths)) => {
                if purged > 0 {
                    self.cleanup_blobs(&rel_paths);
                }
                ok_result(purged)
            }
            Err(e) => to_result(Err(e), "note.purge_trash"),
        }
    }
}

// ---------------------------------------------------------------------------
// Attachments (Wave 2B / Rich Input Phase 1, migration v9)
// ---------------------------------------------------------------------------

fn row_to_attachment(row: &rusqlite::Row<'_>) -> rusqlite::Result<AttachmentRecord> {
    Ok(AttachmentRecord {
        id: row.get(0)?,
        note_id: row.get(1)?,
        mime: row.get(2)?,
        byte_size: row.get(3)?,
        sha256: row.get(4)?,
        width: row.get(5)?,
        height: row.get(6)?,
        rel_path: row.get(7)?,
        created_at: row.get(8)?,
    })
}

const SQL_GET_LIVE_ATTACHMENT: &str =
    "SELECT a.id, a.note_id, a.mime, a.byte_size, a.sha256, a.width, a.height, a.rel_path, a.created_at
     FROM attachments a
     JOIN notes n ON n.id = a.note_id AND n.deleted_at IS NULL
     WHERE a.id = ?1";

const SQL_LIST_LIVE_ATTACHMENTS: &str =
    "SELECT a.id, a.note_id, a.mime, a.byte_size, a.sha256, a.width, a.height, a.rel_path, a.created_at
     FROM attachments a
     JOIN notes n ON n.id = a.note_id AND n.deleted_at IS NULL
     WHERE a.note_id = ?1
     ORDER BY a.created_at ASC, a.id ASC";

/// Loose `LIKE` prefilter: every character that is not an ASCII letter or
/// digit is a `%`, so `q3-planning` finds "Q3 Planning" and "Q3: planning".
fn loose_pattern(prefix: &str) -> String {
    let mut p = String::from("%");
    for c in prefix.chars() {
        p.push(if c.is_ascii_alphanumeric() { c } else { '%' });
    }
    p.push('%');
    p
}

/// `LIKE` pattern for "starts with `prefix`".
fn like_pattern(prefix: &str) -> String {
    let mut p = String::new();
    for c in prefix.chars() {
        if matches!(c, '%' | '_' | '\\') {
            p.push('\\');
        }
        p.push(c);
    }
    p.push('%');
    p
}

#[async_trait]
impl RelationStore for SqliteNoteRepo {
    async fn suggest_relations(
        &self,
        kind: &str,
        prefix: &str,
        limit: usize,
    ) -> NeutronResult<Vec<RelationSuggestion>> {
        let prefix = prefix.to_lowercase();
        // Over-fetch: rows that can't be typed back as a token are dropped.
        let fetch = i64::try_from(limit.saturating_mul(4)).unwrap_or(i64::MAX);
        let r: Result<Vec<RelationSuggestion>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut out = Vec::new();
            if kind == "note" {
                let mut stmt = conn.prepare_cached(SQL_SUGGEST_NOTES)?;
                let rows = stmt.query_map(params![loose_pattern(&prefix), fetch], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (id, title) = row?;
                    let key = crate::relations::handle_of(&title);
                    if crate::relations::note_matches(&title, &key, &prefix) {
                        out.push(RelationSuggestion {
                            key,
                            label: title,
                            count: 0,
                            note_id: Some(id),
                        });
                    }
                }
            } else {
                let (sql, sigil) = if kind == "person" {
                    (SQL_SUGGEST_PEOPLE, Sigil::Mention)
                } else {
                    (SQL_SUGGEST_TAGS, Sigil::Tag)
                };
                let mut stmt = conn.prepare_cached(sql)?;
                let rows = stmt.query_map(params![like_pattern(&prefix), fetch], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })?;
                for row in rows {
                    let (key, count) = row?;
                    if crate::relations::is_key(sigil, &key) {
                        out.push(RelationSuggestion {
                            label: key.clone(),
                            key,
                            count,
                            note_id: None,
                        });
                    }
                }
            }
            out.truncate(limit);
            Ok(out)
        })();
        to_result(r, "relations.suggest")
    }

    async fn query_relations(
        &self,
        kind: &str,
        key: &str,
    ) -> NeutronResult<(Vec<RelatedNote>, Vec<RelatedBlock>)> {
        let r: Result<(Vec<RelatedNote>, Vec<RelatedBlock>), StoreError> = (|| {
            let conn = self.lock()?;
            let note = |r: &rusqlite::Row<'_>| {
                Ok(RelatedNote {
                    note_id: r.get(0)?,
                    title: r.get(1)?,
                    updated_at: r.get(2)?,
                })
            };
            // A project is any note carrying the tag: body `#tags` and
            // Enrich's tags both live in `note_tags`.
            let notes = if kind == "project" {
                let mut stmt = conn.prepare_cached(SQL_TAGGED_NOTES)?;
                let rows = stmt.query_map(params![key], note)?;
                rows.collect::<Result<Vec<_>, _>>()?
            } else {
                let mut stmt = conn.prepare_cached(SQL_RELATED_NOTES)?;
                let rows = stmt.query_map(params![kind, key], note)?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            let mut stmt = conn.prepare_cached(SQL_RELATED_BLOCKS)?;
            let rows = stmt.query_map(params![kind, key], |r| {
                Ok(RelatedBlock {
                    note_id: r.get(0)?,
                    title: r.get(1)?,
                    block_index: r.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    snippet: r.get::<_, Option<String>>(3)?.unwrap_or_default(),
                })
            })?;
            let blocks = rows.collect::<Result<Vec<_>, _>>()?;
            Ok((notes, blocks))
        })();
        to_result(r, "relations.query")
    }
}

#[async_trait]
impl AttachmentStore for SqliteNoteRepo {
    async fn put_attachment(
        &self,
        record: AttachmentRecord,
        bytes: Vec<u8>,
    ) -> NeutronResult<AttachmentRecord> {
        // Verify live note exists before writing any blob to disk.
        {
            let check: Result<Option<AttachmentRecord>, StoreError> = (|| {
                let conn = self.lock()?;
                if get_live(&conn, &record.note_id)?.is_none() {
                    return Err(StoreError::new(
                        "attachment.put",
                        format!("note '{}' does not exist or is deleted", record.note_id),
                    ));
                }
                let existing = conn
                    .prepare_cached(SQL_GET_LIVE_ATTACHMENT)?
                    .query_row(params![record.id], row_to_attachment)
                    .optional()?;
                Ok(existing)
            })();
            match check {
                Ok(Some(existing)) => return ok_result(existing),
                Ok(None) => {}
                Err(e) => return to_result(Err(e), "attachment.put"),
            }
        }

        // Write blob bytes outside the SQLite transaction so disk I/O never holds the DB lock.
        if let Some(ref dir) = self.blobs_dir {
            if let Err(msg) = write_blob_atomic(dir, &record.rel_path, &bytes) {
                return err_result(crate::ports::io_failed("attachment.put", msg));
            }
        } else if let Ok(mut blobs) = self.mem_blobs.lock() {
            blobs.insert(record.rel_path.clone(), bytes);
        }

        let insert_res: Result<AttachmentRecord, StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            if get_live(&tx, &record.note_id)?.is_none() {
                return Err(StoreError::new(
                    "attachment.put",
                    format!("note '{}' does not exist or is deleted", record.note_id),
                ));
            }
            tx.execute(
                "INSERT INTO attachments (id, note_id, mime, byte_size, sha256, width, height, rel_path, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    record.id,
                    record.note_id,
                    record.mime,
                    record.byte_size,
                    record.sha256,
                    record.width,
                    record.height,
                    record.rel_path,
                    record.created_at,
                ],
            )?;
            tx.commit()?;
            Ok(record.clone())
        })();

        match insert_res {
            Ok(saved) => ok_result(saved),
            Err(e) => {
                // Roll back the newly written file so DB failure never leaves an orphan blob.
                self.cleanup_blobs(std::slice::from_ref(&record.rel_path));
                to_result(Err(e), "attachment.put")
            }
        }
    }

    async fn save_capture_with_attachments(
        &self,
        note: NoteRecord,
        attachments: Vec<(AttachmentRecord, Vec<u8>)>,
    ) -> NeutronResult<(NoteRecord, i64)> {
        if note.id.is_empty() {
            return to_result(
                Err(StoreError::new("capture.save", "note id must not be empty")),
                "capture.save",
            );
        }
        // Blobs first, outside the transaction (disk I/O never holds the lock);
        // any failure from here on removes every blob written so far.
        let mut written: Vec<String> = Vec::with_capacity(attachments.len());
        for (record, bytes) in &attachments {
            if let Some(ref dir) = self.blobs_dir {
                if let Err(msg) = write_blob_atomic(dir, &record.rel_path, bytes) {
                    self.cleanup_blobs(&written);
                    return err_result(crate::ports::io_failed("capture.save", msg));
                }
            } else if let Ok(mut blobs) = self.mem_blobs.lock() {
                blobs.insert(record.rel_path.clone(), bytes.clone());
            }
            written.push(record.rel_path.clone());
        }
        let r: Result<(NoteRecord, i64), StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let saved = save_note_in(&tx, &note)?;
            let number: i64 = tx
                .prepare_cached(SQL_BUMP_CAPTURES)?
                .query_row([], |row| row.get(0))?;
            for (record, _) in &attachments {
                tx.execute(
                    "INSERT INTO attachments (id, note_id, mime, byte_size, sha256, width, height, rel_path, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        record.id,
                        saved.id,
                        record.mime,
                        record.byte_size,
                        record.sha256,
                        record.width,
                        record.height,
                        record.rel_path,
                        record.created_at,
                    ],
                )?;
            }
            tx.commit()?;
            Ok((saved, number))
        })();
        if r.is_err() {
            self.cleanup_blobs(&written);
        }
        to_result(r, "capture.save")
    }

    async fn list_attachments(&self, note_id: &str) -> NeutronResult<Vec<AttachmentRecord>> {
        let r: Result<Vec<AttachmentRecord>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(SQL_LIST_LIVE_ATTACHMENTS)?;
            let rows = stmt.query_map(params![note_id], row_to_attachment)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })();
        to_result(r, "attachment.list")
    }

    async fn get_attachment(&self, id: &str) -> NeutronResult<Option<AttachmentRecord>> {
        let r: Result<Option<AttachmentRecord>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(SQL_GET_LIVE_ATTACHMENT)?;
            Ok(stmt.query_row(params![id], row_to_attachment).optional()?)
        })();
        to_result(r, "attachment.get")
    }

    async fn delete_attachment(&self, id: &str) -> NeutronResult<bool> {
        let r: Result<Option<String>, StoreError> = (|| {
            let mut conn = self.lock()?;
            let tx = conn.transaction()?;
            let rel: Option<String> = tx
                .query_row(
                    "SELECT rel_path FROM attachments WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .optional()?;
            let deleted = tx.execute("DELETE FROM attachments WHERE id = ?1", params![id])?;
            tx.commit()?;
            Ok(if deleted > 0 { rel } else { None })
        })();
        match r {
            Ok(Some(rel_path)) => {
                self.cleanup_blobs(&[rel_path]);
                ok_result(true)
            }
            Ok(None) => ok_result(false),
            Err(e) => to_result(Err(e), "attachment.delete"),
        }
    }

    fn read_attachment_blob(&self, id: &str) -> NeutronResult<Option<AttachmentBlob>> {
        let record_res: Result<Option<AttachmentRecord>, StoreError> = (|| {
            let conn = self.lock()?;
            let mut stmt = conn.prepare_cached(SQL_GET_LIVE_ATTACHMENT)?;
            Ok(stmt.query_row(params![id], row_to_attachment).optional()?)
        })();
        let record = match record_res {
            Ok(Some(r)) => r,
            Ok(None) => return ok_result(None),
            Err(e) => return to_result(Err(e), "attachment.read"),
        };

        if let Some(ref dir) = self.blobs_dir {
            let Some(path) = resolve_blob_path(dir, &record.rel_path) else {
                return err_result(crate::ports::io_failed(
                    "attachment.read",
                    format!("invalid blob rel_path '{}'", record.rel_path),
                ));
            };
            match std::fs::read(&path) {
                Ok(bytes) => ok_result(Some(AttachmentBlob { record, bytes })),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => ok_result(None),
                Err(e) => err_result(crate::ports::io_failed(
                    "attachment.read",
                    format!("cannot read {}: {e}", path.display()),
                )),
            }
        } else {
            let bytes = self
                .mem_blobs
                .lock()
                .ok()
                .and_then(|m| m.get(&record.rel_path).cloned());
            match bytes {
                Some(bytes) => ok_result(Some(AttachmentBlob { record, bytes })),
                None => ok_result(None),
            }
        }
    }
}

/// A monotonic ULID for relation rows written in the same millisecond.
fn new_ulid() -> String {
    static GEN: OnceLock<Mutex<ulid::Generator>> = OnceLock::new();
    let generator = GEN.get_or_init(|| Mutex::new(ulid::Generator::new()));
    let mut guard = generator.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .generate()
        .unwrap_or_else(|_| ulid::Ulid::new())
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::suites::suite_note_repo;

    fn record(id: &str, title: &str, body: &str, tags: &[&str]) -> NoteRecord {
        NoteRecord {
            id: id.to_string(),
            rev: 1,
            title: title.to_string(),
            body: body.to_string(),
            tags: tags.iter().map(|s| s.to_string()).collect(),
            meta: serde_json::Map::new(),
            created_at: "2026-09-30T00:00:00.000Z".to_string(),
            updated_at: "2026-09-30T00:00:00.000Z".to_string(),
            legacy_id: None,
            content_hash: String::new(),
        }
    }

    fn unwrap_ok<T: std::fmt::Debug>(r: NeutronResult<T>) -> T {
        match r {
            NeutronResult::OkResult { ok: true, value } => value,
            other => panic!("expected ok, got {other:?}"),
        }
    }

    // -- Wave 4A (v10): the body-derived relations index ----------------------

    const Q3: &str = "01K6RQ00000000000000000001";
    const WEEKLY: &str = "01K6RQ00000000000000000002";

    fn relation_rows(
        repo: &SqliteNoteRepo,
        note_id: &str,
    ) -> Vec<(String, String, String, String, i64)> {
        let conn = repo.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT target_kind, target_key, relation_type, scope, block_index FROM relations
                 WHERE source_note_id = ?1 ORDER BY block_index, target_kind, target_key",
            )
            .unwrap();
        let rows = stmt
            .query_map(params![note_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    fn tag_rows(repo: &SqliteNoteRepo, note_id: &str) -> Vec<String> {
        let conn = repo.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT tag FROM note_tags WHERE note_id = ?1 ORDER BY tag")
            .unwrap();
        let rows = stmt.query_map(params![note_id], |r| r.get(0)).unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    #[tokio::test]
    async fn relations_follow_the_body_on_every_save() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(repo.save(record(Q3, "Q3 Planning", "budget", &[])).await);
        let body = "Sync with @Lina on @q3-planning #Finance\n- [ ] ask @lina #finance\n```\n#code @nobody\n```";
        unwrap_ok(repo.save(record(WEEKLY, "Weekly", body, &["ops"])).await);

        let s = |v: &str| v.to_string();
        assert_eq!(
            relation_rows(&repo, WEEKLY),
            vec![
                (s("note"), s(Q3), s("link"), s("note"), 0),
                (s("person"), s("lina"), s("mention"), s("note"), 0),
                (s("project"), s("finance"), s("tag"), s("note"), 0),
                (s("person"), s("lina"), s("mention"), s("block"), 1),
                (s("project"), s("finance"), s("tag"), s("block"), 1),
            ]
        );
        // Body #tags join the explicit tags in the tag index.
        assert_eq!(tag_rows(&repo, WEEKLY), vec![s("finance"), s("ops")]);

        // Read side.
        let (notes, blocks) = unwrap_ok(repo.query_relations("project", "finance").await);
        assert_eq!(
            notes.iter().map(|n| n.note_id.as_str()).collect::<Vec<_>>(),
            vec![WEEKLY]
        );
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].block_index, 1);
        assert_eq!(blocks[0].snippet, "ask @lina #finance");
        let (backlinks, _) = unwrap_ok(repo.query_relations("note", Q3).await);
        assert_eq!(backlinks[0].note_id, WEEKLY);
        let tags = unwrap_ok(repo.suggest_relations("project", "FI", 8).await);
        assert_eq!(tags[0].key, "finance");
        assert_eq!(tags[0].count, 1);
        let people = unwrap_ok(repo.suggest_relations("person", "", 8).await);
        assert_eq!(
            people.iter().map(|p| p.key.as_str()).collect::<Vec<_>>(),
            vec!["lina"]
        );
        let notes_like = unwrap_ok(repo.suggest_relations("note", "plan", 8).await);
        assert_eq!(notes_like[0].key, "q3-planning");
        assert_eq!(notes_like[0].note_id.as_deref(), Some(Q3));

        // Editing the body replaces the rows; removing the tag drops it again.
        let mut edited = record(WEEKLY, "Weekly", "nothing tagged", &["ops"]);
        edited.rev = 2;
        unwrap_ok(repo.save(edited).await);
        assert!(relation_rows(&repo, WEEKLY).is_empty());
        assert_eq!(tag_rows(&repo, WEEKLY), vec![s("ops")]);
    }

    #[tokio::test]
    async fn a_batch_links_mentions_of_notes_later_in_the_same_batch() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(
            repo.save_notes_batch(vec![
                record(WEEKLY, "Weekly", "see @q3-planning", &[]),
                record(Q3, "Q3 Planning", "", &[]),
            ])
            .await,
        );
        let s = |v: &str| v.to_string();
        assert_eq!(
            relation_rows(&repo, WEEKLY),
            vec![(s("note"), s(Q3), s("link"), s("note"), 0)]
        );
    }

    #[tokio::test]
    async fn deleted_notes_drop_out_and_purge_cascades() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(
            repo.save(record(WEEKLY, "Weekly", "- #launch go", &[]))
                .await,
        );
        unwrap_ok(repo.soft_delete(WEEKLY, "2026-10-01T00:00:00.000Z").await);
        let (notes, blocks) = unwrap_ok(repo.query_relations("project", "launch").await);
        assert!(notes.is_empty() && blocks.is_empty());
        assert!(unwrap_ok(repo.suggest_relations("project", "", 8).await).is_empty());
        unwrap_ok(repo.purge_deleted(WEEKLY).await);
        let left: i64 = repo
            .lock()
            .unwrap()
            .query_row("SELECT count(*) FROM relations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "ON DELETE CASCADE must clear relations");
    }

    #[tokio::test]
    async fn suggestions_skip_tags_that_cannot_be_typed() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(
            repo.save(record(Q3, "T", "", &["two words", "2026", "q3-budget"]))
                .await,
        );
        let tags = unwrap_ok(repo.suggest_relations("project", "", 8).await);
        assert_eq!(
            tags.iter().map(|t| t.key.as_str()).collect::<Vec<_>>(),
            vec!["q3-budget"]
        );
        // LIKE wildcards in the prefix are literal.
        assert!(unwrap_ok(repo.suggest_relations("project", "%", 8).await).is_empty());
    }

    fn image(id: &str, note_id: &str) -> (AttachmentRecord, Vec<u8>) {
        let bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec();
        let sha256 = crate::attachments::sha256_hex(&bytes);
        let rel_path = crate::attachments::build_rel_path(&sha256, id, "image/png").unwrap();
        (
            AttachmentRecord {
                id: id.to_string(),
                note_id: note_id.to_string(),
                mime: "image/png".to_string(),
                byte_size: i64::try_from(bytes.len()).unwrap(),
                sha256,
                width: None,
                height: None,
                rel_path,
                created_at: "2026-12-07T00:00:00.000Z".to_string(),
            },
            bytes,
        )
    }

    #[tokio::test]
    async fn a_capture_and_its_images_commit_together_or_not_at_all() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        const NOTE: &str = "01K6CP00000000000000000001";
        const IMG_A: &str = "01K6CP0000000000000000000A";
        const IMG_B: &str = "01K6CP0000000000000000000B";

        // The second image reuses the first's id: the insert fails mid-way,
        // so the note, the count and both blobs are rolled back.
        let failed = repo
            .save_capture_with_attachments(
                record(NOTE, "", "body", &[]),
                vec![image(IMG_A, NOTE), image(IMG_A, NOTE)],
            )
            .await;
        assert!(matches!(failed, NeutronResult::ErrResult { .. }));
        assert!(unwrap_ok(repo.load(NOTE).await).is_none());
        assert_eq!(unwrap_ok(repo.lifetime_captures().await), 0);
        assert!(repo.mem_blobs.lock().unwrap().is_empty(), "no orphan blobs");

        let (saved, number) = unwrap_ok(
            repo.save_capture_with_attachments(
                record(NOTE, "", "body", &[]),
                vec![image(IMG_A, NOTE), image(IMG_B, NOTE)],
            )
            .await,
        );
        assert_eq!((saved.id.as_str(), number), (NOTE, 1));
        let listed = unwrap_ok(repo.list_attachments(NOTE).await);
        assert_eq!(listed.len(), 2);
        assert_eq!(repo.mem_blobs.lock().unwrap().len(), 2);
    }

    /// The durable adapter passes the same contract suite as the fake.
    #[tokio::test]
    async fn sqlite_note_repo_passes_contract_suite() {
        suite_note_repo(|| SqliteNoteRepo::open_in_memory().expect("in-memory store")).await;
    }

    #[tokio::test]
    async fn save_records_preimage_on_overwrite() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(repo.save(record("n1", "t", "v1", &[])).await);
        unwrap_ok(repo.save(record("n1", "t", "v2", &[])).await);
        let conn = repo.lock().unwrap();
        let snap: String = conn
            .query_row(
                "SELECT snapshot FROM preimages WHERE note_id = 'n1' AND rev = 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(snap.contains("v1"), "preimage keeps the overwritten body");
    }

    #[tokio::test]
    async fn hard_delete_removes_preimages_and_clears_fts() {
        // AUDIT-29: hard delete must purge orphan preimages for the deleted note
        // (including snapshots recorded from earlier overwrites) and clear FTS.
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(repo.save(record("n1", "t", "findme-xyz v1", &[])).await);
        let mut v2 = record("n1", "t", "findme-xyz v2", &[]);
        v2.rev = 2;
        unwrap_ok(repo.save(v2).await);
        {
            let conn = repo.lock().unwrap();
            let before: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM preimages WHERE note_id = 'n1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                before, 1,
                "overwrite recorded a preimage before hard delete"
            );
        }
        assert!(unwrap_ok(repo.delete("n1").await));
        let page = unwrap_ok(repo.search("findme-xyz", None, 10).await);
        assert_eq!(page.total, 0, "deleted notes leave the FTS index");
        let conn = repo.lock().unwrap();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM preimages WHERE note_id = 'n1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, 0, "hard delete cleans up orphan preimage rows");
    }

    #[tokio::test]
    async fn purge_removes_only_notes_deleted_before_the_cutoff() {
        // H17 / AUDIT-29: NoteRepo::purge_trash runs in one transaction and
        // removes notes soft-deleted more than TRASH_DAYS before `now_iso`,
        // along with their tags, proposals, and preimages; recent deletes and
        // live notes stay.
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        for id in ["old", "recent", "live"] {
            unwrap_ok(repo.save(record(id, "t", "body", &["tag"])).await);
        }
        // Overwrite `old` once so it also has a preimage row to clean up.
        let mut old_v2 = record("old", "t", "body v2", &["tag"]);
        old_v2.rev = 2;
        unwrap_ok(repo.save(old_v2).await);
        unwrap_ok(repo.soft_delete("old", "2026-01-01T00:00:00.000Z").await);
        unwrap_ok(repo.soft_delete("recent", "2026-10-01T00:00:00.000Z").await);
        {
            let conn = repo.lock().unwrap();
            conn.execute(
                "INSERT INTO proposals (id, note_id, kind, payload, base_rev, status, created_at)
                 VALUES ('p1', 'old', 'enrich', '{}', 1, 'pending', 't')",
                [],
            )
            .unwrap();
        }
        // now_iso = 2026-10-15 -> cutoff is 2026-09-15; `old` (Jan 1) is purged,
        // `recent` (Oct 1) is inside the 30-day window.
        assert_eq!(
            unwrap_ok(repo.purge_trash("2026-10-15T00:00:00.000Z").await),
            1
        );
        {
            let conn = repo.lock().unwrap();
            let rows = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get(0)).unwrap() };
            assert_eq!(rows("SELECT count(*) FROM notes"), 2);
            assert_eq!(
                rows("SELECT count(*) FROM note_tags WHERE note_id = 'old'"),
                0
            );
            assert_eq!(rows("SELECT count(*) FROM proposals"), 0);
            assert_eq!(
                rows("SELECT count(*) FROM preimages WHERE note_id = 'old'"),
                0
            );
        }
        assert!(
            unwrap_ok(repo.restore("recent").await),
            "inside the window it comes back"
        );
        assert!(!unwrap_ok(repo.restore("old").await), "past it, it is gone");
    }

    #[tokio::test]
    async fn legacy_id_is_unique_but_nullable() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        let mut a = record("n1", "t", "b", &[]);
        a.legacy_id = Some("legacy-1".to_string());
        let b = record("n2", "t", "b", &[]);
        let c = record("n3", "t", "b", &[]);
        unwrap_ok(repo.save(a).await);
        unwrap_ok(repo.save(b).await);
        unwrap_ok(repo.save(c).await); // two NULL legacy_ids coexist
        let mut dup = record("n4", "t", "b", &[]);
        dup.legacy_id = Some("legacy-1".to_string());
        match repo.save(dup).await {
            NeutronResult::ErrResult { .. } => {}
            other => panic!("duplicate legacy_id must fail, got {other:?}"),
        }
    }

    #[test]
    fn a_temp_store_leaves_no_folder_behind() {
        let tmp = SqliteNoteRepo::open_temp().unwrap();
        let dir = tmp.dir.clone();
        assert!(dir.join("neutron.db").exists());
        drop(tmp);
        assert!(!dir.exists(), "{} survived", dir.display());
    }

    #[test]
    fn open_verifies_schema_version() {
        let tmp = SqliteNoteRepo::open_temp().unwrap();
        assert_eq!(
            tmp.repo.schema_version().unwrap(),
            schema::CURRENT_SCHEMA_VERSION
        );
        assert_eq!(tmp.repo.integrity_check().unwrap(), "ok");
    }

    /// Search golden test (task 11): the host FTS5 must agree with the
    /// legacy-reference expected sets in
    /// `neutron/core/src/__fixtures__/search-golden.json` (single source of
    /// truth, shared with the core/search TS golden test via `include_str!`).
    /// Provenance of the expected sets: Neutron-current's search semantics
    /// (`~/workspace/neutron-build/src/model.zig:1895–1915` — case-insensitive
    /// substring over title+"\n"+body, empty query matches all). The reference
    /// queries are plain-text only — the overlap where legacy substring
    /// semantics, core/search text-term AND, and the host's token-quoted FTS5
    /// AND all agree. Empty queries route to `list` (the UI does the same:
    /// empty search shows the full list).
    #[tokio::test]
    async fn search_golden_reference_queries_agree_with_legacy() {
        #[derive(serde::Deserialize)]
        struct FixtureNote {
            id: String,
            title: String,
            body: String,
            tags: Vec<String>,
        }
        #[derive(serde::Deserialize)]
        struct FixtureQuery {
            q: String,
            expect: Vec<String>,
        }
        #[derive(serde::Deserialize)]
        struct Fixture {
            notes: Vec<FixtureNote>,
            queries: Vec<FixtureQuery>,
        }

        let fixture: Fixture = serde_json::from_str(include_str!(
            "../../../../../core/src/__fixtures__/search-golden.json"
        ))
        .expect("golden fixture parses");

        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        for n in &fixture.notes {
            let tags: Vec<&str> = n.tags.iter().map(String::as_str).collect();
            unwrap_ok(repo.save(record(&n.id, &n.title, &n.body, &tags)).await);
        }
        // The list header count must match the store count (FR-10).
        assert_eq!(
            unwrap_ok(repo.count(None).await),
            fixture.notes.len() as i64
        );

        for query in &fixture.queries {
            let mut got: Vec<String> = if query.q.is_empty() {
                // Empty query: legacy matches everything; the UI routes this
                // to note.list, so the golden path does the same.
                unwrap_ok(repo.list(None, 1000, None).await)
                    .notes
                    .into_iter()
                    .map(|n| n.id)
                    .collect()
            } else {
                unwrap_ok(repo.search(&query.q, None, 1000).await)
                    .hits
                    .into_iter()
                    .map(|h| h.note.id)
                    .collect()
            };
            got.sort();
            let mut want = query.expect.clone();
            want.sort();
            assert_eq!(got, want, "reference query {:?}", query.q);
        }
    }

    #[tokio::test]
    async fn save_resurrects_a_soft_deleted_note_with_its_legacy_id_on_sqlite() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        let mut note = record("n1", "Draft", "body", &[]);
        note.legacy_id = Some("leg-1".to_string());
        unwrap_ok(repo.save(note).await);

        assert!(unwrap_ok(
            repo.soft_delete("n1", "2026-09-30T12:00:00.000Z").await
        ));

        // Explicit save on soft-deleted id resurrects the note.
        let mut revived = record("n1", "Imported Again", "fresh", &[]);
        revived.rev = 2;
        revived.legacy_id = Some("leg-1".to_string());
        unwrap_ok(repo.save(revived).await);
        let loaded = unwrap_ok(repo.load("n1").await).expect("note resurrected");
        assert_eq!(loaded.title, "Imported Again");
        assert_eq!(loaded.legacy_id.as_deref(), Some("leg-1"));
    }

    #[tokio::test]
    async fn open_sets_pragmas_and_defers_trash_purge() {
        // AUDIT-17 & AUDIT-29: open() sets busy_timeout=5000, temp_store=MEMORY,
        // cache_size=-16000, and does NOT run purge_trash synchronously.
        let tmp = SqliteNoteRepo::open_temp().unwrap();
        let db_path = tmp.dir().join("neutron.db");
        {
            let conn = tmp.repo.lock().unwrap();
            let busy: i64 = conn
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            let temp: i64 = conn
                .query_row("PRAGMA temp_store", [], |r| r.get(0))
                .unwrap();
            let cache: i64 = conn
                .query_row("PRAGMA cache_size", [], |r| r.get(0))
                .unwrap();
            assert_eq!(busy, 5000);
            assert_eq!(temp, 2, "temp_store=MEMORY");
            assert_eq!(cache, -16000);
        }

        // Soft-delete a note far in the past, then reopen the database.
        unwrap_ok(tmp.repo.save(record("ancient", "t", "body", &[])).await);
        unwrap_ok(
            tmp.repo
                .soft_delete("ancient", "2020-01-01T00:00:00.000Z")
                .await,
        );
        let reopened = SqliteNoteRepo::open(&db_path).unwrap();
        {
            let conn = reopened.lock().unwrap();
            let still_there: i64 = conn
                .query_row("SELECT count(*) FROM notes WHERE id = 'ancient'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(
                still_there, 1,
                "open() must not synchronously purge trash during cold start"
            );
        }
        // Explicit deferred purge removes it cleanly.
        assert_eq!(
            unwrap_ok(reopened.purge_trash("2026-10-01T00:00:00.000Z").await),
            1
        );
        assert!(!unwrap_ok(reopened.restore("ancient").await));
    }

    #[tokio::test]
    async fn list_notes_with_actions_uses_partial_index_on_large_vault() {
        // AUDIT-17: 3,000 notes where only 20 carry actions must use the
        // `idx_notes_has_actions` partial index and return exact matches fast.
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        let mut batch = Vec::with_capacity(3_000);
        for i in 0..3_000usize {
            let mut n = record(&format!("n-{i:04}"), "Title", "plain body", &[]);
            if i % 150 == 0 {
                n.meta.insert(
                    "actions".to_string(),
                    serde_json::json!([{"id": "a1", "text": "Task", "done": false, "order": 0}]),
                );
            }
            batch.push(n);
        }
        let saved = unwrap_ok(repo.save_notes_batch(batch).await);
        assert_eq!(saved.len(), 3_000);

        // Verify SQLite chooses the partial index in EXPLAIN QUERY PLAN.
        {
            let conn = repo.lock().unwrap();
            let mut stmt = conn
                .prepare(&format!("EXPLAIN QUERY PLAN {SQL_LIST_WITH_ACTIONS}"))
                .unwrap();
            let plans: Vec<String> = stmt
                .query_map([], |r| r.get::<_, String>(3))
                .unwrap()
                .map(|r| r.unwrap())
                .collect();
            assert!(
                plans.iter().any(|p| p.contains("idx_notes_has_actions")),
                "expected idx_notes_has_actions in query plan: {plans:?}"
            );
        }

        let start = std::time::Instant::now();
        let with_actions = unwrap_ok(repo.list_notes_with_actions().await);
        let elapsed = start.elapsed();
        assert_eq!(with_actions.len(), 20);
        assert_eq!(with_actions[0].id, "n-2850", "newest first (id DESC)");
        assert_eq!(with_actions[19].id, "n-0000");
        assert!(
            elapsed < std::time::Duration::from_millis(200),
            "list_notes_with_actions unexpectedly slow: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn search_keeps_accurate_total_across_pages_and_snippets_handle_unicode() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        let mut batch = Vec::new();
        for i in 0..12 {
            batch.push(record(
                &format!("srch-{i:02}"),
                &format!("Café Note {i}"),
                "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega résumé targetterm",
                &[],
            ));
        }
        unwrap_ok(repo.save_notes_batch(batch).await);

        let p1 = unwrap_ok(repo.search("targetterm", None, 5).await);
        assert_eq!(p1.total, 12);
        assert_eq!(p1.hits.len(), 5);
        assert!(p1.hits[0].snippet.contains("targetterm"));

        let c1 = p1.next_cursor.expect("page 2 cursor");
        let p2 = unwrap_ok(repo.search("targetterm", Some(&c1), 5).await);
        assert_eq!(p2.total, 12, "page 2 total must stay full match count");
        assert_eq!(p2.hits.len(), 5);

        let c2 = p2.next_cursor.expect("page 3 cursor");
        let p3 = unwrap_ok(repo.search("targetterm", Some(&c2), 5).await);
        assert_eq!(p3.total, 12, "page 3 total must stay full match count");
        assert_eq!(p3.hits.len(), 2);
        assert!(p3.next_cursor.is_none());

        // Unicode snippet match (case-insensitive non-ASCII).
        let uni = unwrap_ok(repo.search("CAFÉ", None, 5).await);
        assert_eq!(uni.total, 12);
        assert!(uni.hits[0].snippet.contains("Café"));
    }

    #[tokio::test]
    async fn purge_deleted_preserves_active_note_preimages_and_cleans_trashed_preimages() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        let active = record("p-active", "Active", "v1", &["keep"]);
        unwrap_ok(repo.save(active.clone()).await);
        // Overwrite once so `p-active` has a preimage row in SQLite.
        let mut active_v2 = active;
        active_v2.rev = 2;
        active_v2.body = "v2".into();
        unwrap_ok(repo.save(active_v2).await);

        let trashed = record("p-trashed", "Trashed", "v1", &["drop"]);
        unwrap_ok(repo.save(trashed.clone()).await);
        let mut trashed_v2 = trashed;
        trashed_v2.rev = 2;
        trashed_v2.body = "v2".into();
        unwrap_ok(repo.save(trashed_v2).await);
        assert!(unwrap_ok(
            repo.soft_delete("p-trashed", "2026-09-29T10:00:00.000Z")
                .await
        ));

        // Purging the active note must be refused AND keep its preimages intact.
        assert!(!unwrap_ok(repo.purge_deleted("p-active").await));
        {
            let conn = repo.lock().unwrap();
            let active_preimages: i64 = conn
                .query_row(
                    "SELECT count(*) FROM preimages WHERE note_id = 'p-active'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                active_preimages, 1,
                "active note preimages must survive refused purge_deleted"
            );
        }

        // Purging the soft-deleted note removes its row, preimages, tags, and FTS entry.
        assert!(unwrap_ok(repo.purge_deleted("p-trashed").await));
        {
            let conn = repo.lock().unwrap();
            let trashed_preimages: i64 = conn
                .query_row(
                    "SELECT count(*) FROM preimages WHERE note_id = 'p-trashed'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let trashed_tags: i64 = conn
                .query_row(
                    "SELECT count(*) FROM note_tags WHERE note_id = 'p-trashed'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(trashed_preimages, 0);
            assert_eq!(trashed_tags, 0);
        }
        assert!(unwrap_ok(repo.load("p-active").await).is_some());
    }

    #[tokio::test]
    async fn attachments_persist_blobs_on_disk_and_clean_up_on_delete_and_purge() {
        use crate::attachments::{build_rel_path, validate_raw_bytes};

        let tmp = SqliteNoteRepo::open_temp().unwrap();
        let blobs_root = tmp.dir().join("blobs");
        let sample_png: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let sha = validate_raw_bytes("image/png", sample_png).unwrap();

        let make_att = |id: &str, note_id: &str| AttachmentRecord {
            id: id.to_string(),
            note_id: note_id.to_string(),
            mime: "image/png".to_string(),
            byte_size: sample_png.len() as i64,
            sha256: sha.clone(),
            width: Some(16),
            height: Some(16),
            rel_path: build_rel_path(&sha, id, "image/png").unwrap(),
            created_at: "2026-10-01T00:00:00.000Z".to_string(),
        };

        let n_keep = "01J00000000000000000000100";
        let n_single = "01J00000000000000000000101";
        let n_all = "01J00000000000000000000102";
        let n_trash = "01J00000000000000000000103";
        for id in [n_keep, n_single, n_all, n_trash] {
            unwrap_ok(tmp.repo.save(record(id, "T", "B", &[])).await);
        }

        let a_keep = make_att("01J00000000000000000000200", n_keep);
        let a_del = make_att("01J00000000000000000000201", n_keep);
        let a_single = make_att("01J00000000000000000000202", n_single);
        let a_all = make_att("01J00000000000000000000203", n_all);
        let a_trash = make_att("01J00000000000000000000204", n_trash);

        for att in [&a_keep, &a_del, &a_single, &a_all, &a_trash] {
            unwrap_ok(
                tmp.repo
                    .put_attachment(att.clone(), sample_png.to_vec())
                    .await,
            );
            assert!(
                blobs_root.join(&att.rel_path).is_file(),
                "blob file must exist on disk: {}",
                att.rel_path
            );
        }

        // 1. attachment.delete removes DB row AND blob file on disk.
        assert!(unwrap_ok(tmp.repo.delete_attachment(&a_del.id).await));
        assert!(!blobs_root.join(&a_del.rel_path).exists());
        assert!(blobs_root.join(&a_keep.rel_path).is_file());

        // 2. purge_deleted on soft-deleted note removes its blob file on disk.
        unwrap_ok(
            tmp.repo
                .soft_delete(n_single, "2026-10-02T00:00:00.000Z")
                .await,
        );
        // While soft-deleted, read_attachment_blob hides it; file stays until hard purge.
        assert!(unwrap_ok(tmp.repo.read_attachment_blob(&a_single.id)).is_none());
        assert!(blobs_root.join(&a_single.rel_path).is_file());
        assert!(unwrap_ok(tmp.repo.purge_deleted(n_single).await));
        assert!(!blobs_root.join(&a_single.rel_path).exists());

        // 3. purge_trash removes expired trashed note's blob file on disk.
        unwrap_ok(
            tmp.repo
                .soft_delete(n_trash, "2026-01-01T00:00:00.000Z")
                .await,
        );
        assert_eq!(
            unwrap_ok(tmp.repo.purge_trash("2026-10-15T00:00:00.000Z").await),
            1
        );
        assert!(!blobs_root.join(&a_trash.rel_path).exists());

        // 4. purge_all_deleted removes remaining trashed note's blob file on disk.
        unwrap_ok(
            tmp.repo
                .soft_delete(n_all, "2026-10-05T00:00:00.000Z")
                .await,
        );
        assert_eq!(unwrap_ok(tmp.repo.purge_all_deleted().await), 1);
        assert!(!blobs_root.join(&a_all.rel_path).exists());

        // 5. Active note's remaining attachment and blob file are completely untouched.
        assert!(blobs_root.join(&a_keep.rel_path).is_file());
        let blob = unwrap_ok(tmp.repo.read_attachment_blob(&a_keep.id))
            .expect("active attachment readable");
        assert_eq!(blob.bytes, sample_png);
        assert_eq!(unwrap_ok(tmp.repo.list_attachments(n_keep).await).len(), 1);
    }

    // -- Companion progression: lifetime notes and finished actions ----------

    fn note_with(id: &str, title: &str, body: &str) -> NoteRecord {
        record(id, title, body, &[])
    }

    fn note_with_actions(id: &str, actions: &[(&str, bool)]) -> NoteRecord {
        let mut n = record(id, "", "x", &[]);
        let items: Vec<serde_json::Value> = actions
            .iter()
            .enumerate()
            .map(|(i, (aid, done))| {
                serde_json::json!({ "id": aid, "text": "do it", "done": done, "order": i })
            })
            .collect();
        n.meta
            .insert("actions".into(), serde_json::Value::Array(items));
        n
    }

    #[test]
    fn counter_bumps_counts_a_note_on_its_first_save_only() {
        let empty = note_with("n1", "", "");
        let typed = note_with("n1", "", "hi");
        assert_eq!(counter_bumps(None, &empty), (1, 0), "blank notes count too");
        assert_eq!(counter_bumps(Some(&empty), &typed), (0, 0));
        assert_eq!(counter_bumps(Some(&typed), &empty), (0, 0));
        assert_eq!(
            counter_bumps(Some(&empty), &typed),
            (0, 0),
            "emptied and typed again: still once"
        );
    }

    #[test]
    fn counter_bumps_counts_imports_and_their_actions() {
        let mut imported = note_with_actions("n1", &[("a1", false)]);
        imported.legacy_id = Some("legacy-1".into());
        assert_eq!(counter_bumps(None, &imported), (1, 0));
        let mut ticked = note_with_actions("n1", &[("a1", true)]);
        ticked.legacy_id = Some("legacy-1".into());
        assert_eq!(counter_bumps(Some(&imported), &ticked), (0, 1));
    }

    #[test]
    fn counter_bumps_counts_each_action_that_turns_done() {
        let open = note_with_actions("n1", &[("a1", false), ("a2", false)]);
        let one_done = note_with_actions("n1", &[("a1", true), ("a2", false)]);
        let both_done = note_with_actions("n1", &[("a1", true), ("a2", true)]);
        assert_eq!(counter_bumps(Some(&open), &one_done).1, 1);
        assert_eq!(counter_bumps(Some(&one_done), &one_done).1, 0);
        assert_eq!(counter_bumps(Some(&open), &both_done).1, 2);
        assert_eq!(
            counter_bumps(Some(&one_done), &open).1,
            0,
            "switching off never subtracts"
        );
        assert_eq!(
            counter_bumps(Some(&open), &one_done).1,
            1,
            "switching on again counts again"
        );
    }

    #[test]
    fn removing_a_done_action_bumps_nothing() {
        let old = note_with_actions("n1", &[("a1", true)]);
        let mut new = old.clone();
        new.meta["actions"][0]["removed"] = serde_json::json!(true);
        assert_eq!(counter_bumps(Some(&old), &new), (0, 0));
    }

    #[test]
    fn counter_bumps_skips_malformed_actions() {
        let mut bad = note_with("n1", "", "text");
        bad.meta
            .insert("actions".into(), serde_json::json!("not a list"));
        assert_eq!(counter_bumps(None, &bad), (1, 0));
        let mut odd = note_with("n2", "", "text");
        odd.meta.insert(
            "actions".into(),
            serde_json::json!(["loose string", { "done": true }]),
        );
        assert_eq!(
            counter_bumps(None, &odd),
            (1, 0),
            "items without text are skipped"
        );
    }

    #[tokio::test]
    async fn saving_bumps_the_counters_once() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        const N: &str = "01K6PT00000000000000000001";
        unwrap_ok(repo.save(note_with(N, "", "")).await);
        assert_eq!(
            unwrap_ok(repo.counter("notes").await),
            1,
            "a blank note counts"
        );
        unwrap_ok(repo.save(note_with(N, "", "first words")).await);
        unwrap_ok(repo.save(note_with(N, "", "more words")).await);
        unwrap_ok(repo.save(note_with_actions(N, &[("a1", true)])).await);
        assert_eq!(unwrap_ok(repo.counter("notes").await), 1);
        assert_eq!(unwrap_ok(repo.counter("actions_done").await), 1);
        assert_eq!(unwrap_ok(repo.counter("no_such_counter").await), 0);
    }

    #[tokio::test]
    async fn a_capture_counts_as_a_note() {
        let repo = SqliteNoteRepo::open_in_memory().unwrap();
        unwrap_ok(
            repo.save_capture(note_with("01K6PT00000000000000000002", "", "quick"))
                .await,
        );
        assert_eq!(unwrap_ok(repo.counter("notes").await), 1);
        assert_eq!(unwrap_ok(repo.lifetime_captures().await), 1);
    }

    fn seeded_counters(captures: i64) -> (i64, i64) {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate::migrate(&mut conn, PROD_MIGRATIONS).unwrap();
        conn.execute(
            "UPDATE counters SET value = ?1 WHERE name = 'captures'",
            params![captures],
        )
        .unwrap();
        conn.execute_batch(
            r#"INSERT INTO notes (id, rev, title, body, meta, created_at, updated_at, content_hash, legacy_id) VALUES
                 ('a', 1, '', 'text', '{}', 't', 't', 'h', NULL),
                 ('b', 1, 'Title', '', '{"actions":[{"id":"x","text":"call","done":true},{"id":"y","text":"write","done":false},{"id":"w","done":true}]}', 't', 't', 'h', NULL),
                 ('c', 1, '', '   ', '{}', 't', 't', 'h', NULL),
                 ('d', 1, '', 'imported', '{}', 't', 't', 'h', 'legacy-1'),
                 ('e', 1, '', 'odd', '{"actions":"x"}', 't', 't', 'h', NULL),
                 ('f', 1, '', 'odd too', '{"actions":["loose", 5, {"id":"z","text":"send","done":true}]}', 't', 't', 'h', NULL);"#,
        )
        .unwrap();
        seed_counters(&conn).unwrap();
        seed_counters(&conn).unwrap(); // opening twice never re-seeds
        let read = |name: &str| -> i64 {
            conn.query_row(
                "SELECT value FROM counters WHERE name = ?1",
                params![name],
                |r| r.get(0),
            )
            .unwrap()
        };
        (read("notes"), read("actions_done"))
    }

    #[test]
    fn opening_seeds_the_counters_from_what_is_there() {
        // Every stored note counts, blank (c) and imported (d) too: 6.
        assert_eq!(seeded_counters(9), (9, 2), "captures is larger: it wins");
        assert_eq!(
            seeded_counters(1),
            (6, 2),
            "more notes than captures: notes win"
        );
    }

    #[test]
    fn seeding_never_scans_the_notes_again_once_both_counters_exist() {
        // No notes table at all: a seed that still counted notes would fail.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
             INSERT INTO counters VALUES ('captures', 3), ('notes', 5), ('actions_done', 1);",
        )
        .unwrap();
        seed_counters(&conn).expect("seeded stores skip the count");
    }
}
