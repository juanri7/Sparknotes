//! Concurrent-write integration test for the single-writer dispatcher
//! (tasks 7.2, 7.5).
//!
//! Proves that N concurrent IPC writers serialize through the one
//! dispatcher task without lost updates: every write lands, every id is
//! unique, revs advance exactly once per update, and every mutation
//! broadcasts exactly one `note.changed` event.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use neutron::contracts_gen::{
    NoteCreateRequest, NoteUpdateRequest, SettingsPatch, SettingsUpdateRequest, Ulid,
};
use neutron::dispatcher::{spawn_dispatcher, DispatcherHandle, EventSink, HostCommand};

fn ulid_of(id: &str) -> Ulid {
    Ulid::try_from(id).expect("test id is a valid ULID")
}

#[derive(Clone, Default)]
struct RecordingSink {
    events: Arc<Mutex<Vec<(String, Value)>>>,
}

impl RecordingSink {
    fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().expect("events lock").clone()
    }

    fn count(&self, name: &str) -> usize {
        self.events().iter().filter(|(n, _)| n == name).count()
    }
}

#[async_trait::async_trait]
impl EventSink for RecordingSink {
    async fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .expect("events lock")
            .push((event.to_string(), payload));
    }
}

fn ok_id(value: &Value) -> String {
    assert_eq!(
        value.get("ok").and_then(Value::as_bool),
        Some(true),
        "expected ok result, got {value}"
    );
    value
        .get("value")
        .and_then(|v| v.get("id"))
        .and_then(Value::as_str)
        .expect("ok value has id")
        .to_string()
}

fn ok_rev(value: &Value) -> i64 {
    value
        .get("value")
        .and_then(|v| v.get("rev"))
        .and_then(Value::as_i64)
        .expect("ok value has rev")
}

/// 32 concurrent writers each create a note: all succeed, ids are unique,
/// and exactly one `note.changed` event fires per create.
#[tokio::test]
async fn concurrent_creates_all_land_with_unique_ids() {
    let sink = RecordingSink::default();
    let handle = spawn_dispatcher(sink.clone());

    let mut tasks = Vec::new();
    for i in 0..32 {
        let h: DispatcherHandle = handle.clone();
        tasks.push(tokio::spawn(async move {
            h.dispatch(HostCommand::NoteCreate(NoteCreateRequest {
                title: None,
                body: format!("concurrent note {i}"),
                tags: vec![],
            }))
            .await
        }));
    }

    let mut ids = HashSet::new();
    for task in tasks {
        let value = task.await.expect("writer task panicked");
        assert!(ids.insert(ok_id(&value)), "duplicate note id");
    }
    assert_eq!(ids.len(), 32);
    assert_eq!(sink.count("note.changed"), 32);
}

/// 16 writers each create a note then update it twice: revs advance 1→2→3
/// with no lost updates, and the event count matches the mutation count.
#[tokio::test]
async fn concurrent_create_update_sequences_keep_revs() {
    let sink = RecordingSink::default();
    let handle = spawn_dispatcher(sink.clone());

    let mut tasks = Vec::new();
    for i in 0..16 {
        let h: DispatcherHandle = handle.clone();
        tasks.push(tokio::spawn(async move {
            let created = h
                .dispatch(HostCommand::NoteCreate(NoteCreateRequest {
                    title: None,
                    body: format!("note {i}"),
                    tags: vec![],
                }))
                .await;
            let id = ok_id(&created);
            for rev in 1..=2i64 {
                let updated = h
                    .dispatch(HostCommand::NoteUpdate(NoteUpdateRequest {
                        id: ulid_of(&id),
                        rev,
                        title: None,
                        body: Some(format!("note {i} rev {}", rev + 1)),
                        tags: vec![],
                    }))
                    .await;
                assert_eq!(ok_rev(&updated), rev + 1, "rev advances exactly once");
            }
            id
        }));
    }

    let mut ids = HashSet::new();
    for task in tasks {
        let id = task.await.expect("writer task panicked");
        assert!(ids.insert(id), "duplicate note id");
    }
    assert_eq!(ids.len(), 16);
    // 16 creates + 32 updates = 48 mutations = 48 events.
    assert_eq!(sink.count("note.changed"), 48);
}

/// Interleaved settings writes serialize: revs are a gapless 1..=N and
/// each accepted update emits exactly one `settings.changed`. `settings.update`
/// is rev-checked, so each writer re-reads and retries on `stale_proposal`
/// (the contract for a lost race) until its update lands.
#[tokio::test]
async fn concurrent_settings_updates_serialize() {
    let sink = RecordingSink::default();
    let handle = spawn_dispatcher(sink.clone());

    let mut tasks = Vec::new();
    for _ in 0..8 {
        let h: DispatcherHandle = handle.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                let got = h.dispatch(HostCommand::SettingsGet).await;
                let rev = ok_rev(&got);
                let value = h
                    .dispatch(HostCommand::SettingsUpdate(Box::new(
                        SettingsUpdateRequest {
                            rev,
                            patch: SettingsPatch {
                                hotkeys: vec![],
                                timezone: Some("America/Chicago".to_string()),
                                onboarding_completed_at: None,
                                ..Default::default()
                            },
                        },
                    )))
                    .await;
                let stale = value
                    .get("error")
                    .and_then(|e| e.get("class"))
                    .and_then(Value::as_str)
                    == Some("stale_proposal");
                if !stale {
                    return value;
                }
            }
        }));
    }
    for task in tasks {
        let value = task.await.expect("writer task panicked");
        assert_eq!(value.get("ok").and_then(Value::as_bool), Some(true));
    }

    let final_rev = {
        let value = handle.dispatch(HostCommand::SettingsGet).await;
        value
            .get("value")
            .and_then(|v| v.get("rev"))
            .and_then(Value::as_u64)
            .expect("settings has rev")
    };
    assert_eq!(final_rev, 8, "every settings write bumped rev exactly once");
    assert_eq!(sink.count("settings.changed"), 8);
}
