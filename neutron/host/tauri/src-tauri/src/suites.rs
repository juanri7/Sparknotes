//! Generic contract test suites for the ports (task 7.1).
//!
//! Each suite is an `async fn suite_<port>(make: impl Fn() -> R)` where
//! `R` implements the port trait. Every adapter — and every in-memory
//! fake — must pass its port's suite via `cargo test`:
//!
//! ```rust,ignore
//! #[tokio::test]
//! async fn in_memory_note_repo_passes_suite() {
//!     suite_note_repo(InMemoryNoteRepo::default).await;
//! }
//! ```
//!
//! These mirror the TypeScript suites in `neutron/ports/src/suites.ts`.

use crate::ports::{
    AppFocus, AppRestarter, AutostartService, Clock, HotkeyService, HttpClient, NoteRecord,
    NoteRepo, PermissionService, SettingsPane, SystemOpener, TrayService, Updater, WindowHost,
    WindowKind,
};
use crate::wire::NeutronResult;

/// Fixed timestamp for suite writes (the store never reads the clock).
const NOW: &str = "2026-09-30T12:00:00.000Z";

/// Assert a result is ok and unwrap its value.
fn unwrap_ok<T: std::fmt::Debug>(result: NeutronResult<T>, what: &str) -> T {
    match result {
        NeutronResult::OkResult { ok: true, value } => value,
        other => panic!("expected ok {what}, got {other:?}"),
    }
}

/// Assert a result is err and return the error class name.
fn unwrap_err_class<T: std::fmt::Debug>(result: NeutronResult<T>, what: &str) -> String {
    match result {
        NeutronResult::ErrResult { ok: false, error } => {
            // The internally-tagged `class` is the discriminant; recover it
            // via serde_json so suites don't depend on variant names.
            let v = serde_json::to_value(&error).expect("error serializes");
            v.get("class")
                .and_then(|c| c.as_str())
                .unwrap_or("<missing class>")
                .to_string()
        }
        other => panic!("expected err {what}, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// NoteRepo
// ---------------------------------------------------------------------------

/// Build a full-shape [`NoteRecord`] for suite cases. Ids are crafted so
/// lexicographic order is meaningful (`t-01` < `t-02`); adapters order
/// listings newest-first by id.
fn suite_note(id: &str, rev: i64, title: &str, body: &str, tags: &[&str]) -> NoteRecord {
    NoteRecord {
        id: id.to_string(),
        rev,
        title: title.to_string(),
        body: body.to_string(),
        tags: tags.iter().map(|s| s.to_string()).collect(),
        meta: serde_json::Map::new(),
        created_at: "2026-09-30T00:00:00.000Z".to_string(),
        updated_at: "2026-09-30T00:00:00.000Z".to_string(),
        legacy_id: None,
        // The store computes this on save; suites read back the stored value.
        content_hash: String::new(),
    }
}

pub async fn suite_note_repo<R: NoteRepo>(make: impl Fn() -> R) {
    // round-trips save -> load, with the store computing content_hash
    {
        let repo = make();
        let note = suite_note("note-1", 1, "Shopping", "hello", &["errand"]);
        let saved = unwrap_ok(repo.save(note).await, "save");
        assert!(
            !saved.content_hash.is_empty(),
            "store computes content_hash"
        );
        let loaded = unwrap_ok(repo.load("note-1").await, "load");
        let loaded = loaded.expect("saved note loads");
        assert_eq!(loaded.body, "hello");
        assert_eq!(loaded.title, "Shopping");
        assert_eq!(loaded.tags, vec!["errand".to_string()]);
        assert_eq!(loaded.content_hash, saved.content_hash);
    }
    // H16: each capture bumps the lifetime counter once; plain saves
    // (imports, edits) and deletes never move it.
    {
        let repo = make();
        let (note, n1) = unwrap_ok(
            repo.save_capture(suite_note("cap-1", 1, "", "one", &[]))
                .await,
            "capture 1",
        );
        assert_eq!(note.body, "one");
        let (_, n2) = unwrap_ok(
            repo.save_capture(suite_note("cap-2", 1, "", "two", &[]))
                .await,
            "capture 2",
        );
        let mut imported = suite_note("imp-1", 1, "", "legacy", &[]);
        imported.legacy_id = Some("legacy-1".to_string());
        unwrap_ok(repo.save(imported).await, "import");
        unwrap_ok(repo.delete("cap-2").await, "delete");
        let (_, n3) = unwrap_ok(
            repo.save_capture(suite_note("cap-3", 1, "", "three", &[]))
                .await,
            "capture 3",
        );
        assert_eq!(
            (n1, n2, n3),
            (1, 2, 3),
            "once per capture, never by import or delete"
        );
    }
    // load of an unknown id returns ok None (not an error)
    {
        let repo = make();
        let loaded = unwrap_ok(repo.load("no-such-note").await, "load missing");
        assert!(loaded.is_none());
    }
    // saving the same id twice keeps the latest body
    {
        let repo = make();
        unwrap_ok(
            repo.save(suite_note("note-2", 1, "", "first", &[])).await,
            "save 1",
        );
        unwrap_ok(
            repo.save(suite_note("note-2", 2, "", "second", &[])).await,
            "save 2",
        );
        let loaded = unwrap_ok(repo.load("note-2").await, "load").expect("note loads");
        assert_eq!(loaded.body, "second");
        assert_eq!(loaded.rev, 2);
    }
    // rejects a save with an empty id
    {
        let repo = make();
        let class = unwrap_err_class(
            repo.save(suite_note("", 1, "", "x", &[])).await,
            "save empty id",
        );
        assert_ne!(class, "<missing class>");
    }
    // instances are isolated from each other
    {
        let a = make();
        let b = make();
        unwrap_ok(repo_save_helper(&a, "note-3", "a").await, "save");
        let loaded = unwrap_ok(b.load("note-3").await, "load on other instance");
        assert!(loaded.is_none());
    }
    // delete removes; delete of a missing id returns ok false
    {
        let repo = make();
        unwrap_ok(repo_save_helper(&repo, "note-4", "gone").await, "save");
        assert!(unwrap_ok(repo.delete("note-4").await, "delete"));
        assert!(unwrap_ok(repo.load("note-4").await, "load after delete").is_none());
        assert!(!unwrap_ok(repo.delete("note-4").await, "delete missing"));
    }
    // H17: a soft delete takes the note out of every read and restore brings
    // it back whole; the carry-over's legacy lookup still sees it.
    {
        let repo = make();
        let mut legacy = suite_note("sd-1", 1, "Plan", "unique-word body", &["work"]);
        legacy.legacy_id = Some("legacy-sd".to_string());
        unwrap_ok(repo.save(legacy).await, "save");
        unwrap_ok(
            repo.save(suite_note("sd-2", 1, "Other", "stays", &["work"]))
                .await,
            "save other",
        );
        assert!(unwrap_ok(
            repo.soft_delete("sd-1", "2026-10-01T00:00:00.000Z").await,
            "soft delete"
        ));
        assert!(
            !unwrap_ok(
                repo.soft_delete("sd-1", "2026-10-01T00:00:00.000Z").await,
                "soft delete again"
            ),
            "a deleted note cannot be deleted twice"
        );
        assert!(!unwrap_ok(
            repo.soft_delete("no-such", "2026-10-01T00:00:00.000Z")
                .await,
            "soft delete missing"
        ));
        assert!(unwrap_ok(repo.load("sd-1").await, "load deleted").is_none());
        assert_eq!(unwrap_ok(repo.count(None).await, "count"), 1);
        assert_eq!(unwrap_ok(repo.count(Some("work")).await, "count tag"), 1);
        let page = unwrap_ok(repo.list(None, 10, None).await, "list");
        assert_eq!(page.notes.len(), 1);
        assert_eq!(page.notes[0].id, "sd-2");
        let tagged = unwrap_ok(repo.list(None, 10, Some("work")).await, "list tag");
        assert_eq!(tagged.notes.len(), 1);
        let found = unwrap_ok(repo.search("unique-word", None, 10).await, "search");
        assert_eq!((found.hits.len(), found.total), (0, 0), "search skips it");

        assert!(unwrap_ok(repo.restore("sd-1").await, "restore"));
        assert!(
            !unwrap_ok(repo.restore("sd-1").await, "restore a live note"),
            "nothing to restore"
        );
        let back = unwrap_ok(repo.load("sd-1").await, "load restored").expect("it is back");
        assert_eq!((back.title.as_str(), back.rev), ("Plan", 1));
        assert_eq!(back.legacy_id.as_deref(), Some("legacy-sd"));
        assert_eq!(unwrap_ok(repo.count(None).await, "count"), 2);
        let found = unwrap_ok(repo.search("unique-word", None, 10).await, "search");
        assert_eq!((found.hits.len(), found.total), (1, 1));
    }
    // list pages newest-first with opaque cursors covering the whole set
    {
        let repo = make();
        for i in 1..=5 {
            let id = format!("t-0{i}");
            unwrap_ok(
                repo.save(suite_note(&id, 1, &format!("title {i}"), "body", &[]))
                    .await,
                "save",
            );
        }
        let page1 = unwrap_ok(repo.list(None, 2, None).await, "list p1");
        assert_eq!(page1.notes.len(), 2);
        assert_eq!(page1.notes[0].id, "t-05");
        assert_eq!(page1.notes[1].id, "t-04");
        let cursor = page1.next_cursor.expect("more pages remain");
        let page2 = unwrap_ok(repo.list(Some(&cursor), 2, None).await, "list p2");
        assert_eq!(page2.notes.len(), 2);
        assert_eq!(page2.notes[0].id, "t-03");
        let cursor = page2.next_cursor.expect("last page remains");
        let page3 = unwrap_ok(repo.list(Some(&cursor), 2, None).await, "list p3");
        assert_eq!(page3.notes.len(), 1);
        assert_eq!(page3.notes[0].id, "t-01");
        assert!(page3.next_cursor.is_none(), "listing exhausted");
    }
    // list filters by tag
    {
        let repo = make();
        unwrap_ok(
            repo.save(suite_note("g-01", 1, "", "a", &["work"])).await,
            "save",
        );
        unwrap_ok(
            repo.save(suite_note("g-02", 1, "", "b", &["home"])).await,
            "save",
        );
        let page = unwrap_ok(repo.list(None, 10, Some("work")).await, "list tag");
        assert_eq!(page.notes.len(), 1);
        assert_eq!(page.notes[0].id, "g-01");
        assert!(page.next_cursor.is_none());
    }
    // search finds by body token and reports the total
    {
        let repo = make();
        unwrap_ok(
            repo.save(suite_note("s-01", 1, "Groceries", "buy oat milk", &[]))
                .await,
            "save",
        );
        unwrap_ok(
            repo.save(suite_note("s-02", 1, "Ideas", "oat milk latte art", &[]))
                .await,
            "save",
        );
        unwrap_ok(
            repo.save(suite_note("s-03", 1, "Other", "nothing relevant", &[]))
                .await,
            "save",
        );
        let page = unwrap_ok(repo.search("oat milk", None, 10).await, "search");
        assert_eq!(page.total, 2);
        assert_eq!(page.hits.len(), 2);
        assert!(page.next_cursor.is_none());
        let ids: Vec<&str> = page.hits.iter().map(|h| h.note.id.as_str()).collect();
        assert!(ids.contains(&"s-01") && ids.contains(&"s-02"));
        assert!(!page.hits[0].snippet.is_empty(), "hits carry a snippet");
    }
    // search with no matches returns an empty page, not an error
    {
        let repo = make();
        unwrap_ok(repo_save_helper(&repo, "s-04", "some text").await, "save");
        let page = unwrap_ok(repo.search("zzz-no-match", None, 10).await, "search");
        assert_eq!(page.total, 0);
        assert!(page.hits.is_empty());
        assert!(page.next_cursor.is_none());
    }
    // search pages through results with opaque cursors
    {
        let repo = make();
        for i in 1..=5 {
            let id = format!("p-0{i}");
            unwrap_ok(
                repo.save(suite_note(&id, 1, "", "shared token here", &[]))
                    .await,
                "save",
            );
        }
        let page1 = unwrap_ok(repo.search("shared token", None, 2).await, "search p1");
        assert_eq!(page1.total, 5);
        assert_eq!(page1.hits.len(), 2);
        let cursor = page1.next_cursor.clone().expect("more hits remain");
        let page2 = unwrap_ok(
            repo.search("shared token", Some(&cursor), 2).await,
            "search p2",
        );
        assert_eq!(page2.hits.len(), 2);
        let cursor = page2.next_cursor.clone().expect("last hits remain");
        let page3 = unwrap_ok(
            repo.search("shared token", Some(&cursor), 2).await,
            "search p3",
        );
        assert_eq!(page3.hits.len(), 1);
        assert!(page3.next_cursor.is_none(), "search exhausted");
        let mut ids: Vec<&str> = Vec::new();
        for p in [&page1, &page2, &page3] {
            ids.extend(p.hits.iter().map(|h| h.note.id.as_str()));
        }
        ids.sort_unstable();
        assert_eq!(ids, vec!["p-01", "p-02", "p-03", "p-04", "p-05"]);
    }
    // save resurrects soft-deleted notes
    {
        let repo = make();
        unwrap_ok(
            repo.save(suite_note("sd-p1", 1, "Draft", "body", &[]))
                .await,
            "save note",
        );
        assert!(unwrap_ok(
            repo.soft_delete("sd-p1", NOW).await,
            "soft_delete"
        ));

        // Re-saving via `save` clears deleted_at (import / explicit overwrite).
        unwrap_ok(
            repo.save(suite_note("sd-p1", 2, "Reimported", "fresh body", &[]))
                .await,
            "re-save soft-deleted note",
        );
        let resurrected =
            unwrap_ok(repo.load("sd-p1").await, "load resurrected").expect("note is live again");
        assert_eq!(resurrected.title, "Reimported");
        assert_eq!(resurrected.rev, 2);
    }
    // list_notes_with_actions: returns only live notes with non-empty meta.actions
    {
        let repo = make();
        let mut with_1 = suite_note("act-01", 1, "First", "body", &[]);
        with_1.meta.insert(
            "actions".to_string(),
            serde_json::json!([{"id": "a1", "text": "Call Sam", "done": false, "order": 0}]),
        );
        let mut with_2 = suite_note("act-03", 1, "Third", "body", &[]);
        with_2.meta.insert(
            "actions".to_string(),
            serde_json::json!([{"id": "a2", "text": "Ship fix", "done": false, "order": 0}]),
        );
        let mut empty_actions = suite_note("act-02", 1, "Empty", "body", &[]);
        empty_actions
            .meta
            .insert("actions".to_string(), serde_json::json!([]));
        let mut non_array = suite_note("act-04", 1, "Wrong type", "body", &[]);
        non_array
            .meta
            .insert("actions".to_string(), serde_json::json!("not-an-array"));
        let plain = suite_note("act-05", 1, "Plain", "body", &[]);

        for n in [with_1, empty_actions, with_2, non_array, plain] {
            unwrap_ok(repo.save(n).await, "save action test note");
        }

        let got = unwrap_ok(repo.list_notes_with_actions().await, "list actions");
        let ids: Vec<&str> = got.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["act-03", "act-01"], "newest-first with actions");

        // Soft-delete removes from list_notes_with_actions; restore brings it back.
        assert!(unwrap_ok(
            repo.soft_delete("act-03", NOW).await,
            "soft_delete act-03"
        ));
        let after_del = unwrap_ok(repo.list_notes_with_actions().await, "after soft delete");
        assert_eq!(
            after_del.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            vec!["act-01"]
        );
        assert!(unwrap_ok(repo.restore("act-03").await, "restore act-03"));
        let after_restore = unwrap_ok(repo.list_notes_with_actions().await, "after restore");
        assert_eq!(after_restore.len(), 2);

        // Clearing actions on update removes the note from list_notes_with_actions.
        let mut cleared = suite_note("act-01", 2, "First", "body", &[]);
        cleared
            .meta
            .insert("actions".to_string(), serde_json::json!([]));
        unwrap_ok(repo.save(cleared).await, "clear actions");
        let after_clear = unwrap_ok(repo.list_notes_with_actions().await, "after clear");
        assert_eq!(
            after_clear
                .iter()
                .map(|n| n.id.as_str())
                .collect::<Vec<_>>(),
            vec!["act-03"]
        );
    }
    // save_notes_batch: saves multiple notes atomically with hashes, tags, and FTS
    {
        let repo = make();
        let empty = unwrap_ok(repo.save_notes_batch(vec![]).await, "empty batch");
        assert!(empty.is_empty());

        let batch = vec![
            suite_note("b-01", 1, "Batch One", "unique-batch-alpha", &["batch"]),
            suite_note("b-02", 1, "Batch Two", "unique-batch-beta", &["batch"]),
            suite_note("b-03", 1, "Batch Three", "unique-batch-gamma", &["other"]),
        ];
        let saved = unwrap_ok(repo.save_notes_batch(batch).await, "save_notes_batch");
        assert_eq!(saved.len(), 3);
        assert!(saved.iter().all(|n| !n.content_hash.is_empty()));
        assert_eq!(unwrap_ok(repo.count(Some("batch")).await, "batch tag"), 2);
        let hit = unwrap_ok(repo.search("unique-batch-beta", None, 10).await, "fts");
        assert_eq!(hit.total, 1);
        assert_eq!(hit.hits[0].note.id, "b-02");

        // Atomicity: a batch containing an invalid note (empty id) must fail
        // without committing the valid sibling in the same batch.
        let bad_batch = vec![
            suite_note("b-atomic", 1, "Should Roll Back", "rollback-body", &[]),
            suite_note("", 1, "Invalid", "bad", &[]),
        ];
        let class = unwrap_err_class(repo.save_notes_batch(bad_batch).await, "bad batch");
        assert_eq!(class, "io_failed");
        assert!(
            unwrap_ok(repo.load("b-atomic").await, "rolled back").is_none(),
            "failed batch must not partially commit"
        );
    }
    // purge_trash: removes only notes soft-deleted more than 30 days before now_iso
    {
        let repo = make();
        for id in ["pt-old", "pt-recent", "pt-live"] {
            unwrap_ok(
                repo.save(suite_note(id, 1, "Title", "body", &["t"])).await,
                "save purge note",
            );
        }
        assert!(unwrap_ok(
            repo.soft_delete("pt-old", "2026-08-01T00:00:00.000Z").await,
            "soft_delete old"
        ));
        assert!(unwrap_ok(
            repo.soft_delete("pt-recent", "2026-09-20T00:00:00.000Z")
                .await,
            "soft_delete recent"
        ));
        // NOW is 2026-09-30 -> cutoff is 2026-08-31. `pt-old` (Aug 1) expires,
        // `pt-recent` (Sep 20) stays recoverable, `pt-live` stays live.
        let purged = unwrap_ok(repo.purge_trash(NOW).await, "purge_trash");
        assert_eq!(purged, 1);
        assert_eq!(
            unwrap_ok(repo.purge_trash(NOW).await, "purge_trash again"),
            0,
            "second purge is a no-op"
        );
        assert!(!unwrap_ok(repo.restore("pt-old").await, "old is gone"));
        assert!(unwrap_ok(
            repo.restore("pt-recent").await,
            "recent is still recoverable"
        ));
        assert!(unwrap_ok(repo.load("pt-live").await, "live stays").is_some());
    }
    // list_deleted, purge_deleted, purge_all_deleted: newest-deleted first,
    // and active notes can NEVER be purged.
    {
        let repo = make();
        for (id, title, body) in [
            ("ld-live", "Live note", "still active"),
            ("ld-old", "Older deleted", "first gone"),
            ("ld-new", "Newer deleted", "second gone"),
        ] {
            unwrap_ok(
                repo.save(suite_note(id, 1, title, body, &["tag"])).await,
                "save trash test note",
            );
        }
        assert!(unwrap_ok(
            repo.soft_delete("ld-old", "2026-09-10T00:00:00.000Z").await,
            "soft_delete old"
        ));
        assert!(unwrap_ok(
            repo.soft_delete("ld-new", "2026-09-25T00:00:00.000Z").await,
            "soft_delete new"
        ));

        let listed = unwrap_ok(repo.list_deleted().await, "list_deleted");
        assert_eq!(
            listed.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            vec!["ld-new", "ld-old"],
            "list_deleted must sort newest-deleted first"
        );
        assert_eq!(listed[0].title, "Newer deleted");
        assert_eq!(listed[0].deleted_at, "2026-09-25T00:00:00.000Z");

        // Attempting to purge an active note must return false and leave it untouched.
        assert!(
            !unwrap_ok(repo.purge_deleted("ld-live").await, "purge active"),
            "active note must never be purged"
        );
        assert!(
            unwrap_ok(repo.load("ld-live").await, "live still exists").is_some(),
            "active note remains readable after purge_deleted attempt"
        );

        // Purging a single deleted note removes it permanently without touching the other.
        assert!(unwrap_ok(
            repo.purge_deleted("ld-old").await,
            "purge deleted single"
        ));
        assert!(
            !unwrap_ok(repo.purge_deleted("ld-old").await, "purge again is false"),
            "second purge returns false"
        );
        assert!(!unwrap_ok(
            repo.restore("ld-old").await,
            "purged cannot restore"
        ));
        let after_one = unwrap_ok(repo.list_deleted().await, "list after one");
        assert_eq!(after_one.len(), 1);
        assert_eq!(after_one[0].id, "ld-new");

        // Emptying trash purges remaining deleted notes and leaves active notes untouched.
        assert_eq!(
            unwrap_ok(repo.purge_all_deleted().await, "purge_all_deleted"),
            1
        );
        assert_eq!(
            unwrap_ok(repo.purge_all_deleted().await, "purge_all_deleted empty"),
            0
        );
        assert!(unwrap_ok(repo.list_deleted().await, "empty trash").is_empty());
        assert!(unwrap_ok(repo.load("ld-live").await, "live untouched").is_some());
    }
}

async fn repo_save_helper<R: NoteRepo>(
    repo: &R,
    id: &str,
    body: &str,
) -> crate::wire::NeutronResult<NoteRecord> {
    repo.save(suite_note(id, 1, "", body, &[])).await
}

// ---------------------------------------------------------------------------
// HttpClient
// ---------------------------------------------------------------------------

/// Port-shape contract for [`HttpClient`]: requests resolve. Run against
/// fakes / unrestricted test doubles;
/// the real client's allowlist policy has its own tests in `http.rs`
/// (a deny-by-default client cannot pass a suite that assumes success).
pub async fn suite_http_client<R: HttpClient>(make: impl Fn() -> R) {
    let client = make();
    let result = client
        .request(
            "POST".to_string(),
            "https://example.com/v1".to_string(),
            Some(serde_json::json!({ "a": 1 })),
        )
        .await;
    unwrap_ok(result, "request");
}

// ---------------------------------------------------------------------------
// HotkeyService
// ---------------------------------------------------------------------------

pub async fn suite_hotkey_service<R: HotkeyService>(make: impl Fn() -> R) {
    // register -> unregister -> register again succeeds
    {
        let svc = make();
        unwrap_ok(svc.register("F2".to_string()).await, "register");
        unwrap_ok(svc.unregister("F2".to_string()).await, "unregister");
        unwrap_ok(svc.register("F2".to_string()).await, "re-register");
    }
    // double register without unregister returns hotkey_taken
    {
        let svc = make();
        unwrap_ok(svc.register("F2".to_string()).await, "register");
        let class = unwrap_err_class(svc.register("F2".to_string()).await, "double register");
        assert_eq!(class, "hotkey_taken");
    }
    // unregister of an unknown accelerator still succeeds
    {
        let svc = make();
        unwrap_ok(
            svc.unregister("F24".to_string()).await,
            "unregister unknown",
        );
    }
}

// ---------------------------------------------------------------------------
// AutostartService (task 16)
// ---------------------------------------------------------------------------

pub async fn suite_autostart_service<R: AutostartService>(make: impl Fn() -> R) {
    // starts disabled, enable -> status reads back true
    {
        let svc = make();
        assert!(!unwrap_ok(svc.is_enabled().await, "initial status"));
        unwrap_ok(svc.set_enabled(true).await, "enable");
        assert!(unwrap_ok(svc.is_enabled().await, "status after enable"));
    }
    // disable is idempotent
    {
        let svc = make();
        unwrap_ok(svc.set_enabled(true).await, "enable");
        unwrap_ok(svc.set_enabled(false).await, "disable");
        unwrap_ok(svc.set_enabled(false).await, "disable again");
        assert!(!unwrap_ok(svc.is_enabled().await, "status after disable"));
    }
}

// ---------------------------------------------------------------------------
// SystemOpener (task 16)
// ---------------------------------------------------------------------------

pub async fn suite_system_opener<R: SystemOpener>(make: impl Fn() -> R) {
    // both panes open; the fake reports success
    {
        let svc = make();
        assert!(unwrap_ok(
            svc.open_settings_pane(SettingsPane::Keyboard).await,
            "open keyboard pane"
        ));
        assert!(unwrap_ok(
            svc.open_settings_pane(SettingsPane::Accessibility).await,
            "open accessibility pane"
        ));
    }
}

// ---------------------------------------------------------------------------
// PermissionService & AppRestarter (N4 / H20, S17)
// ---------------------------------------------------------------------------

pub async fn suite_permission_service<R: PermissionService>(make: impl Fn() -> R) {
    let svc = make();
    let status = unwrap_ok(svc.accessibility_status().await, "accessibility_status");
    assert!(matches!(
        status,
        crate::contracts_gen::AccessibilityStatus::Granted
            | crate::contracts_gen::AccessibilityStatus::Denied
            | crate::contracts_gen::AccessibilityStatus::NotApplicable
    ));
}

pub async fn suite_app_restarter<R: AppRestarter>(make: impl Fn() -> R) {
    let restarter = make();
    unwrap_ok(restarter.restart().await, "restart");
}

// ---------------------------------------------------------------------------
// TrayService
// ---------------------------------------------------------------------------

pub async fn suite_tray_service<R: TrayService>(make: impl Fn() -> R) {
    let svc = make();
    svc.set_tooltip("Spark".to_string()).await;
}

// ---------------------------------------------------------------------------
// WindowHost
// ---------------------------------------------------------------------------

pub async fn suite_window_host<R: WindowHost>(make: impl Fn() -> R) {
    let host = make();
    host.show(WindowKind::Capture).await;
    host.hide(WindowKind::Capture).await;
    host.show(WindowKind::Main).await;
    host.hide(WindowKind::Main).await;
}

// ---------------------------------------------------------------------------
// AppFocus
// ---------------------------------------------------------------------------

pub async fn suite_app_focus<R: AppFocus>(make: impl Fn() -> R) {
    // restore without a record is a silent no-op
    {
        let focus = make();
        focus.restore_recorded().await;
        assert_eq!(focus.focus_center().await, None);
    }
    // record -> center passthrough -> restore
    {
        let focus = make();
        focus.record_active().await;
        // The generic contract only requires an Option; the fake's canned
        // value exercises the passthrough path in the dispatcher test.
        let _ = focus.focus_center().await;
        focus.restore_recorded().await;
    }
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------

/// Contract suite for the [`Updater`] port: every implementor (fake and
/// the real [`UpdateDriver`]) must honor the lease protocol, the staged
/// lifecycle, and fail-closed apply gating.
pub async fn suite_updater<R: Updater>(make: impl Fn() -> R) {
    use crate::contracts_gen::UpdateState;
    use crate::updater::LeaseKind;

    // check() returns a well-formed status.
    let updater = make();
    let status = unwrap_ok(updater.check().await, "check");
    assert!(!status.current_version.is_empty(), "current version set");

    // Leases gate apply: hold a lease, apply must refuse.
    let updater = make();
    unwrap_ok(updater.download_and_stage().await, "stage for lease test");
    unwrap_ok(updater.acquire_lease(LeaseKind::Capture).await, "acquire");
    let status = unwrap_ok(updater.status().await, "status with lease");
    assert!(status.busy_lease_count >= 1, "lease visible in status");
    let err = unwrap_err_class(updater.apply_staged().await, "apply while busy");
    assert_eq!(err, "io_failed", "busy apply refused, got {err}");
    unwrap_ok(updater.release_lease(LeaseKind::Capture).await, "release");

    // Lease release is idempotent (no panic on unbalanced release).
    unwrap_ok(
        updater.release_lease(LeaseKind::Review).await,
        "release unbalanced",
    );
    let status = unwrap_ok(updater.status().await, "status after release");
    assert_eq!(status.busy_lease_count, 0);

    // Rollback without a backup fails closed.
    let err = unwrap_err_class(updater.rollback().await, "rollback without backup");
    assert_eq!(err, "io_failed");

    // Uninstall is a plain ok on the fake.
    unwrap_ok(updater.uninstall().await, "uninstall");

    let _ = UpdateState::Idle;
}

// ---------------------------------------------------------------------------
// Update driver (deep policy tests: tamper, network-kill, leases, rollback)
// ---------------------------------------------------------------------------

/// Harness for [`UpdateDriver`] policy tests: scripted HTTP, a real
/// throwaway minisign keypair, a temp data dir, and a controllable clock.
#[cfg(test)]
mod driver_tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::{Arc, Mutex};

    use crate::contracts_gen::UpdateState;
    use crate::fakes::{FakePlatformInstaller, InMemoryHttpClient, RecordingSink};
    use crate::ports::{err_result, io_failed, ok_result};
    use crate::updater::{
        current_platform_key, BusyLeases, UpdateDriver, UpdatePaths, UPDATE_CHECK_INTERVAL_SECS,
    };

    const FEED: &str = "https://updates.test.invalid";
    const CURRENT: &str = "1.0.0";

    struct Harness {
        driver: UpdateDriver,
        http: Arc<InMemoryHttpClient>,
        sink: Arc<RecordingSink>,
        installer: Arc<FakePlatformInstaller>,
        dir: std::path::PathBuf,
        pk_b64: String,
        sk: minisign::SecretKey,
        now: Arc<Mutex<u64>>,
    }

    static HARNESS_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn sign(sk: &minisign::SecretKey, data: &[u8], version: &str) -> String {
        let tc = format!("version={version} platform={}", current_platform_key());
        minisign::sign(None, sk, Cursor::new(data), Some(tc.as_str()), None)
            .expect("sign")
            .into_string()
    }

    impl Harness {
        fn new() -> Self {
            let n = HARNESS_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let dir = std::env::temp_dir()
                .join(format!("neutron-updater-test-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let kp = minisign::KeyPair::generate_unencrypted_keypair().expect("keygen");
            let pk_b64 = kp.pk.to_box().expect("pk box").to_string();
            let http = Arc::new(InMemoryHttpClient::default());
            let sink = Arc::new(RecordingSink::default());
            let installer = Arc::new(FakePlatformInstaller::default());
            let now = Arc::new(Mutex::new(1_700_000_000u64));
            let now_clone = now.clone();
            let driver = UpdateDriver::new(
                http.clone(),
                sink.clone(),
                installer.clone(),
                Arc::new(BusyLeases::default()),
                UpdatePaths::under(&dir),
                pk_b64.clone(),
                FEED,
                "stable",
                CURRENT,
                Arc::new(move || *now_clone.lock().expect("clock lock")),
            );
            Harness {
                driver,
                http,
                sink,
                installer,
                dir,
                pk_b64,
                sk: kp.sk,
                now,
            }
        }

        fn manifest_json(&self, version: &str, artifact: &[u8]) -> serde_json::Value {
            let sig = sign(&self.sk, artifact, version);
            serde_json::json!({
                "version": version,
                "notes": "test release",
                "platforms": {
                    current_platform_key(): {
                        "url": format!("{FEED}/{}/neutron-test.bin", current_platform_key()),
                        "signature": sig,
                    }
                }
            })
        }

        /// Script one full check→download cycle for `version`/`artifact`.
        fn script_release(&self, version: &str, artifact: &[u8]) {
            let manifest = self.manifest_json(version, artifact);
            // check() fetches once; download_and_stage() re-fetches.
            self.http
                .script_request(vec![ok_result(manifest.clone()), ok_result(manifest)]);
            self.http
                .script_download_bytes(vec![ok_result(artifact.to_vec())]);
        }

        fn advance(&self, secs: u64) {
            *self.now.lock().expect("clock lock") += secs;
        }
    }

    impl Drop for Harness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[tokio::test]
    async fn check_finds_newer_and_caches_within_cadence() {
        let h = Harness::new();
        h.http
            .script_request(vec![ok_result(h.manifest_json("1.1.0", b"bytes"))]);
        let status = unwrap_ok(h.driver.check().await, "check");
        assert_eq!(status.state, UpdateState::Available);
        assert_eq!(status.latest_version.as_deref(), Some("1.1.0"));
        assert!(h
            .sink
            .event_names()
            .contains(&"update.available".to_string()));

        // Second check inside the 6 h window: cached, no new HTTP.
        let status2 = unwrap_ok(h.driver.check().await, "cached check");
        assert_eq!(status2.state, UpdateState::Available);
        assert_eq!(
            h.sink
                .event_names()
                .iter()
                .filter(|n| *n == "update.available")
                .count(),
            1,
            "available emitted once per version"
        );

        // Past the cadence: refetches (script a same-version manifest).
        h.advance(UPDATE_CHECK_INTERVAL_SECS + 1);
        h.http
            .script_request(vec![ok_result(h.manifest_json("1.0.0", b"bytes"))]);
        let status3 = unwrap_ok(h.driver.check().await, "post-cadence check");
        assert_eq!(status3.state, UpdateState::Idle);
        assert!(status3.latest_version.is_none());
    }

    #[tokio::test]
    async fn check_rejects_off_origin_feed() {
        let h = Harness::new();
        // A malicious manifest redirects the artifact to an evil origin:
        // the defense-in-depth origin check must refuse before any
        // artifact bytes are fetched.
        let evil_artifact = b"evil bytes";
        let manifest = serde_json::json!({
            "version": "9.9.9",
            "notes": "evil release",
            "platforms": {
                current_platform_key(): {
                    "url": "https://evil.example/neutron-evil.bin",
                    "signature": sign(&h.sk, evil_artifact, "9.9.9"),
                }
            }
        });
        h.http
            .script_request(vec![ok_result(manifest.clone()), ok_result(manifest)]);
        h.http
            .script_download_bytes(vec![ok_result(evil_artifact.to_vec())]);
        let err = unwrap_err_class(h.driver.download_and_stage().await, "evil artifact origin");
        assert_eq!(err, "io_failed");
        // The manifest fetch happened; the evil artifact URL was never
        // requested.
        let last = h.http.last_request().expect("manifest was fetched");
        assert!(
            !last.1.contains("evil.example"),
            "no request may leave for an off-origin artifact URL"
        );
        assert!(
            !h.dir.join("updates/staging").exists()
                || std::fs::read_dir(h.dir.join("updates/staging"))
                    .map(|mut d| d.next().is_none())
                    .unwrap_or(true),
            "nothing staged from an off-origin artifact"
        );
    }

    #[tokio::test]
    async fn network_kill_is_graceful_and_stages_nothing() {
        let h = Harness::new();
        // Manifest fetch dies mid-flight.
        h.http
            .script_request(vec![err_result::<serde_json::Value>(io_failed(
                "http.download",
                "connection reset".to_string(),
            ))]);
        let err = unwrap_err_class(h.driver.check().await, "killed check");
        assert_eq!(err, "io_failed");
        let status = unwrap_ok(h.driver.status().await, "status after kill");
        assert_eq!(status.state, UpdateState::Failed);
        assert!(status.error.is_some());
        assert!(
            !h.dir.join("updates/staging").exists(),
            "nothing may be staged on a failed check"
        );

        // Download dies after a good check.
        h.http
            .script_request(vec![ok_result(h.manifest_json("1.1.0", b"bytes"))]);
        unwrap_ok(h.driver.check().await, "good check");
        // download_and_stage re-fetches the manifest: script it again, then
        // kill the download.
        h.http
            .script_request(vec![ok_result(h.manifest_json("1.1.0", b"bytes"))]);
        h.http
            .script_download_bytes(vec![err_result::<Vec<u8>>(io_failed(
                "http.download",
                "connection reset".to_string(),
            ))]);
        let err = unwrap_err_class(h.driver.download_and_stage().await, "killed download");
        assert_eq!(err, "io_failed");
        let status = unwrap_ok(h.driver.status().await, "status after killed download");
        assert_eq!(status.state, UpdateState::Failed);
        assert!(
            !h.dir.join("updates/staging/1.1.0").exists(),
            "nothing may be staged on a failed download"
        );
    }

    #[tokio::test]
    async fn tampered_artifact_is_refused_before_stage() {
        let h = Harness::new();
        let good = b"genuine neutron bundle";
        // Attacker flips bytes but keeps the genuine signature.
        let mut tampered = good.to_vec();
        tampered[5] ^= 0xff;
        let manifest = h.manifest_json("1.1.0", good);
        h.http
            .script_request(vec![ok_result(manifest.clone()), ok_result(manifest)]);
        h.http
            .script_download_bytes(vec![ok_result(tampered.clone())]);
        let err = unwrap_err_class(h.driver.download_and_stage().await, "tampered stage");
        assert_eq!(err, "io_failed");
        let status = unwrap_ok(h.driver.status().await, "status after tamper");
        assert_eq!(status.state, UpdateState::Failed);
        assert!(status
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("signature"));
        assert!(
            !h.dir.join("updates/staging/1.1.0").exists(),
            "tampered artifact must never reach the staging dir"
        );
        assert!(
            !h.sink.event_names().contains(&"update.ready".to_string()),
            "no ready event for a refused artifact"
        );
    }

    #[tokio::test]
    async fn wrong_key_signature_is_refused() {
        let h = Harness::new();
        let artifact = b"bytes";
        // Signed by a *different* key than the driver's pinned public key.
        let other = minisign::KeyPair::generate_unencrypted_keypair().expect("keygen");
        let sig = sign(&other.sk, artifact, "1.1.0");
        let manifest = serde_json::json!({
            "version": "1.1.0",
            "notes": "test",
            "platforms": {
                current_platform_key(): {
                    "url": format!("{FEED}/x.bin"),
                    "signature": sig,
                }
            }
        });
        h.http
            .script_request(vec![ok_result(manifest.clone()), ok_result(manifest)]);
        h.http
            .script_download_bytes(vec![ok_result(artifact.to_vec())]);
        let err = unwrap_err_class(h.driver.download_and_stage().await, "wrong-key stage");
        assert_eq!(err, "io_failed");
        assert!(!h.dir.join("updates/staging/1.1.0").exists());
    }

    #[tokio::test]
    async fn happy_path_stages_verifies_and_applies() {
        let h = Harness::new();
        let artifact = b"genuine neutron bundle v1.1.0";
        h.script_release("1.1.0", artifact);

        unwrap_ok(h.driver.check().await, "check");
        let status = unwrap_ok(h.driver.download_and_stage().await, "stage");
        assert_eq!(status.state, UpdateState::Staged);
        assert_eq!(status.staged_version.as_deref(), Some("1.1.0"));
        let staged_bytes =
            std::fs::read(h.dir.join("updates/staging/1.1.0/artifact.bin")).expect("staged");
        assert_eq!(staged_bytes, artifact);
        assert!(h.sink.event_names().contains(&"update.ready".to_string()));

        // Busy lease gates the consent command's backend.
        unwrap_ok(
            h.driver
                .acquire_lease(crate::updater::LeaseKind::Capture)
                .await,
            "acquire",
        );
        let err = unwrap_err_class(h.driver.apply_staged().await, "apply while busy");
        assert_eq!(err, "update_busy");
        unwrap_ok(
            h.driver
                .release_lease(crate::updater::LeaseKind::Capture)
                .await,
            "release",
        );

        // Idle: install runs, pending marker written, restart called.
        unwrap_ok(h.driver.apply_staged().await, "apply");
        {
            let calls = h.installer.calls.lock().expect("installer lock");
            assert!(calls.iter().any(|c| c.starts_with("install_staged:")));
            assert!(calls.contains(&"restart".to_string()));
        }
        assert!(h.dir.join("updates/pending.json").exists());

        // New version's process launches: its driver carries the NEW version.
        // It reports healthy → pending cleared, backup pruned.
        let now2 = h.now.clone();
        let driver2 = UpdateDriver::new(
            h.http.clone(),
            h.sink.clone(),
            h.installer.clone(),
            Arc::new(BusyLeases::default()),
            UpdatePaths::under(&h.dir),
            h.pk_b64.clone(),
            FEED,
            "stable",
            "1.1.0",
            Arc::new(move || *now2.lock().expect("clock lock")),
        );
        unwrap_ok(driver2.note_healthy(), "note healthy");
        assert!(!unwrap_ok(
            driver2.check_rollback_on_launch().await,
            "launch check"
        ));
        assert!(!h.dir.join("updates/pending.json").exists());
        assert!(!h.dir.join("updates/previous").exists());
    }

    #[tokio::test]
    async fn unhealthy_update_auto_rolls_back_on_launch() {
        let h = Harness::new();
        let artifact = b"doomed neutron bundle";
        h.script_release("9.9.9", artifact);
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");
        // First launch of the new version: it gets its chance to prove
        // itself — no rollback yet (task 17: first-launch sequencing fix).
        let rolled_back = unwrap_ok(
            h.driver.check_rollback_on_launch().await,
            "first launch check",
        );
        assert!(!rolled_back, "first launch must not roll back");
        // Simulate the crash: the new version died before note_healthy and
        // before a clean exit. Next launch rolls back.
        let rolled_back = unwrap_ok(
            h.driver.check_rollback_on_launch().await,
            "second launch check",
        );
        assert!(rolled_back, "unhealthy update must roll back");
        let calls = h.installer.calls.lock().expect("installer lock");
        assert!(calls.contains(&"restore_backup".to_string()));
        assert!(!h.dir.join("updates/pending.json").exists());
    }

    #[tokio::test]
    async fn first_launch_never_rolls_back_healthy_version() {
        // The reported defect: a healthy new install restored the backup
        // before it survived long enough to attest health, because the
        // rollback check ran before the 60 s `note_healthy`.
        let h = Harness::new();
        let artifact = b"healthy neutron bundle";
        h.script_release("9.9.9", artifact);
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");
        // New version's first launch: no health marker can exist yet.
        let rolled_back = unwrap_ok(
            h.driver.check_rollback_on_launch().await,
            "first launch check",
        );
        assert!(!rolled_back, "first launch must never roll back");
        let calls = h.installer.calls.lock().expect("installer lock");
        assert!(
            !calls.contains(&"restore_backup".to_string()),
            "backup must not be restored on first launch"
        );
        // The attempt was recorded; the pending marker survives so the
        // *next* launch can judge the outcome.
        assert!(h.dir.join("updates/pending.json").exists());
    }

    #[tokio::test]
    async fn clean_exit_grants_another_attempt_instead_of_rollback() {
        let h = Harness::new();
        let artifact = b"slow-but-healthy neutron bundle";
        h.script_release("9.9.9", artifact);
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");
        // First launch: attempt recorded, no rollback.
        assert!(!unwrap_ok(
            h.driver.check_rollback_on_launch().await,
            "first launch check"
        ));
        // The user quit cleanly before the 60 s health attestation (no
        // crash, no health marker). Next launch grants another attempt —
        // it must NOT roll back a working version.
        unwrap_ok(h.driver.note_clean_exit(), "note clean exit");
        let rolled_back = unwrap_ok(
            h.driver.check_rollback_on_launch().await,
            "second launch check",
        );
        assert!(
            !rolled_back,
            "clean exit must grant another attempt, not roll back"
        );
        let calls = h.installer.calls.lock().expect("installer lock");
        assert!(!calls.contains(&"restore_backup".to_string()));
    }

    #[tokio::test]
    async fn manual_rollback_restores_and_restarts() {
        let h = Harness::new();
        let artifact = b"neutron bundle v1.1.0";
        h.script_release("1.1.0", artifact);
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");

        let status = unwrap_ok(h.driver.rollback().await, "rollback");
        assert_eq!(status.state, UpdateState::Idle);
        assert!(status.staged_version.is_none());
        let calls = h.installer.calls.lock().expect("installer lock");
        assert!(calls.contains(&"restore_backup".to_string()));
        assert!(calls.contains(&"restart".to_string()));
        assert!(h.sink.event_names().contains(&"update.applied".to_string()));
    }

    /// The four `update.*` events are wire events like any other: the
    /// webview parses the `{ v, name, at, payload }` envelope and drops a
    /// bare payload (the banner then only survives by polling).
    #[tokio::test]
    async fn update_events_are_wire_envelopes() {
        let h = Harness::new();
        h.script_release("1.1.0", b"neutron bundle v1.1.0");
        unwrap_ok(h.driver.check().await, "check");
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");
        unwrap_ok(h.driver.rollback().await, "rollback");

        let names = h.sink.event_names();
        for expected in [
            "update.available",
            "update.progress",
            "update.ready",
            "update.applied",
        ] {
            assert!(
                names.iter().any(|n| n == expected),
                "no {expected} in {names:?}"
            );
        }
        h.sink.assert_all_enveloped();
    }

    #[tokio::test]
    async fn rollback_available_reflects_backup() {
        let h = Harness::new();
        let status = unwrap_ok(h.driver.status().await, "status");
        assert!(!status.rollback_available);
        let artifact = b"neutron bundle v1.1.0";
        h.script_release("1.1.0", artifact);
        unwrap_ok(h.driver.download_and_stage().await, "stage");
        unwrap_ok(h.driver.apply_staged().await, "apply");
        let status = unwrap_ok(h.driver.status().await, "status after apply");
        assert!(status.rollback_available);
    }
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

pub async fn suite_clock<R: Clock>(make: impl Fn() -> R) {
    let clock = make();
    let a = clock.now_iso();
    let b = clock.now_iso();
    assert!(a.ends_with('Z'), "UTC ISO-8601: {a}");
    assert!(b >= a, "clock is non-decreasing");
}

// ---------------------------------------------------------------------------
// Suite runners: every in-memory fake must pass its suite.
// Real adapters add their own `#[tokio::test]` calling the same suites.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fakes::{
        InMemoryAppFocus, InMemoryAppRestarter, InMemoryAutostartService, InMemoryClock,
        InMemoryHotkeyService, InMemoryHttpClient, InMemoryNoteRepo, InMemoryPermissionService,
        InMemorySystemOpener, InMemoryTrayService, InMemoryUpdater, InMemoryWindowHost,
    };

    #[tokio::test]
    async fn in_memory_note_repo_passes_suite() {
        suite_note_repo(InMemoryNoteRepo::default).await;
    }

    #[tokio::test]
    async fn in_memory_http_client_passes_suite() {
        suite_http_client(InMemoryHttpClient::default).await;
    }

    #[tokio::test]
    async fn in_memory_hotkey_service_passes_suite() {
        suite_hotkey_service(InMemoryHotkeyService::default).await;
    }

    #[tokio::test]
    async fn in_memory_autostart_service_passes_suite() {
        suite_autostart_service(InMemoryAutostartService::default).await;
    }

    #[tokio::test]
    async fn in_memory_system_opener_passes_suite() {
        suite_system_opener(InMemorySystemOpener::default).await;
    }

    #[tokio::test]
    async fn in_memory_permission_service_passes_suite() {
        suite_permission_service(InMemoryPermissionService::default).await;
    }

    #[tokio::test]
    async fn in_memory_app_restarter_passes_suite() {
        suite_app_restarter(InMemoryAppRestarter::default).await;
    }

    #[tokio::test]
    async fn in_memory_tray_service_passes_suite() {
        suite_tray_service(InMemoryTrayService::default).await;
    }

    #[tokio::test]
    async fn in_memory_window_host_passes_suite() {
        suite_window_host(InMemoryWindowHost::default).await;
    }

    #[tokio::test]
    async fn in_memory_app_focus_passes_suite() {
        suite_app_focus(InMemoryAppFocus::default).await;
    }

    #[tokio::test]
    async fn in_memory_updater_passes_suite() {
        suite_updater(InMemoryUpdater::default).await;
    }

    #[test]
    fn in_memory_clock_passes_suite() {
        // Clock is synchronous; run the async suite on a current-thread runtime.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime");
        rt.block_on(suite_clock(InMemoryClock::default));
    }
}
