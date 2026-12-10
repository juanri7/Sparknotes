//! Round-trip fixtures (AD-4): the same hand-written JSON the TS contract
//! layer validates in `neutron/contracts/fixtures/` must survive a Rust
//! serde round-trip — deserialize into the generated types, re-serialize,
//! and compare. This proves TS and Rust agree on the wire format.
//!
//! Run: `cargo test --test contracts_roundtrip` (from the neutron workspace).

use neutron::contracts_gen::*;
use neutron::wire::EventEnvelope;
use std::path::PathBuf;

fn fixtures_dir() -> PathBuf {
    // CARGO_MANIFEST_DIR is the src-tauri package dir; the canonical
    // fixtures live in the TS-owned `neutron/contracts/fixtures/`.
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/fixtures")
}

fn load(name: &str) -> serde_json::Value {
    let text = std::fs::read_to_string(fixtures_dir().join(name))
        .unwrap_or_else(|e| panic!("reading fixture {name}: {e}"));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parsing fixture {name}: {e}"))
}

/// Deserialize a fixture into the generated Rust type, re-serialize, and
/// require the JSON to be unchanged.
///
/// Datetimes are compared in canonical RFC3339 form: chrono serializes
/// whole-second instants as `…T12:00:00Z` while a hand-written fixture may
/// spell the same instant `…T12:00:00.000Z`. The wire contract only
/// requires `format: date-time`, so both spellings are the same value;
/// everything else must be byte-identical.
fn roundtrip<T>(name: &str)
where
    T: serde::de::DeserializeOwned + serde::Serialize,
{
    let mut original = load(name);
    let typed: T = serde_json::from_value(original.clone())
        .unwrap_or_else(|e| panic!("{name} fits Rust type: {e}"));
    let mut back = serde_json::to_value(&typed).expect("serializes back to JSON");
    normalize_datetimes(&mut original);
    normalize_datetimes(&mut back);
    assert_eq!(back, original, "{name} survives the Rust serde round-trip");
}

/// Rewrite any RFC3339 datetime string in place to chrono's canonical
/// emission form (`SecondsFormat::AutoSi`, `Z` suffix).
fn normalize_datetimes(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::String(s) => {
            if let Ok(dt) = s.parse::<chrono::DateTime<chrono::Utc>>() {
                *s = dt.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                normalize_datetimes(item);
            }
        }
        serde_json::Value::Object(map) => {
            for v in map.values_mut() {
                normalize_datetimes(v);
            }
        }
        _ => {}
    }
}

#[test]
fn note_create_request_response() {
    roundtrip::<NoteCreateRequest>("note.create.request.json");
    roundtrip::<NoteCreateResponse>("note.create.response.json");
}

#[test]
fn note_get_error_result() {
    roundtrip::<NoteGetResponse>("note.get.error.json");
    // The error fixture must deserialize to the Err variant.
    let typed: NoteGetResponse = serde_json::from_value(load("note.get.error.json")).unwrap();
    assert!(
        matches!(typed, NoteGetResponse::ErrResult { .. }),
        "error fixture is not the Err variant"
    );
}

#[test]
fn hotkey_rebind_request() {
    roundtrip::<HotkeyRebindRequest>("hotkey.rebind.request.json");
    let typed: HotkeyRebindRequest =
        serde_json::from_value(load("hotkey.rebind.request.json")).unwrap();
    assert_eq!(typed.bindings.len(), 2, "PF-2 carries two bindings");
}

#[test]
fn note_changed_event() {
    roundtrip::<EventEnvelope<NoteChangedPayload>>("note.changed.event.json");
}

#[test]
fn system_accessibility_status_and_restart_responses() {
    roundtrip::<SystemAccessibilityStatusResponse>("system.accessibility_status.response.json");
    roundtrip::<SystemRestartResponse>("system.restart.response.json");
}

#[test]
fn attachment_put_request_response() {
    roundtrip::<AttachmentPutRequest>("attachment.put.request.json");
    roundtrip::<AttachmentPutResponse>("attachment.put.response.json");
}
