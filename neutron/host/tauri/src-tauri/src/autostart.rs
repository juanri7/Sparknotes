//! Launch-at-login host wiring (task 16, CAP-13 / FR-30).
//!
//! [`TauriAutostartService`] is the [`AutostartService`] port backed by
//! `tauri-plugin-autostart`: a macOS LaunchAgent and a Windows Run key.
//! A login launch opens the main window like any other launch (see
//! `main.rs`, startup step 7).

use neutron::ports::{err_result, io_failed, ok_result, AutostartService};
use neutron::wire::NeutronResult;
use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

/// [`AutostartService`] over `tauri-plugin-autostart`.
pub struct TauriAutostartService {
    app: AppHandle,
}

impl TauriAutostartService {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

#[async_trait::async_trait]
impl AutostartService for TauriAutostartService {
    async fn set_enabled(&self, enabled: bool) -> NeutronResult<()> {
        let manager = self.app.autolaunch();
        let result = if enabled {
            manager.enable()
        } else {
            manager.disable()
        };
        match result {
            Ok(()) => {
                tracing::info!(event = "autostart.set", enabled, "launch at login updated");
                ok_result(())
            }
            Err(e) => {
                tracing::error!(event = "autostart.set_failed", enabled, error = %e);
                err_result(io_failed("autostart.set", format!("{e}")))
            }
        }
    }

    async fn is_enabled(&self) -> NeutronResult<bool> {
        match self.app.autolaunch().is_enabled() {
            Ok(enabled) => ok_result(enabled),
            Err(e) => {
                tracing::error!(event = "autostart.status_failed", error = %e);
                err_result(io_failed("autostart.status", format!("{e}")))
            }
        }
    }
}
