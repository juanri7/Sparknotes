//! OS settings-pane deep links (task 16, S17).
//!
//! The S17 macOS explainer links to the *exact* System Settings panes:
//! Keyboard (fn-key behavior) and Privacy & Security → Accessibility.
//! The [`SettingsPane`] enum in [`ports`] is closed on purpose — this
//! module maps each pane to its deep link, so no IPC command can open an
//! arbitrary URL.
//!
//! This module is tauri-free (plain `std::process::Command`), so the
//! mapping is pinned by the standalone harness. Opening the link itself
//! is NEEDS-HARDWARE (macOS System Settings URL schemes).

use crate::contracts_gen::AccessibilityStatus;
use crate::ports::{ok_result, AppRestarter, PermissionService, SettingsPane, SystemOpener};
use crate::wire::NeutronResult;

/// Deep link for a settings pane on the current platform, if any.
pub fn settings_deep_link(pane: SettingsPane) -> Option<&'static str> {
    match pane {
        SettingsPane::Keyboard => {
            #[cfg(target_os = "macos")]
            {
                Some("x-apple.systempreferences:com.apple.Keyboard-Settings.extension")
            }
            #[cfg(not(target_os = "macos"))]
            {
                None
            }
        }
        SettingsPane::Accessibility => {
            #[cfg(target_os = "macos")]
            {
                // Documented, battle-tested across macOS 12–15: Privacy &
                // Security kept the legacy `.preference` scheme (unlike most
                // panes, it never migrated to `.extension`). Verified
                // 2026-09-30 against independent production usage.
                Some(
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
                )
            }
            #[cfg(not(target_os = "macos"))]
            {
                None
            }
        }
    }
}

/// Reap a spawned launcher [`std::process::Child`] off the async worker pool so
/// a long-lived tray daemon never accumulates `<defunct>` zombie processes
/// (AUDIT-34).
#[cfg(any(target_os = "macos", test))]
fn reap_child(mut child: std::process::Child) -> Option<tokio::task::JoinHandle<()>> {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        Some(handle.spawn_blocking(move || {
            let _ = child.wait();
        }))
    } else {
        let _ = std::thread::Builder::new()
            .name("neutron-reap-child".into())
            .spawn(move || {
                let _ = child.wait();
            });
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn spawn_and_reap(mut cmd: std::process::Command) -> bool {
    let Ok(child) = cmd.spawn() else {
        return false;
    };
    let _ = reap_child(child);
    true
}

/// Opens settings panes via the OS URL handler (`open` on macOS).
/// Windows has no equivalent pane for the S17 flow (global hotkeys need
/// no permission there and there is no fn-key toggle), so it reports
/// `false` and the UI shows manual guidance instead.
#[derive(Debug, Default)]
pub struct OsSystemOpener;

#[async_trait::async_trait]
impl SystemOpener for OsSystemOpener {
    async fn open_settings_pane(&self, pane: SettingsPane) -> NeutronResult<bool> {
        let Some(url) = settings_deep_link(pane) else {
            return ok_result(false);
        };
        #[cfg(target_os = "macos")]
        {
            let mut cmd = std::process::Command::new("open");
            cmd.arg(url);
            return ok_result(spawn_and_reap(cmd));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = url;
            ok_result(false)
        }
    }
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    // Declared as `Boolean AXIsProcessTrusted(void)` in HIServices/AXUIElement.h
    // (`typedef unsigned char Boolean`). Returning `u8` avoids any Rust `bool`
    // validity assumptions across the FFI boundary.
    fn AXIsProcessTrusted() -> u8;
}

/// Live Accessibility permission status for the current OS (N4 / H20, S17).
///
/// On macOS this queries `AXIsProcessTrusted()` via ApplicationServices; on
/// non-macOS platforms Accessibility access is not required and this returns
/// [`AccessibilityStatus::NotApplicable`].
pub fn current_accessibility_status() -> AccessibilityStatus {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: `AXIsProcessTrusted` takes no arguments, has no preconditions,
        // and returns a C `Boolean` (`unsigned char`) indicating whether this
        // process is trusted for macOS Accessibility access.
        if unsafe { AXIsProcessTrusted() } != 0 {
            AccessibilityStatus::Granted
        } else {
            AccessibilityStatus::Denied
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        AccessibilityStatus::NotApplicable
    }
}

/// Real OS [`PermissionService`] backed by `AXIsProcessTrusted()` on macOS.
#[derive(Debug, Default)]
pub struct OsPermissionService;

#[async_trait::async_trait]
impl PermissionService for OsPermissionService {
    async fn accessibility_status(&self) -> NeutronResult<AccessibilityStatus> {
        ok_result(current_accessibility_status())
    }
}

/// Production [`AppRestarter`] backed by Tauri's `AppHandle::restart()`.
///
/// Schedules `app.restart()` after a brief async yield so the IPC response
/// (`{ restarted: true }`) flushes back to the webview cleanly before this
/// process exits.
#[derive(Clone)]
pub struct TauriAppRestarter {
    app: tauri::AppHandle,
}

impl TauriAppRestarter {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

#[async_trait::async_trait]
impl AppRestarter for TauriAppRestarter {
    async fn restart(&self) -> NeutronResult<()> {
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            app.restart();
        });
        ok_result(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fakes::{InMemoryAppRestarter, InMemoryPermissionService, InMemorySystemOpener};

    #[test]
    fn deep_link_mapping_is_documented() {
        // On this (Linux) harness host there are no macOS panes; the
        // contract is that non-macOS reports None so the UI falls back
        // to manual guidance instead of opening a dead link.
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(settings_deep_link(SettingsPane::Keyboard), None);
            assert_eq!(settings_deep_link(SettingsPane::Accessibility), None);
        }
        #[cfg(target_os = "macos")]
        {
            // Pin the exact URLs: a wrong pane id fails silently (System
            // Settings opens to the wrong pane), so prefix-only checks are
            // not enough.
            assert_eq!(
                settings_deep_link(SettingsPane::Keyboard),
                Some("x-apple.systempreferences:com.apple.Keyboard-Settings.extension")
            );
            assert_eq!(
                settings_deep_link(SettingsPane::Accessibility),
                Some(
                    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
                )
            );
        }
    }

    #[tokio::test]
    async fn os_opener_never_panics_off_macos() {
        let opener = OsSystemOpener;
        let _ = opener.open_settings_pane(SettingsPane::Keyboard).await;
        let _ = opener.open_settings_pane(SettingsPane::Accessibility).await;
    }

    #[tokio::test]
    async fn in_memory_opener_records_panes() {
        let opener = InMemorySystemOpener::default();
        let _ = opener.open_settings_pane(SettingsPane::Keyboard).await;
        assert_eq!(opener.opened(), vec![SettingsPane::Keyboard]);
    }

    #[tokio::test]
    async fn spawn_and_reap_reaps_child_without_leaving_zombie() {
        #[cfg(unix)]
        let mut cmd = std::process::Command::new("true");
        #[cfg(windows)]
        let mut cmd = {
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "exit", "0"]);
            c
        };

        let child = cmd.spawn().expect("spawn test child");
        let pid = child.id();
        reap_child(child)
            .expect("should schedule on current tokio runtime")
            .await
            .expect("reaper task must complete");

        #[cfg(target_os = "linux")]
        assert!(
            !std::path::Path::new(&format!("/proc/{pid}")).exists(),
            "reaped child pid {pid} must not linger as a zombie in /proc"
        );
        #[cfg(not(target_os = "linux"))]
        let _ = pid;

        #[cfg(unix)]
        assert!(spawn_and_reap(std::process::Command::new("true")));
        assert!(!spawn_and_reap(std::process::Command::new(
            "neutron-nonexistent-launcher-binary-xyz"
        )));
    }

    #[tokio::test]
    async fn os_permission_service_reports_platform_status() {
        let svc = OsPermissionService;
        let res = svc.accessibility_status().await;
        match res {
            NeutronResult::OkResult { value, .. } => {
                #[cfg(target_os = "macos")]
                assert!(matches!(
                    value,
                    AccessibilityStatus::Granted | AccessibilityStatus::Denied
                ));
                #[cfg(not(target_os = "macos"))]
                assert_eq!(value, AccessibilityStatus::NotApplicable);
            }
            NeutronResult::ErrResult { error, .. } => panic!("unexpected error: {error:?}"),
        }
    }

    #[tokio::test]
    async fn in_memory_permission_service_tracks_transitions_and_counts() {
        let svc = InMemoryPermissionService::with_status(AccessibilityStatus::Denied);
        assert!(matches!(
            svc.accessibility_status().await,
            NeutronResult::OkResult {
                value: AccessibilityStatus::Denied,
                ..
            }
        ));
        svc.set_status(AccessibilityStatus::Granted);
        assert!(matches!(
            svc.accessibility_status().await,
            NeutronResult::OkResult {
                value: AccessibilityStatus::Granted,
                ..
            }
        ));
        assert_eq!(svc.checks(), 2);
    }

    #[tokio::test]
    async fn in_memory_restarter_records_calls_and_errors() {
        let restarter = InMemoryAppRestarter::default();
        assert!(matches!(
            restarter.restart().await,
            NeutronResult::OkResult { .. }
        ));
        assert_eq!(restarter.restarts(), 1);
        restarter.set_fail(Some("blocked".to_string()));
        assert!(matches!(
            restarter.restart().await,
            NeutronResult::ErrResult { .. }
        ));
        assert_eq!(restarter.restarts(), 1);
    }
}
