//! Durable store schema (task 8, AD-9) and the forward-only migration list.
//!
//! Schema v1 tables:
//! - `migrations` — applied `schema_version`s (EP-2, task 4 audit).
//! - `notes` — the durable note rows. `tags`/`meta` ride as JSON text;
//!   `note_tags` is the indexed junction for tag-filtered listings.
//! - `note_fts` — FTS5 index over title/body/tags, kept in sync by triggers.
//! - `proposals` — enrichment proposals awaiting apply/discard (task 6
//!   core owns the semantics; the table is the durable home). v2 adds
//!   `rev` for the `proposal.apply { rev }` optimistic-concurrency check.
//! - `preimages` — previous row snapshots on overwrite, for undo.
//!
//! v6 adds `notes.deleted_at`: a delete is a stamp, purged after 30 days.
//! v9 adds `attachments`: local binary image blobs stored under `<app_data>/blobs`.
//! v10 adds `relations`: `#project` tags and `@` mentions derived from bodies.
//!
//! Forward-compat reservations (task 4, EP-2 — reserved names, NOT tables):
//! `verdict_log` (PF-1 Jev verifier). When a planned feature lands, it adds
//! its table via a forward-only migration; nothing here is scaffolded ahead
//! of time.

/// A migration's Rust step: runs inside the migration's transaction.
pub type Backfill = fn(&rusqlite::Transaction<'_>) -> Result<(), super::StoreError>;

/// A single forward-only migration.
pub struct Migration {
    /// Monotonically increasing version; applied in order, never re-run.
    pub version: u32,
    /// Human name for logs.
    pub name: &'static str,
    /// DDL/DML to apply inside one transaction.
    pub sql: &'static str,
    /// Rust run after `sql` in the same transaction, for a data backfill SQL
    /// cannot express (v10 parses every body).
    pub backfill: Option<Backfill>,
}

/// v1: the full initial schema.
pub const MIGRATION_V1: Migration = Migration {
    version: 1,
    name: "v1 initial schema",
    sql: r#"
CREATE TABLE notes (
    id           TEXT PRIMARY KEY,
    rev          INTEGER NOT NULL,
    title        TEXT NOT NULL DEFAULT '',
    body         TEXT NOT NULL DEFAULT '',
    tags         TEXT NOT NULL DEFAULT '[]',
    meta         TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    legacy_id    TEXT UNIQUE,
    content_hash TEXT NOT NULL
);
CREATE INDEX idx_notes_updated ON notes (updated_at DESC);
CREATE INDEX idx_notes_content_hash ON notes (content_hash);

CREATE TABLE note_tags (
    note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    tag     TEXT NOT NULL,
    PRIMARY KEY (note_id, tag)
);
CREATE INDEX idx_note_tags_tag ON note_tags (tag, note_id);

CREATE VIRTUAL TABLE note_fts USING fts5(
    id UNINDEXED,
    title,
    body,
    tags,
    content = 'notes',
    content_rowid = 'rowid',
    tokenize = 'unicode61'
);
CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
    INSERT INTO note_fts (rowid, id, title, body, tags)
    VALUES (new.rowid, new.id, new.title, new.body, new.tags);
END;
CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, id, title, body, tags)
    VALUES ('delete', old.rowid, old.id, old.title, old.body, old.tags);
END;
CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
    INSERT INTO note_fts (note_fts, rowid, id, title, body, tags)
    VALUES ('delete', old.rowid, old.id, old.title, old.body, old.tags);
    INSERT INTO note_fts (rowid, id, title, body, tags)
    VALUES (new.rowid, new.id, new.title, new.body, new.tags);
END;

CREATE TABLE proposals (
    id         TEXT PRIMARY KEY,
    note_id    TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    payload    TEXT NOT NULL DEFAULT '{}',
    base_rev   INTEGER NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL
);
CREATE INDEX idx_proposals_note ON proposals (note_id);

CREATE TABLE preimages (
    note_id    TEXT NOT NULL,
    rev        INTEGER NOT NULL,
    snapshot   TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (note_id, rev)
);
"#,
    backfill: None,
};

/// Production migration chain. Forward-only: versions only ever grow.
pub const PROD_MIGRATIONS: &[Migration] = &[
    MIGRATION_V1,
    MIGRATION_V2,
    MIGRATION_V3,
    MIGRATION_V4,
    MIGRATION_V5,
    MIGRATION_V6,
    MIGRATION_V7,
    MIGRATION_V8,
    MIGRATION_V9,
    MIGRATION_V10,
];

/// v2 (task 16 review fix): proposal revisioning. `proposals.rev` backs the
/// `proposal.apply { rev }` optimistic-concurrency check — rebases bump it,
/// so a review rendered before a rebase can no longer apply silently.
/// Existing rows default to rev 1, matching the wire `Proposal.rev` the
/// host previously hardcoded.
pub const MIGRATION_V2: Migration = Migration {
    version: 2,
    name: "v2 proposal rev",
    sql: r#"
ALTER TABLE proposals ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
"#,
    backfill: None,
};

/// Current production schema version (for logs and the kill-test harness).
pub const CURRENT_SCHEMA_VERSION: u32 = 10;

/// v3 (task 20, CAP-12/FR-25): chat history. `chat_conversations` and
/// `chat_messages` persist the Ask/chat history the current app keeps only
/// in memory (parity ART-07: no legacy history exists to carry over).
/// `legacy_id` columns are present for idempotent carry-over should a
/// future legacy format appear; they are unused today.
pub const MIGRATION_V3: Migration = Migration {
    version: 3,
    name: "v3 chat history",
    sql: r#"
CREATE TABLE chat_conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    provider_kind TEXT NOT NULL DEFAULT 'byok',
    provider_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    legacy_id TEXT UNIQUE
);
CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    grounding_note_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    seq INTEGER NOT NULL,
    cancelled INTEGER NOT NULL DEFAULT 0,
    legacy_id TEXT UNIQUE
);
CREATE INDEX idx_chat_messages_conv_seq ON chat_messages(conversation_id, seq);
CREATE INDEX idx_chat_conversations_updated ON chat_conversations(updated_at);
"#,
    backfill: None,
};

/// v4 (H16): the lifetime capture counter behind the save moment's
/// `N° 0143`. `capture.save` bumps it in its own transaction; nothing else
/// does, so it never repeats and deletes never lower it. Seeded from the
/// notes already in the store, minus carry-over imports (`legacy_id`),
/// which never count.
pub const MIGRATION_V4: Migration = Migration {
    version: 4,
    name: "v4 lifetime capture counter",
    sql: r#"
CREATE TABLE counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);
INSERT INTO counters (name, value)
    SELECT 'captures', count(*) FROM notes WHERE legacy_id IS NULL;
"#,
    backfill: None,
};

/// v5 (H9): the provider that read the note, so a proposal's review header
/// names it ("Claude suggested 4 changes") instead of guessing from `kind`.
/// Rows saved before this have none and read as the empty string.
pub const MIGRATION_V5: Migration = Migration {
    version: 5,
    name: "v5 proposal provider",
    sql: r#"
ALTER TABLE proposals ADD COLUMN provider_id TEXT NOT NULL DEFAULT '';
"#,
    backfill: None,
};

/// v6 (H17): soft delete, so the delete toast can offer Undo. `note.delete`
/// stamps `deleted_at`; `note.restore` clears it. Lists, counts and search skip
/// stamped rows, and the store hard-purges them after [`TRASH_DAYS`] when it
/// opens. The partial index keeps "how many are deleted" off the main table.
pub const MIGRATION_V6: Migration = Migration {
    version: 6,
    name: "v6 soft delete",
    sql: r#"
ALTER TABLE notes ADD COLUMN deleted_at TEXT;
CREATE INDEX idx_notes_deleted ON notes (deleted_at) WHERE deleted_at IS NOT NULL;
"#,
    backfill: None,
};

/// v7 (AUDIT-03): enforce unique `(conversation_id, seq)` on `chat_messages`
/// so concurrent or faulty appends can never create duplicate sequence numbers.
/// Drops the non-unique v3 index of the same name before creating the unique index.
pub const MIGRATION_V7: Migration = Migration {
    version: 7,
    name: "v7 unique chat message seq",
    sql: r#"
DROP INDEX IF EXISTS idx_chat_messages_conv_seq;
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_conv_seq ON chat_messages (conversation_id, seq);
"#,
    backfill: None,
};

/// v8 (AUDIT-17): maintained `has_actions` flag + partial index for O(k)
/// `list_notes_with_actions`, composite status/created index on `proposals`,
/// narrowed `notes_au` FTS5 trigger (skips rewrites when only `meta` or
/// `deleted_at` changes), and removal of unused `idx_notes_updated` /
/// `idx_notes_content_hash`.
pub const MIGRATION_V8: Migration = Migration {
    version: 8,
    name: "v8 actions partial index, proposal index, narrow fts trigger",
    sql: r#"
ALTER TABLE notes ADD COLUMN has_actions INTEGER NOT NULL DEFAULT 0;
UPDATE notes
SET has_actions = CASE
    WHEN json_valid(meta)
     AND json_type(meta, '$.actions') = 'array'
     AND json_array_length(meta, '$.actions') > 0
    THEN 1
    ELSE 0
END;
CREATE INDEX IF NOT EXISTS idx_notes_has_actions
    ON notes (id DESC)
    WHERE deleted_at IS NULL AND has_actions = 1;
CREATE INDEX IF NOT EXISTS idx_proposals_status_created
    ON proposals (status, created_at DESC, id DESC);
DROP TRIGGER IF EXISTS notes_au;
CREATE TRIGGER notes_au
    AFTER UPDATE OF title, body, tags ON notes
    WHEN old.title IS NOT new.title OR old.body IS NOT new.body OR old.tags IS NOT new.tags
BEGIN
    INSERT INTO note_fts (note_fts, rowid, id, title, body, tags)
    VALUES ('delete', old.rowid, old.id, old.title, old.body, old.tags);
    INSERT INTO note_fts (rowid, id, title, body, tags)
    VALUES (new.rowid, new.id, new.title, new.body, new.tags);
END;
DROP INDEX IF EXISTS idx_notes_updated;
DROP INDEX IF EXISTS idx_notes_content_hash;
"#,
    backfill: None,
};

/// v9 (Wave 2B / Rich Input Phase 1): reserved `attachments` table backing
/// clipboard image paste and local blob storage (`<app_data>/blobs`).
/// `ON DELETE CASCADE` keeps metadata clean when a note is hard-purged; the
/// store also queries `rel_path` prior to hard deletes so orphan blob files
/// on disk are unlinked after commit.
pub const MIGRATION_V9: Migration = Migration {
    version: 9,
    name: "v9 attachments table",
    sql: r#"
CREATE TABLE attachments (
    id         TEXT PRIMARY KEY,
    note_id    TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    mime       TEXT NOT NULL,
    byte_size  INTEGER NOT NULL,
    sha256     TEXT NOT NULL,
    width      INTEGER,
    height     INTEGER,
    rel_path   TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_attachments_note ON attachments (note_id);
"#,
    backfill: None,
};

/// v10 (Wave 4A / Rich Input Phase 3): `relations`, derived from note bodies.
/// `save_note_in` refreshes a note's rows in the same transaction as the note
/// (canonical truth stays the Markdown text, so export / import rebuild them),
/// and the backfill indexes every note already in the store. Body `#tags` are
/// merged into `note_tags` too, so tag listings and counts see them.
pub const MIGRATION_V10: Migration = Migration {
    version: 10,
    name: "v10 relations table",
    sql: r#"
CREATE TABLE relations (
    id             TEXT PRIMARY KEY,
    source_note_id TEXT NOT NULL REFERENCES notes (id) ON DELETE CASCADE,
    target_kind    TEXT NOT NULL,
    target_key     TEXT NOT NULL,
    relation_type  TEXT NOT NULL,
    scope          TEXT NOT NULL,
    block_index    INTEGER,
    block_snippet  TEXT,
    created_at     TEXT NOT NULL
);
CREATE INDEX idx_relations_target ON relations (target_kind, target_key, source_note_id);
CREATE INDEX idx_relations_source ON relations (source_note_id);
"#,
    backfill: Some(super::backfill_relations),
};

/// How long a deleted note stays recoverable before trash purge removes it.
pub const TRASH_DAYS: i64 = 30;

/// Maximum preimages kept per note (undo depth bound).
pub const PREIMAGE_DEPTH: i64 = 50;
