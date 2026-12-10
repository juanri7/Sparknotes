//! Global hotkey (re)binding (task 16, CAP-13 / FR-28).
//!
//! The atomic swap rule: a rebind is `register(new)` *before*
//! `unregister(old)`. If any new accelerator fails to register (the OS or
//! another app holds it), every accelerator registered in this call is
//! rolled back and the old bindings stay active — there is never a state
//! where no hotkey is registered. The caller surfaces the failure as the
//! contract `hotkey_taken` error, which is never silent.
//!
//! This module is tauri-free: it reasons only about the [`HotkeyService`]
//! port, so the swap semantics are pinned by the standalone harness.

use crate::contracts_gen::{HotkeyBinding, HotkeyBindingAction, NeutronError};
use crate::ports::{err_result, hotkey_taken, io_failed, ok_result, HotkeyService};
use crate::wire::NeutronResult;

/// What a pressed accelerator does: the action of the saved binding whose
/// keys match (case-insensitively, as the OS parser treats them). A key with
/// no binding opens capture, which is what every hotkey did before Open Spark.
pub fn action_for(bindings: &[HotkeyBinding], accelerator: &str) -> HotkeyBindingAction {
    bindings
        .iter()
        .find(|b| b.keys.as_str().eq_ignore_ascii_case(accelerator))
        .map(|b| b.action)
        .unwrap_or(HotkeyBindingAction::CaptureQuick)
}

fn action_name(action: HotkeyBindingAction) -> &'static str {
    match action {
        HotkeyBindingAction::CaptureQuick => "New capture",
        HotkeyBindingAction::AppToggle => "Open Spark",
    }
}

/// The shape a rebind must have: exactly one New capture binding, at most one
/// Open Spark binding, and no key used twice (two bindings on one key would
/// register once and do only one job).
pub fn validate_bindings(bindings: &[HotkeyBinding]) -> Result<(), NeutronError> {
    let count = |a: HotkeyBindingAction| bindings.iter().filter(|b| b.action == a).count();
    if count(HotkeyBindingAction::CaptureQuick) != 1 {
        return Err(io_failed(
            "hotkey.rebind",
            "exactly one New capture shortcut is required",
        ));
    }
    if count(HotkeyBindingAction::AppToggle) > 1 {
        return Err(io_failed(
            "hotkey.rebind",
            "only one Open Spark shortcut is allowed",
        ));
    }
    for (i, b) in bindings.iter().enumerate() {
        if let Some(first) = bindings[..i]
            .iter()
            .find(|a| a.keys.as_str().eq_ignore_ascii_case(b.keys.as_str()))
        {
            return Err(io_failed(
                "hotkey.rebind",
                format!(
                    "{} is already the {} shortcut",
                    b.keys.as_str(),
                    action_name(first.action)
                ),
            ));
        }
    }
    Ok(())
}

/// Atomically swap the registered hotkey set from `old` to `new`.
///
/// - Accelerators present in both sets are untouched (re-registering an
///   already-held accelerator would report `hotkey_taken` against
///   ourselves).
/// - New accelerators register first; on the first failure the ones
///   registered in this call are unregistered again and the original
///   error (usually `hotkey_taken`) is returned — the old set stays live.
/// - Old accelerators absent from the new set are unregistered last.
/// - Empty or identical sets are a no-op success.
pub async fn atomic_swap(
    service: &dyn HotkeyService,
    old: &[String],
    new: &[String],
) -> NeutronResult<()> {
    // Dedupe while preserving order: the same accelerator twice in one
    // request must not self-conflict.
    let mut wanted: Vec<&String> = Vec::with_capacity(new.len());
    for key in new {
        if !wanted.contains(&key) {
            wanted.push(key);
        }
    }
    // 1. Register every new accelerator not already held.
    let mut registered_here: Vec<&String> = Vec::new();
    for key in &wanted {
        if old.contains(key) {
            continue;
        }
        match service.register((*key).clone()).await {
            NeutronResult::OkResult { .. } => registered_here.push(key),
            err => {
                // Roll back: release everything this call registered so the
                // old set is exactly as it was.
                for rollback in registered_here {
                    let _ = service.unregister(rollback.clone()).await;
                }
                return err_result(match err {
                    NeutronResult::ErrResult { error, .. } => error,
                    // Unreachable: the match arm above handled Ok.
                    _ => hotkey_taken(key),
                });
            }
        }
    }
    // 2. Release old accelerators that are no longer wanted.
    for key in old {
        if !wanted.contains(&key) {
            let _ = service.unregister(key.clone()).await;
        }
    }
    ok_result(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fakes::InMemoryHotkeyService;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    fn binding(action: HotkeyBindingAction, keys: &str) -> HotkeyBinding {
        HotkeyBinding {
            action,
            id: "b".parse().expect("literal parses"),
            keys: keys.parse().expect("literal parses"),
        }
    }

    #[test]
    fn action_for_routes_each_key_to_its_binding() {
        let set = [
            binding(HotkeyBindingAction::CaptureQuick, "F2"),
            binding(HotkeyBindingAction::AppToggle, "Ctrl+F2"),
        ];
        assert!(matches!(
            action_for(&set, "Ctrl+F2"),
            HotkeyBindingAction::AppToggle
        ));
        assert!(matches!(
            action_for(&set, "ctrl+f2"),
            HotkeyBindingAction::AppToggle
        ));
        assert!(matches!(
            action_for(&set, "F2"),
            HotkeyBindingAction::CaptureQuick
        ));
        assert!(matches!(
            action_for(&set, "F9"),
            HotkeyBindingAction::CaptureQuick
        ));
    }

    fn message(r: Result<(), NeutronError>) -> String {
        match r {
            Err(NeutronError::IoFailedError(e)) => e.message.unwrap_or_default(),
            other => panic!("expected io_failed, got {other:?}"),
        }
    }

    #[test]
    fn validate_bindings_rejects_a_key_used_twice() {
        let set = [
            binding(HotkeyBindingAction::CaptureQuick, "F2"),
            binding(HotkeyBindingAction::AppToggle, "f2"),
        ];
        assert!(message(validate_bindings(&set)).contains("New capture"));
    }

    #[test]
    fn validate_bindings_requires_one_capture() {
        assert!(validate_bindings(&[binding(HotkeyBindingAction::AppToggle, "Ctrl+F2")]).is_err());
        assert!(validate_bindings(&[
            binding(HotkeyBindingAction::CaptureQuick, "F2"),
            binding(HotkeyBindingAction::CaptureQuick, "F3"),
        ])
        .is_err());
    }

    #[test]
    fn validate_bindings_accepts_capture_alone_and_capture_plus_toggle() {
        assert!(validate_bindings(&[binding(HotkeyBindingAction::CaptureQuick, "F2")]).is_ok());
        assert!(validate_bindings(&[
            binding(HotkeyBindingAction::CaptureQuick, "F2"),
            binding(HotkeyBindingAction::AppToggle, "Ctrl+F2"),
        ])
        .is_ok());
    }

    #[tokio::test]
    async fn swap_replaces_old_with_new() {
        let svc = InMemoryHotkeyService::default();
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            atomic_swap(&svc, &s(&["F2"]), &s(&["F9"])).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        // F9 now held; F2 released; re-registering F2 works.
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            svc.register("F9".to_string()).await,
            crate::wire::NeutronResult::ErrResult { .. }
        ));
    }

    #[tokio::test]
    async fn failed_swap_keeps_old_active_and_rolls_back_partial() {
        let svc = InMemoryHotkeyService::default();
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        // Simulate another app holding F9.
        let other = InMemoryHotkeyService::default();
        let _ = other.register("F9".to_string()).await;
        // Use one service where F9 is taken: pre-register F9 on `svc` to
        // force the conflict, mimicking the OS refusing the registration.
        let _ = svc.register("F9".to_string()).await;
        let err = atomic_swap(&svc, &s(&["F2"]), &s(&["F8", "F9"])).await;
        match err {
            crate::wire::NeutronResult::ErrResult { error, .. } => {
                let v = serde_json::to_value(&error).expect("error serializes");
                assert_eq!(
                    v.get("class").and_then(|c| c.as_str()),
                    Some("hotkey_taken")
                );
            }
            _ => panic!("expected hotkey_taken"),
        }
        // F8 (registered before the failure) was rolled back: registering
        // it fresh succeeds. F2 was never released.
        assert!(matches!(
            svc.register("F8".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::ErrResult { .. }
        ));
    }

    #[tokio::test]
    async fn identical_sets_are_noop() {
        let svc = InMemoryHotkeyService::default();
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            atomic_swap(&svc, &s(&["F2"]), &s(&["F2"])).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        // Still held.
        assert!(matches!(
            svc.register("F2".to_string()).await,
            crate::wire::NeutronResult::ErrResult { .. }
        ));
    }

    #[tokio::test]
    async fn empty_sets_are_noop() {
        let svc = InMemoryHotkeyService::default();
        assert!(matches!(
            atomic_swap(&svc, &[], &[]).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
    }

    #[tokio::test]
    async fn duplicate_new_keys_do_not_self_conflict() {
        let svc = InMemoryHotkeyService::default();
        assert!(matches!(
            atomic_swap(&svc, &[], &s(&["F9", "F9"])).await,
            crate::wire::NeutronResult::OkResult { .. }
        ));
        assert!(matches!(
            svc.register("F9".to_string()).await,
            crate::wire::NeutronResult::ErrResult { .. }
        ));
    }
}
