//! Wire envelopes shared by every command and event (AD-4).
//!
//! The JSON Schema document — and therefore the generated
//! [`crate::contracts_gen`] types — covers domain types, per-command
//! request/response pairs, and event *payloads*. The two mechanical
//! envelopes below are declared in the TS contract layer
//! (`neutronResult()` in `contracts/src/errors.ts`, `EventEnvelopeSchema`
//! in `contracts/src/events.ts`) and mirrored here so the host builds
//! them as typed values instead of hand-rolled JSON.
//!
//! Their wire shapes are pinned by the round-trip fixtures
//! (`neutron/contracts/fixtures/`): `{ ok: true, value }` /
//! `{ ok: false, error }` and `{ v, name, at, payload }`.

use serde::{Deserialize, Serialize};

use crate::contracts_gen::NeutronError;

/// Current IPC major version (mirrors the TS `IPC_VERSION`, AD-4).
/// Lives here (task 13) so tauri-free modules like `enrich` can stamp
/// event envelopes without depending on the Tauri-bound dispatcher.
pub const IPC_VERSION: u32 = 1;

/// Wrap an event payload in the wire envelope `{ v, name, at, payload }`.
///
/// Every event the webview receives must be enveloped: `parseEvent` (and
/// the capture entry's `summonSourceOf`) reject a bare payload. The
/// dispatcher's event loop, enrichment, carry-over and the updater all emit
/// through the same `EventSink`, which forwards the value as-is, so each
/// emitter wraps with this.
/// The Tauri channel a contract event travels on. Tauri 2 accepts only
/// `[A-Za-z0-9-/:_]` in event names, so the dotted contract name
/// (`note.changed`) is sent as `note:changed`. The envelope keeps the contract
/// name; the UI listens through the same mapping (`toEventChannel`).
pub fn tauri_channel(name: &str) -> String {
    name.replace('.', ":")
}

/// Emit an enveloped contract event to every window. A failed emit is logged,
/// never dropped silently: a bad channel name once lost every event.
pub fn emit_contract_event<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    name: &str,
    wire: serde_json::Value,
) {
    use tauri::Emitter;
    if let Err(e) = app.emit(&tauri_channel(name), wire) {
        tracing::warn!(event = "event.emit.failed", name, error = %e, "event not delivered");
    }
}

pub fn envelope(name: &str, payload: serde_json::Value) -> serde_json::Value {
    let env = EventEnvelope {
        v: IPC_VERSION,
        name: name.to_string(),
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        payload,
    };
    serde_json::to_value(env).expect("event envelope serializes")
}

/// Wire result envelope: `{ ok: true, value } | { ok: false, error }`.
///
/// Matches the TS `neutronResult()` shape, including field order. The
/// `Serialize` impl requires `T: Serialize` (enforced by the derive);
/// types like [`crate::ports::Secret`] that deliberately lack `Serialize`
/// can still travel in a `NeutronResult` in-process — they just can never
/// be serialized to the wire.
#[derive(Serialize, Debug)]
#[serde(untagged)]
pub enum NeutronResult<T> {
    OkResult { ok: bool, value: T },
    ErrResult { error: NeutronError, ok: bool },
}

/// Wire event envelope: `{ v, name, at, payload }`.
///
/// `P` is the event payload type (e.g. [`crate::contracts_gen::NoteChangedPayload`]
/// or `serde_json::Value` when the payload is built dynamically).
#[derive(Serialize, Deserialize, Debug)]
pub struct EventEnvelope<P> {
    pub v: u32,
    pub name: String,
    pub at: String,
    pub payload: P,
}

#[cfg(test)]
mod channel_tests {
    use super::tauri_channel;

    /// Tauri 2's rule (`tauri/src/event/event_name.rs`, `is_event_name_valid`,
    /// crate-private): an event name outside it makes `emit` fail and
    /// `listen` reject, so the event never reaches a window.
    fn tauri_accepts(name: &str) -> bool {
        name.chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '/' || c == ':' || c == '_')
    }

    #[test]
    fn every_contract_event_travels_on_a_channel_tauri_accepts() {
        // contracts/src/events.ts EventRegistry; the TS test covers it by name.
        for name in [
            "note.changed",
            "proposal.changed",
            "settings.changed",
            "capture.summoned",
            "hotkey.status",
            "enrich.progress",
            "enrich.done",
            "carryover.progress",
            "update.available",
            "update.progress",
            "update.ready",
            "update.applied",
        ] {
            assert!(
                !tauri_accepts(name),
                "{name} is dotted: Tauri rejects it raw"
            );
            assert!(tauri_accepts(&tauri_channel(name)), "{name}");
        }
        assert_eq!(tauri_channel("note.changed"), "note:changed");
    }
}
