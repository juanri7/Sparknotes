//! Forward-only migration runner (EP-2, task 8.2).
//!
//! The `migrations` table records every applied `schema_version`. The runner
//! applies, in one transaction each, every migration newer than the stored
//! maximum. Migrations never roll back and never re-run: re-opening a store
//! is idempotent.

use rusqlite::{Connection, OptionalExtension};

use super::schema::Migration;
use crate::ports::io_failed;

/// Error type for store open/migration failures. Mapped to `io_failed`
/// [`NeutronResult`]s at the port boundary.
#[derive(Debug)]
pub struct StoreError {
    pub op: &'static str,
    pub message: String,
}

impl StoreError {
    pub fn new(op: &'static str, message: impl Into<String>) -> Self {
        Self {
            op,
            message: message.into(),
        }
    }

    pub fn neutron_error(&self) -> crate::contracts_gen::NeutronError {
        io_failed(self.op, self.message.clone())
    }
}

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.op, self.message)
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError::new("store.sqlite", e.to_string())
    }
}

/// Current UTC ISO-8601 timestamp for store bookkeeping rows.
pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Read the highest applied schema version (0 when the store is fresh).
pub fn current_version(conn: &Connection) -> Result<u32, StoreError> {
    ensure_migrations_table(conn)?;
    let v: Option<u32> = conn
        .query_row("SELECT MAX(schema_version) FROM migrations", [], |row| {
            row.get(0)
        })
        .optional()?
        .flatten();
    Ok(v.unwrap_or(0))
}

fn ensure_migrations_table(conn: &Connection) -> Result<(), StoreError> {
    // NOTE: the column is `schema_version` (snake_case), not the
    // `schemaVersion` spelling in the Task Master task text. SQL identifiers
    // are conventionally snake_case; this is the deliberate spelling and
    // every query in this module uses it.
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS migrations (
            schema_version INTEGER PRIMARY KEY,
            applied_at     TEXT NOT NULL
        )",
    )?;
    Ok(())
}

/// Apply every migration newer than the stored version, in order.
/// Returns the schema version after migration. Idempotent.
pub fn migrate(conn: &mut Connection, migrations: &[Migration]) -> Result<u32, StoreError> {
    let mut version = current_version(conn)?;
    // Collect first: the filter borrows `version`, which the loop assigns.
    let pending: Vec<&Migration> = migrations.iter().filter(|m| m.version > version).collect();
    for m in pending {
        let tx = conn.transaction()?;
        tx.execute_batch(m.sql).map_err(|e| {
            StoreError::new(
                "store.migrate",
                format!("migration v{} ({}) failed: {e}", m.version, m.name),
            )
        })?;
        if let Some(backfill) = m.backfill {
            backfill(&tx).map_err(|e| {
                StoreError::new(
                    "store.migrate",
                    format!("migration v{} ({}) backfill failed: {e}", m.version, m.name),
                )
            })?;
        }
        tx.execute(
            "INSERT INTO migrations (schema_version, applied_at) VALUES (?1, ?2)",
            rusqlite::params![m.version, now_iso()],
        )?;
        tx.commit()?;
        version = m.version;
    }
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::super::schema::{Migration, MIGRATION_V1};
    use super::*;

    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory db");
        conn.pragma_update(None, "journal_mode", "WAL")
            .expect("pragma");
        conn
    }

    /// Synthetic v2 used only to prove the runner's forward-only behavior:
    /// "migration test v1→v2 with added field" (task 8 test strategy).
    const MIGRATION_V2_TEST: Migration = Migration {
        version: 2,
        name: "test-only: probe column",
        sql: "ALTER TABLE notes ADD COLUMN probe_flag INTEGER NOT NULL DEFAULT 0;",
        backfill: None,
    };

    #[test]
    fn migrate_is_idempotent_and_forward_only() {
        let mut conn = mem_conn();
        assert_eq!(migrate(&mut conn, &[MIGRATION_V1]).unwrap(), 1);
        // Re-running is a no-op.
        assert_eq!(migrate(&mut conn, &[MIGRATION_V1]).unwrap(), 1);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM migrations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn migrate_v1_to_v2_adds_field_and_keeps_data() {
        let mut conn = mem_conn();
        assert_eq!(migrate(&mut conn, &[MIGRATION_V1]).unwrap(), 1);
        conn.execute(
            "INSERT INTO notes (id, rev, title, body, created_at, updated_at, content_hash)
             VALUES ('n1', 1, 't', 'b', '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z', 'h')",
            [],
        )
        .unwrap();

        // A fresh handle at v1 migrates forward to v2.
        assert_eq!(
            migrate(&mut conn, &[MIGRATION_V1, MIGRATION_V2_TEST]).unwrap(),
            2
        );
        let flag: i64 = conn
            .query_row("SELECT probe_flag FROM notes WHERE id = 'n1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(flag, 0, "added column defaults on existing rows");
        let title: String = conn
            .query_row("SELECT title FROM notes WHERE id = 'n1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(title, "t", "existing data survives the migration");

        // And it stays at v2 on re-run (never re-applies).
        assert_eq!(
            migrate(&mut conn, &[MIGRATION_V1, MIGRATION_V2_TEST]).unwrap(),
            2
        );
    }

    #[test]
    fn migrate_prod_v1_to_v2_adds_proposal_rev() {
        // Task 16 review fix: the production v2 migration adds
        // proposals.rev; pre-existing proposals default to rev 1 (matching
        // the wire Proposal.rev the host previously hardcoded).
        use super::super::schema::{CURRENT_SCHEMA_VERSION, PROD_MIGRATIONS};
        let mut conn = mem_conn();
        assert_eq!(migrate(&mut conn, &[MIGRATION_V1]).unwrap(), 1);
        conn.execute(
            "INSERT INTO notes (id, rev, title, body, created_at, updated_at, content_hash)
             VALUES ('n1', 1, 't', 'b', '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z', 'h')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO proposals (id, note_id, kind, payload, base_rev, status, created_at)
             VALUES ('p1', 'n1', 'enrich', '{}', 1, 'pending', '2026-09-30T00:00:00.000Z')",
            [],
        )
        .unwrap();
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let rev: i64 = conn
            .query_row("SELECT rev FROM proposals WHERE id = 'p1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(rev, 1, "existing proposals default to rev 1");
        // And it stays at v2 on re-run (never re-applies).
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
    }

    #[test]
    fn migrate_v4_seeds_the_capture_counter_without_imports() {
        use super::super::schema::{MIGRATION_V2, MIGRATION_V3, PROD_MIGRATIONS};
        let mut conn = mem_conn();
        migrate(&mut conn, &[MIGRATION_V1, MIGRATION_V2, MIGRATION_V3]).unwrap();
        conn.execute_batch(
            "INSERT INTO notes (id, rev, created_at, updated_at, content_hash)
               VALUES ('a', 1, 't', 't', 'h'), ('b', 1, 't', 't', 'h');
             INSERT INTO notes (id, rev, created_at, updated_at, content_hash, legacy_id)
               VALUES ('c', 1, 't', 't', 'h', 'legacy-1');",
        )
        .unwrap();
        migrate(&mut conn, PROD_MIGRATIONS).unwrap();
        let captures: i64 = conn
            .query_row(
                "SELECT value FROM counters WHERE name = 'captures'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            captures, 2,
            "seeded from the store's notes, imports excluded"
        );
    }

    #[test]
    fn migrate_v5_adds_the_proposal_provider_and_keeps_old_rows() {
        // H9: proposals saved before v5 read as the empty provider; new ones
        // carry the provider that read the note.
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        migrate(
            &mut conn,
            &[MIGRATION_V1, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO notes (id, rev, created_at, updated_at, content_hash)
               VALUES ('n1', 1, 't', 't', 'h');
             INSERT INTO proposals (id, note_id, kind, payload, base_rev, status, created_at)
               VALUES ('p1', 'n1', 'enrich', '{}', 1, 'pending', 't');",
        )
        .unwrap();
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let old: String = conn
            .query_row(
                "SELECT provider_id FROM proposals WHERE id = 'p1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old, "", "an old proposal has no recorded provider");
        conn.execute(
            "INSERT INTO proposals (id, note_id, kind, provider_id, payload, base_rev, status, created_at)
             VALUES ('p2', 'n1', 'enrich', 'claude-acp', '{}', 1, 'pending', 't')",
            [],
        )
        .unwrap();
        let new: String = conn
            .query_row(
                "SELECT provider_id FROM proposals WHERE id = 'p2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(new, "claude-acp");
        // Never re-applies.
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
    }

    #[test]
    fn migrate_v6_adds_soft_delete_and_keeps_every_note_live() {
        // H17: notes stored before v6 have no delete mark.
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5,
            PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        migrate(
            &mut conn,
            &[
                MIGRATION_V1,
                MIGRATION_V2,
                MIGRATION_V3,
                MIGRATION_V4,
                MIGRATION_V5,
            ],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO notes (id, rev, created_at, updated_at, content_hash)
               VALUES ('n1', 1, 't', 't', 'h');",
        )
        .unwrap();
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let marked: i64 = conn
            .query_row(
                "SELECT count(*) FROM notes WHERE deleted_at IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(marked, 0, "an old note is live");
    }

    #[test]
    fn migrate_v6_to_v7_enforces_unique_chat_message_seq() {
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5,
            MIGRATION_V6, PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        assert_eq!(
            migrate(
                &mut conn,
                &[
                    MIGRATION_V1,
                    MIGRATION_V2,
                    MIGRATION_V3,
                    MIGRATION_V4,
                    MIGRATION_V5,
                    MIGRATION_V6,
                ],
            )
            .unwrap(),
            6
        );
        conn.execute_batch(
            "INSERT INTO chat_conversations (id, title, provider_kind, provider_id, created_at, updated_at)
               VALUES ('c1', 'T', 'byok', 'deepseek', 't', 't');
             INSERT INTO chat_messages (id, conversation_id, role, content, grounding_note_ids, created_at, seq)
               VALUES ('m1', 'c1', 'user', 'hi', '[]', 't', 0);",
        )
        .unwrap();
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        // Existing chat message survives.
        let content: String = conn
            .query_row(
                "SELECT content FROM chat_messages WHERE id = 'm1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(content, "hi");
        // Duplicate (conversation_id, seq) is now rejected by the unique index.
        let dup = conn.execute(
            "INSERT INTO chat_messages (id, conversation_id, role, content, grounding_note_ids, created_at, seq)
             VALUES ('m2', 'c1', 'assistant', 'dup', '[]', 't', 0)",
            [],
        );
        assert!(dup.is_err(), "duplicate (conversation_id, seq) must fail");
        // Re-running migration is idempotent.
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
    }

    #[test]
    fn migrate_v7_to_v8_backfills_has_actions_narrows_fts_and_updates_indexes() {
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5,
            MIGRATION_V6, MIGRATION_V7, PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        assert_eq!(
            migrate(
                &mut conn,
                &[
                    MIGRATION_V1,
                    MIGRATION_V2,
                    MIGRATION_V3,
                    MIGRATION_V4,
                    MIGRATION_V5,
                    MIGRATION_V6,
                    MIGRATION_V7,
                ],
            )
            .unwrap(),
            7
        );
        conn.execute_batch(
            r#"
            INSERT INTO notes (id, rev, title, body, tags, meta, created_at, updated_at, content_hash)
              VALUES
                ('n_with', 1, 'Act', 'body1', '[]', '{"actions":[{"id":"a1","text":"Do","done":false,"order":0}]}', 't', 't', 'h1'),
                ('n_empty', 1, 'Empty', 'body2', '[]', '{"actions":[]}', 't', 't', 'h2'),
                ('n_bad', 1, 'Bad', 'body3', '[]', '{"actions":"not-an-array"}', 't', 't', 'h3'),
                ('n_none', 1, 'None', 'body4', '[]', '{}', 't', 't', 'h4');
            "#,
        )
        .unwrap();

        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );

        let flag = |id: &str| -> i64 {
            conn.query_row("SELECT has_actions FROM notes WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .unwrap()
        };
        assert_eq!(flag("n_with"), 1);
        assert_eq!(flag("n_empty"), 0);
        assert_eq!(flag("n_bad"), 0);
        assert_eq!(flag("n_none"), 0);

        let has_index = |name: &str| -> bool {
            conn.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                [name],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
                == 1
        };
        assert!(has_index("idx_notes_has_actions"));
        assert!(has_index("idx_proposals_status_created"));
        assert!(!has_index("idx_notes_updated"));
        assert!(!has_index("idx_notes_content_hash"));

        let trigger_sql: String = conn
            .query_row(
                "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'notes_au'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            trigger_sql.contains("AFTER UPDATE OF title, body, tags"),
            "unexpected trigger SQL: {trigger_sql}"
        );

        // Updating meta / deleted_at and updating title/body keeps FTS5 valid.
        conn.execute(
            "UPDATE notes SET meta = '{}', has_actions = 0 WHERE id = 'n_with'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE notes SET deleted_at = '2026-10-01T00:00:00.000Z' WHERE id = 'n_empty'",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE notes SET title = 'Renamed', body = 'searchable-new-term' WHERE id = 'n_none'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO note_fts(note_fts) VALUES('integrity-check')",
            [],
        )
        .unwrap();
        let hits: i64 = conn
            .query_row(
                "SELECT count(*) FROM note_fts WHERE note_fts MATCH '\"searchable-new-term\"'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(hits, 1);

        // Idempotent on re-run.
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
    }

    #[test]
    fn migrate_v8_to_v9_creates_attachments_table_and_cascade_index() {
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5,
            MIGRATION_V6, MIGRATION_V7, MIGRATION_V8, PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        assert_eq!(
            migrate(
                &mut conn,
                &[
                    MIGRATION_V1,
                    MIGRATION_V2,
                    MIGRATION_V3,
                    MIGRATION_V4,
                    MIGRATION_V5,
                    MIGRATION_V6,
                    MIGRATION_V7,
                    MIGRATION_V8,
                ],
            )
            .unwrap(),
            8
        );
        conn.execute(
            "INSERT INTO notes (id, rev, title, body, created_at, updated_at, content_hash)
             VALUES ('01J00000000000000000000001', 1, 'T', 'B', 't', 't', 'h')",
            [],
        )
        .unwrap();

        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        assert_eq!(CURRENT_SCHEMA_VERSION, 10);

        let has_index: i64 = conn
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_attachments_note'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_index, 1, "idx_attachments_note must exist");

        conn.execute(
            "INSERT INTO attachments (id, note_id, mime, byte_size, sha256, width, height, rel_path, created_at)
             VALUES ('01J00000000000000000000002', '01J00000000000000000000001', 'image/png', 8,
                     'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 1,
                     'aa/01J00000000000000000000002.png', '2026-10-01T00:00:00.000Z')",
            [],
        )
        .unwrap();

        // ON DELETE CASCADE clears attachment metadata when the note is hard-deleted.
        conn.execute(
            "DELETE FROM notes WHERE id = '01J00000000000000000000001'",
            [],
        )
        .unwrap();
        let remaining: i64 = conn
            .query_row("SELECT count(*) FROM attachments", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            remaining, 0,
            "ON DELETE CASCADE must remove attachment rows"
        );

        // Idempotent on re-run.
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
    }

    #[test]
    fn migrate_v9_to_v10_creates_relations_and_backfills_every_note() {
        use super::super::schema::{
            CURRENT_SCHEMA_VERSION, MIGRATION_V2, MIGRATION_V3, MIGRATION_V4, MIGRATION_V5,
            MIGRATION_V6, MIGRATION_V7, MIGRATION_V8, MIGRATION_V9, PROD_MIGRATIONS,
        };
        let mut conn = mem_conn();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        let v9 = [
            MIGRATION_V1,
            MIGRATION_V2,
            MIGRATION_V3,
            MIGRATION_V4,
            MIGRATION_V5,
            MIGRATION_V6,
            MIGRATION_V7,
            MIGRATION_V8,
            MIGRATION_V9,
        ];
        assert_eq!(migrate(&mut conn, &v9).unwrap(), 9);
        conn.execute_batch(
            "INSERT INTO notes (id, rev, title, body, created_at, updated_at, content_hash)
             VALUES ('01J00000000000000000000001', 1, 'Plan', '- ask @bob about #alpha', 't1', 't1', 'h');
             INSERT INTO notes (id, rev, title, body, created_at, updated_at, content_hash)
             VALUES ('01J00000000000000000000002', 1, 'Bob', '@carol', 't2', 't2', 'h');",
        )
        .unwrap();

        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        assert_eq!(CURRENT_SCHEMA_VERSION, 10);

        let rows: Vec<(String, String, String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT source_note_id, target_kind, target_key, scope FROM relations
                     ORDER BY source_note_id, target_kind",
                )
                .unwrap();
            let it = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap();
            it.collect::<Result<_, _>>().unwrap()
        };
        let s = |v: &str| v.to_string();
        assert_eq!(
            rows,
            vec![
                // `@bob` answers to the note titled "Bob".
                (
                    s("01J00000000000000000000001"),
                    s("note"),
                    s("01J00000000000000000000002"),
                    s("block")
                ),
                (
                    s("01J00000000000000000000001"),
                    s("project"),
                    s("alpha"),
                    s("block")
                ),
                (
                    s("01J00000000000000000000002"),
                    s("person"),
                    s("carol"),
                    s("note")
                ),
            ]
        );
        let tagged: i64 = conn
            .query_row(
                "SELECT count(*) FROM note_tags WHERE tag = 'alpha'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tagged, 1, "backfill merges body #tags into note_tags");

        // Idempotent on re-run: the backfill does not run twice.
        assert_eq!(
            migrate(&mut conn, PROD_MIGRATIONS).unwrap(),
            CURRENT_SCHEMA_VERSION
        );
        let count: i64 = conn
            .query_row("SELECT count(*) FROM relations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 3);
    }

    #[test]
    fn migrate_skips_already_newer_chain() {
        // A store migrated with the longer chain is untouched by the
        // shorter one — versions never move backwards.
        let mut conn = mem_conn();
        migrate(&mut conn, &[MIGRATION_V1, MIGRATION_V2_TEST]).unwrap();
        assert_eq!(migrate(&mut conn, &[MIGRATION_V1]).unwrap(), 2);
    }
}
