//! Neutron Tauri 2 host — the single-writer process (AD-3).
//!
//! Owns: tray, global hotkey (F2), single-instance lock, the pre-created
//! hidden capture window (AD-5), the single-writer command dispatcher
//! (task 7.2), and all durable state mutations. Web views hold view state
//! only.
//!
//! Cold-start ordering (task 7.5): logging → data dir → dispatcher → tray
//! → capture. The main webview is **not** created at startup; it is built
//! on first open (tray menu, single-instance second launch) so cold start
//! pays for tray + capture only.
//!
//! Durable state (task 8): notes live in SQLite/WAL (`neutron.db`) and
//! settings in atomic JSON (`settings.json`), both under the bundle-id
//! data directory (`com.spark.neutron`). Pending edits flush on window
//! hide, app quit, and update-restart; commands resolve only after the
//! store commit returns (AD-9).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod capture;
mod tray;
// Task 17 (CAP-18): real OS installer. Binary-only by design — declared
// here, never in lib.rs, so the harness cannot compile it. NEEDS-HARDWARE.
mod update_install;

use std::sync::Arc;

use neutron::bench::BenchMarkers;
use neutron::dispatcher::{self, DispatcherHandle, EventSink};
use neutron::focus::OsAppFocus;
use neutron::logging;
use neutron::ports::{AppFocus, NoteRepo};
use neutron::settings::{data_dir, db_path, settings_path};
use neutron::state::HostState;
use serde_json::Value;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

struct AssetStore(Arc<dyn neutron::ports::AttachmentStore>);

#[derive(Debug, PartialEq, Eq)]
enum TrayUpdate {
    RefreshAppearance,
    /// The tray's update row: its label, or `None` to hide it.
    UpdateRow(Option<String>),
    CaptureHotkey(String),
}

fn tray_update_for_event(event: &str, payload: &Value) -> Option<TrayUpdate> {
    let body = payload.get("payload");
    match event {
        "settings.changed" => Some(TrayUpdate::RefreshAppearance),
        "update.available" => {
            let version = body?.get("version")?.as_str()?;
            Some(TrayUpdate::UpdateRow(Some(format!(
                "Spark {version} is available"
            ))))
        }
        "update.ready" => Some(TrayUpdate::UpdateRow(Some(
            "Update ready — restart to apply".to_string(),
        ))),
        "update.applied" => Some(TrayUpdate::UpdateRow(None)),
        "hotkey.status" => {
            let no_conflicts = body
                .and_then(|p| p.get("conflicts"))
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty);
            if !no_conflicts {
                return None;
            }
            let keys = body
                .and_then(|p| p.get("bindings"))
                .and_then(Value::as_array)?
                .iter()
                .find(|b| b.get("action").and_then(Value::as_str) == Some("capture.quick"))
                .and_then(|b| b.get("keys"))
                .and_then(Value::as_str)?;
            Some(TrayUpdate::CaptureHotkey(keys.to_string()))
        }
        _ => None,
    }
}

/// `*.changed` event sink backed by Tauri's emitter (broadcast to all
/// webviews). Emitted payloads are wire [`EventEnvelope`]s built by the
/// dispatcher; note bodies are never logged, only broadcast.
#[derive(Clone)]
struct TauriEventSink {
    app: AppHandle,
}

#[async_trait::async_trait]
impl EventSink for TauriEventSink {
    async fn emit(&self, event: &str, payload: Value) {
        if let Some(update) = tray_update_for_event(event, &payload) {
            match update {
                TrayUpdate::RefreshAppearance => {
                    if let Some(dispatcher) = self.app.try_state::<DispatcherHandle>() {
                        let settings = dispatcher.settings_snapshot();
                        crate::tray::set_appearance_init_script(&self.app, &settings);
                    }
                }
                TrayUpdate::UpdateRow(label) => {
                    crate::tray::set_update_row(&self.app, label);
                }
                TrayUpdate::CaptureHotkey(keys) => {
                    crate::tray::set_capture_hotkey(&self.app, &keys);
                }
            }
        }
        neutron::wire::emit_contract_event(&self.app, event, payload);
    }
}

/// Flush pending settings edits through the single-writer dispatcher.
/// Best-effort: never blocks shutdown on a wedged writer.
fn flush_durable(handle: &AppHandle) {
    let Some(dispatcher) = handle.try_state::<DispatcherHandle>() else {
        return;
    };
    tauri::async_runtime::block_on(async {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            dispatcher.flush_settings(),
        )
        .await;
    });
}

/// Task 11: summon the capture window from the main window (parity KEY-04).
///
/// Window-management side effect — lives in the binary like the tray menu
/// path (`tray.rs`): validate the envelope, summon (emits
/// `capture.summoned` with source `"main"`), ack. Async so it never uses
/// `block_on` (`AUDIT-04`).
#[tauri::command]
async fn capture_summon(app: AppHandle, args: Value) -> Value {
    match dispatcher::parse_envelope::<serde_json::Map<String, Value>>("capture.summon", args) {
        Ok(_) => {
            crate::capture::summon_capture_from_main(&app).await;
            dispatcher::ok_value(neutron::contracts_gen::CaptureSummonValue { summoned: true })
        }
        Err(e) => e,
    }
}

/// AUDIT-06: check whether a staged update failed its post-restart health
/// check BEFORE opening SQLite or running schema migrations. Returns `true`
/// when rollback triggered and `installer.restart()` was invoked (caller
/// must exit cleanly instead of continuing into app boot).
async fn run_startup_rollback_check(
    updater: &dyn neutron::ports::Updater,
    installer: &dyn neutron::updater::PlatformInstaller,
) -> bool {
    match updater.check_rollback_on_launch().await {
        neutron::wire::NeutronResult::OkResult { value: true, .. } => {
            tracing::warn!(
                event = "startup.updater.rolled_back",
                "previous update failed health check; backup restored — restarting"
            );
            if let neutron::wire::NeutronResult::ErrResult { error, .. } = installer.restart().await
            {
                tracing::error!(
                    event = "startup.updater.restart_failed",
                    error = ?error,
                    "restarting into restored backup failed"
                );
            }
            true
        }
        neutron::wire::NeutronResult::OkResult { value: false, .. } => false,
        neutron::wire::NeutronResult::ErrResult { error, .. } => {
            tracing::error!(
                event = "startup.updater.rollback_check_failed",
                error = ?error,
                "rollback check failed; continuing without rollback"
            );
            false
        }
    }
}

/// H1: leave the capture window (focus back while still foreground, hide,
/// release the lease). Window management, so it lives in the binary like
/// `capture_summon`.
#[tauri::command]
async fn capture_tuck(app: AppHandle, args: Value) -> Value {
    match dispatcher::parse_envelope::<neutron::contracts_gen::CaptureTuckRequest>(
        "capture.tuck",
        args,
    ) {
        Ok(req) => {
            crate::capture::tuck_capture(&app, req.seq.map(|s| s.get())).await;
            dispatcher::ok_value(neutron::contracts_gen::CaptureTuckValue { tucked: true })
        }
        Err(e) => e,
    }
}

/// H4: the tray companion blinks once (the save moment's fade, or Esc).
#[tauri::command]
fn tray_blink(app: AppHandle, args: Value) -> Value {
    match dispatcher::parse_envelope::<serde_json::Map<String, Value>>("tray.blink", args) {
        Ok(_) => {
            crate::tray::blink(&app);
            dispatcher::ok_value(neutron::contracts_gen::TrayBlinkValue { blinked: true })
        }
        Err(e) => e,
    }
}

/// `main.pin`: while pinned, Open Spark only brings the main window forward.
#[tauri::command]
fn main_pin(args: Value) -> Value {
    match dispatcher::parse_envelope::<neutron::contracts_gen::MainPinRequest>("main.pin", args) {
        Ok(req) => {
            crate::tray::set_pinned(req.pinned);
            dispatcher::ok_value(neutron::contracts_gen::MainPinValue { pinned: req.pinned })
        }
        Err(e) => e,
    }
}

/// `companion.copy_gif`: the GIF as a file plus a PNG still, on the clipboard.
/// Windows and macOS; other systems answer `io_failed`.
#[tauri::command]
fn companion_copy_gif(window: tauri::WebviewWindow, args: Value) -> Value {
    match dispatcher::parse_envelope::<neutron::contracts_gen::CompanionCopyGifRequest>(
        "companion.copy_gif",
        args,
    ) {
        Ok(req) => {
            // The clipboard needs an owner window; the caller is the main window.
            #[cfg(windows)]
            let owner = window.hwnd().map_or(0, |h| h.0 as isize);
            #[cfg(not(windows))]
            let owner = 0;
            let _ = &window;
            match neutron::gif_clipboard::copy_gif(owner, &req.gif_base64, &req.png_base64) {
                Ok(()) => dispatcher::ok_value(neutron::contracts_gen::Empty {}),
                Err(e) => dispatcher::err_value(e),
            }
        }
        Err(e) => e,
    }
}

/// Task 18 (slice acceptance): UI-side bench marker.
///
/// Raw command, deliberately OUTSIDE the typed Neutron IPC contract —
/// bench is observability, not product surface. The webview calls
/// `invoke("bench_marker", { event: "<name>" })` at instrumentation points
/// (first keystroke, input/render pairs); the host records `ui_<name>` in
/// the markers file. No-op unless `--bench-markers` / `NEUTRON_BENCH_MARKERS`
/// is set. Returns nothing; failures are swallowed by the caller.
#[tauri::command]
fn bench_marker(app: AppHandle, event: String) {
    if let Some(markers) = app.try_state::<BenchMarkers>() {
        markers.mark(&format!("ui_{event}"));
    }
}

/// Task 18: data-carrying variant of `bench_marker` for the SA frames
/// probe. Writes `BENCH <event> <unix_ms> <json>` (one line; `json` must
/// contain no newlines). Same gating and fire-and-forget semantics as
/// `bench_marker`. Used by the dev-only benchmark pages to dump per-run
/// frame stats where the Python probe can parse them.
#[tauri::command]
fn bench_marker_data(app: AppHandle, event: String, data: String) {
    if let Some(markers) = app.try_state::<BenchMarkers>() {
        markers.mark_data(&format!("ui_{event}"), &data);
    }
}

fn main() {
    // Task 18 (slice acceptance): bench markers are initialized before
    // anything else so `process_start` is the true t0 for cold-start
    // probes. Disabled (zero overhead) unless `--bench-markers=<path>`
    // or `NEUTRON_BENCH_MARKERS` is set.
    let bench_markers = BenchMarkers::from_startup();
    bench_markers.mark("process_start");

    // Task 12 (CAP-17): panic hook that prints the message and location
    // only — never Debug-dumps state (which might hold a `Secret` or
    // request headers). Installed before anything else runs.
    std::panic::set_hook(Box::new(|info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown location>".to_string());
        let message = match info.payload().downcast_ref::<&str>() {
            Some(s) => s.to_string(),
            None => match info.payload().downcast_ref::<String>() {
                Some(s) => s.clone(),
                None => "<non-string panic payload>".to_string(),
            },
        };
        // The message itself is passed through `redact` as a last line of
        // defense against a panic formatted with secret material.
        eprintln!(
            "panic at {location}: {}",
            neutron::logging::redact(&message)
        );
    }));

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Second instance: surface the main window (creating it lazily
            // on first open) instead of launching.
            tray::open_main(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Task 16 (CAP-13 / FR-30): launch at login. A login launch opens
        // the main window like any other (step 7). No periodic wakeups —
        // the LaunchAgent/Run entry only fires at login.
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None,
        ));
    // Task 10: the NSPanel plugin is macOS-only (target-gated dependency).
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    // Built outside setup so the `run` closure can capture it for the
    // clean-exit marker.
    let exit_paths = neutron::updater::UpdatePaths::under(&data_dir());
    let builder = builder
        // Wave 2B (Rich Input Phase 1): custom local protocol for note image
        // attachments. Resolves strictly by validated ULID off the webview
        // main thread (macOS/Linux: `neutron-asset://localhost/<id>`, Windows
        // WebView2: `http://neutron-asset.localhost/<id>`).
        .register_asynchronous_uri_scheme_protocol("neutron-asset", |ctx, request, responder| {
            let store = ctx
                .app_handle()
                .try_state::<AssetStore>()
                .map(|s| s.0.clone());
            let method = request.method().clone();
            let uri = request.uri().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let response = match store {
                    Some(store) => {
                        neutron::attachments::serve_asset_request(&*store, &method, &uri)
                    }
                    None => tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::NOT_FOUND)
                        .header("X-Content-Type-Options", "nosniff")
                        .body(b"not found".to_vec())
                        .expect("404 response builds"),
                };
                responder.respond(response);
            });
        })
        .setup(move |app| {
            let handle = app.handle().clone();

            // Task 18 (slice acceptance): bench markers as managed state
            // so the hotkey handler, capture summon, and the `bench_marker`
            // UI command can reach it. Moved in here — `process_start`
            // was already recorded at `main()` entry above.
            handle.manage(bench_markers);

            // 1. Structured logging first, so every later step is captured
            //    (AD-15: local rolling files only, secrets redacted).
            let log_dir = handle.path().app_log_dir()?;
            logging::init_logging("neutron", log_dir);
            tracing::info!(event = "startup.begin", "neutron host starting");

            // 2. Data directory (bundle id, task 8): durable state lives
            //    here and nowhere else.
            let dir = data_dir();
            if let Err(e) = std::fs::create_dir_all(&dir) {
                tracing::error!(event = "startup.datadir.failed", path = %dir.display(), error = %e);
                return Err(Box::new(std::io::Error::new(
                    e.kind(),
                    format!("create data dir {}: {e}", dir.display()),
                )));
            }
            let db = db_path(&dir);
            let settings = settings_path(&dir);
            tracing::info!(
                event = "startup.datadir.ready",
                path = %dir.display(),
                "durable state directory"
            );

            let update_public_key = option_env!("NEUTRON_UPDATE_PUBLIC_KEY")
                .unwrap_or("")
                .to_string();
            let installer: Arc<dyn neutron::updater::PlatformInstaller> =
                Arc::new(update_install::OsPlatformInstaller);
            let app_version = handle.package_info().version.to_string();
            let now_secs: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| {
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0)
            });

            // 2b. AUDIT-06: run startup rollback check BEFORE `HostState::durable`
            //     so a failed post-update launch rolls back and restarts BEFORE
            //     SQLite opens or runs schema migrations.
            {
                let preboot_updater = neutron::updater::UpdateDriver::new(
                    Arc::new(neutron::fakes::InMemoryHttpClient::default()),
                    Arc::new(neutron::ports::NullSink),
                    installer.clone(),
                    Arc::new(neutron::updater::BusyLeases::default()),
                    neutron::updater::UpdatePaths::under(&dir),
                    update_public_key.clone(),
                    neutron::updater::UPDATE_FEED_ORIGIN,
                    neutron::updater::UPDATE_CHANNEL,
                    app_version.clone(),
                    now_secs.clone(),
                );
                let rolled_back = tauri::async_runtime::block_on(run_startup_rollback_check(
                    &preboot_updater,
                    &*installer,
                ));
                if rolled_back {
                    std::process::exit(0);
                }
            }

            // 3. Single-writer dispatcher before anything can issue
            //    commands, owning the durable store. `block_on` enters
            //    Tauri's async runtime: `spawn_dispatcher_with_state` uses
            //    `tokio::spawn`, which panics without an active reactor,
            //    and `.setup()` runs on the main thread outside one. The
            //    dispatcher task outlives this call.
            //
            //    Task 10: the OS focus tracker; summon records, tuck
            //    restores, both through managed `FocusPort` state.
            let focus: Arc<dyn AppFocus> = Arc::new(OsAppFocus::new());
            handle.manage(capture::FocusPort(focus));
            // Task 16: real global-hotkey and launch-at-login services.
            // The dispatcher performs atomic rebinds against `state.hotkeys`
            // (hotkeys::atomic_swap); the autostart toggle delegates to
            // `state.autostart`. The startup registration at step 6 reuses
            // the same service — capture the clones before the dispatcher
            // takes ownership of `state`.
            let hotkeys_service: Arc<dyn neutron::ports::HotkeyService> =
                Arc::new(capture::TauriHotkeyService::new(handle.clone()));
            let startup_bindings: Vec<neutron::contracts_gen::HotkeyBinding>;
            let initial_settings: neutron::contracts_gen::Settings;
            let repo_for_purge: Arc<dyn NoteRepo>;
            {
                let mut state = HostState::durable(&db, &settings).map_err(|e| {
                    tracing::error!(event = "startup.store.failed", error = %e);
                    std::io::Error::other(format!("open durable store: {e}"))
                })?;
                repo_for_purge = state.repo.clone();
                handle.manage(AssetStore(state.attachments.clone()));
                let event_sink = TauriEventSink {
                    app: handle.clone(),
                };
                state.hotkeys = hotkeys_service.clone();
                state.autostart =
                    Arc::new(autostart::TauriAutostartService::new(handle.clone()));
                state.system = Arc::new(neutron::system::OsSystemOpener);
                state.permissions = Arc::new(neutron::system::OsPermissionService);
                state.restarter = Arc::new(neutron::system::TauriAppRestarter::new(handle.clone()));
                // Task 17 (CAP-18): the signed-feed updater. The minisign
                // public key is baked in at compile time via
                // NEUTRON_UPDATE_PUBLIC_KEY; when it is missing every check
                // fails closed (loud in `update.status`, never silent).
                if update_public_key.is_empty() {
                    tracing::error!(
                        event = "startup.updater.no_key",
                        "NEUTRON_UPDATE_PUBLIC_KEY not set: update checks fail closed"
                    );
                }
                let updater_sink: Arc<dyn neutron::ports::EventSink> = Arc::new(event_sink.clone());
                let shared_leases = Arc::new(neutron::updater::BusyLeases::default());
                let updater: Arc<dyn neutron::ports::Updater> = Arc::new(
                    neutron::updater::UpdateDriver::new(
                        state.http.clone(),
                        updater_sink,
                        installer,
                        shared_leases.clone(),
                        neutron::updater::UpdatePaths::under(&dir),
                        update_public_key,
                        neutron::updater::UPDATE_FEED_ORIGIN,
                        neutron::updater::UPDATE_CHANNEL,
                        app_version,
                        now_secs,
                    ),
                );
                let updater_for_health = updater.clone();
                state.leases = shared_leases;
                state.updater = updater;
                startup_bindings = state.settings.hotkeys.clone();
                initial_settings = state.settings.clone();
                let dispatcher = tauri::async_runtime::block_on(async {
                    dispatcher::spawn_dispatcher_with_state(state, event_sink)
                });
                handle.manage(dispatcher);
                // Task 17 (CAP-18): health attestation + periodic checks.
                // If this process is a post-update launch, surviving 60 s
                // proves the new version healthy — otherwise the next
                // launch rolls back to the backup. The 6 h loop dispatches
                // `update.check`; the driver enforces the cadence.
                {
                    let updater = updater_for_health.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                        // `note_healthy` is sync (a small disk write); no await.
                        match updater.note_healthy() {
                            neutron::wire::NeutronResult::OkResult { .. } => {
                                tracing::debug!(
                                    event = "updater.health_attested",
                                    "60 s survived; health marker written"
                                )
                            }
                            neutron::wire::NeutronResult::ErrResult { error, .. } => {
                                tracing::warn!(
                                    event = "updater.note_healthy.failed",
                                    error = ?error
                                )
                            }
                        }
                    });
                }
                {
                    let app = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        // First check two minutes after launch, clear of
                        // startup; then every 6 h. Waiting 6 h first meant
                        // a Spark that never ran that long never checked.
                        tokio::time::sleep(std::time::Duration::from_secs(120)).await;
                        loop {
                            let dispatcher =
                                app.state::<dispatcher::DispatcherHandle>();
                            dispatcher
                                .dispatch(dispatcher::HostCommand::UpdateCheck)
                                .await;
                            tokio::time::sleep(std::time::Duration::from_secs(6 * 3600))
                                .await;
                        }
                    });
                }
            }
            tracing::info!(
                event = "startup.dispatcher.ready",
                "single-writer dispatcher online (durable)"
            );

            // 4. Tray first: seed the capture hotkey label and cached
            //    appearance init script BEFORE building the OS tray menu once
            //    (`AUDIT-29`).
            let initial_hotkey = startup_bindings
                .iter()
                .find(|b| {
                    matches!(
                        b.action,
                        neutron::contracts_gen::HotkeyBindingAction::CaptureQuick
                    )
                })
                .map(|b| b.keys.to_string());
            tray::build(&handle, initial_hotkey, &initial_settings)?;
            tracing::info!(event = "startup.tray.ready", "tray installed");

            // 5. Capture window is pre-created hidden (tauri.conf.json);
            //    it stays alive for the process lifetime (AD-5).
            //    Task 10: platform dressing — macOS gets a real
            //    non-activating NSPanel, Windows a tool window.
            #[cfg(target_os = "macos")]
            capture::setup_capture_panel(&handle);
            #[cfg(target_os = "windows")]
            capture::setup_capture_window_flags(&handle);
            let capture_win = handle.get_webview_window("capture");
            if let Some(win) = &capture_win {
                if handle
                    .try_state::<BenchMarkers>()
                    .is_some_and(|m| m.enabled())
                {
                    let _ = win.eval("window.__NEUTRON_BENCH__ = true;");
                }
            }
            let capture_ok = capture_win.is_some();
            tracing::info!(
                event = "startup.capture.ready",
                ready = capture_ok,
                "capture window pre-created hidden"
            );

            // 6. Register the capture hotkeys from settings (task 10 FR-7,
            //    task 16). A failed registration emits `hotkey.status` —
            //    never silent.
            tauri::async_runtime::block_on(async {
                capture::register_hotkeys(
                    &handle,
                    &*hotkeys_service,
                    &startup_bindings,
                )
                .await;
            });

            // 6b. AUDIT-29: defer 30-day trash purge to a background tokio
            //     task AFTER tray, capture window, and hotkeys are live so
            //     cold start never blocks on expired trash cleanup.
            {
                let repo = repo_for_purge.clone();
                tauri::async_runtime::spawn(async move {
                    let now =
                        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                    if let neutron::wire::NeutronResult::ErrResult { error, .. } =
                        repo.purge_trash(&now).await
                    {
                        tracing::warn!(event = "startup.purge_trash.failed", error = ?error);
                    }
                });
            }

            // 7. Every launch opens the main window, at login too (UAT
            //    2026-12-09: a tray-only start left new users not knowing
            //    where Spark went). The UI lands on onboarding until it's
            //    done, then on the Inbox. Closing it hides it to the tray.
            tray::open_main(app.handle());
            tracing::info!(event = "startup.main.opened");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            dispatcher::note_create,
            dispatcher::note_get,
            dispatcher::note_list,
            dispatcher::note_search,
            dispatcher::note_count,
            dispatcher::note_update,
            dispatcher::note_set_color,
            dispatcher::note_delete,
            dispatcher::note_restore,
            dispatcher::note_list_deleted,
            dispatcher::note_purge,
            dispatcher::attachment_put,
            dispatcher::attachment_list,
            dispatcher::attachment_delete,
            dispatcher::relations_suggest,
            dispatcher::relations_query,
            dispatcher::capture_stats,
            dispatcher::settings_get,
            dispatcher::settings_update,
            dispatcher::hotkey_rebind,
            dispatcher::app_platform,
            dispatcher::capture_save,
            dispatcher::capture_dismiss,
            dispatcher::autostart_set,
            dispatcher::autostart_status,
            dispatcher::system_open_settings,
            dispatcher::system_accessibility_status,
            dispatcher::system_restart,
            dispatcher::update_check,
            dispatcher::update_download,
            dispatcher::update_status,
            dispatcher::update_hold,
            dispatcher::update_unhold,
            dispatcher::update_apply,
            dispatcher::update_defer,
            dispatcher::update_rollback,
            dispatcher::system_uninstall,
            dispatcher::actions_list,
            dispatcher::actions_toggle,
            dispatcher::actions_reorder,
            dispatcher::actions_set_due,
            dispatcher::actions_create,
            dispatcher::actions_remove,
            dispatcher::actions_reset,
            dispatcher::export_run,
            capture_summon,
            capture_tuck,
            tray_blink,
            main_pin,
            companion_copy_gif,
            // Task 18: bench markers (raw command, outside the typed
            // contract). Registered always; no-ops without `--bench-markers`.
            bench_marker,
            bench_marker_data,
        ])
        .on_window_event(|window, event| {
            // H3: the OS switched light/dark; the tray follows the taskbar.
            if let WindowEvent::ThemeChanged(_) = event {
                tray::follow_taskbar(window.app_handle());
            }
            // Hide instead of close: windows are never destroyed (AD-5).
            // Pending edits flush before the window goes away.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                flush_durable(window.app_handle());
                let _ = window.hide();
            }
        });

    builder
        .build(tauri::generate_context!())
        .expect("failed to build Spark")
        .run(move |app, event| {
            match event {
                // App quit / update-restart: flush pending edits before the
                // process dies (task 8.4). `ExitRequested` fires on every
                // exit path (tray Quit, Cmd+Q, updater restart); the exit
                // proceeds after this handler returns, so a short bounded
                // flush here is safe.
                RunEvent::ExitRequested { .. } => {
                    flush_durable(app);
                }
                RunEvent::Exit => {
                    flush_durable(app);
                    // A quit before the 60 s health attestation grants the
                    // pending update another attempt instead of a rollback.
                    // Best-effort: never block shutdown.
                    let _ = exit_paths.note_clean_exit();
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tray_event_routing_tracks_update_hotkey_and_appearance() {
        assert_eq!(
            tray_update_for_event(
                "update.available",
                &json!({"payload": {"version": "0.2.0"}})
            ),
            Some(TrayUpdate::UpdateRow(Some(
                "Spark 0.2.0 is available".to_string()
            )))
        );
        assert_eq!(
            tray_update_for_event("update.ready", &json!({"payload": {"version": "0.2.0"}})),
            Some(TrayUpdate::UpdateRow(Some(
                "Update ready — restart to apply".to_string()
            )))
        );
        assert_eq!(
            tray_update_for_event("update.applied", &json!({"payload": {}})),
            Some(TrayUpdate::UpdateRow(None))
        );

        // Conflicts prevent updating the tray hotkey label.
        assert_eq!(
            tray_update_for_event(
                "hotkey.status",
                &json!({
                    "payload": {
                        "bindings": [{"action": "capture.quick", "keys": "F4"}],
                        "conflicts": [{"binding": "F4", "reason": "taken"}]
                    }
                }),
            ),
            None
        );
        assert_eq!(
            tray_update_for_event(
                "hotkey.status",
                &json!({
                    "payload": {
                        "bindings": [{"action": "capture.quick", "keys": "F4"}],
                        "conflicts": []
                    }
                }),
            ),
            Some(TrayUpdate::CaptureHotkey("F4".to_string()))
        );
        assert_eq!(
            tray_update_for_event("settings.changed", &json!({"payload": {"rev": 2}})),
            Some(TrayUpdate::RefreshAppearance)
        );
    }

    #[tokio::test]
    async fn startup_rollback_check_restarts_immediately_when_triggered() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        struct FakeInstaller {
            restarts: AtomicUsize,
        }

        #[async_trait::async_trait]
        impl neutron::updater::PlatformInstaller for FakeInstaller {
            async fn install_staged(
                &self,
                _staged: &std::path::Path,
                _backup_dir: &std::path::Path,
            ) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn restore_backup(
                &self,
                _backup_dir: &std::path::Path,
            ) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn restart(&self) -> neutron::wire::NeutronResult<()> {
                self.restarts.fetch_add(1, Ordering::SeqCst);
                neutron::ports::ok_result(())
            }
            async fn uninstall(&self) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
        }

        struct StubUpdater {
            rolled_back: AtomicBool,
        }

        #[async_trait::async_trait]
        impl neutron::ports::Updater for StubUpdater {
            async fn check(
                &self,
            ) -> neutron::wire::NeutronResult<neutron::contracts_gen::UpdateStatus> {
                unimplemented!()
            }
            async fn download_and_stage(
                &self,
            ) -> neutron::wire::NeutronResult<neutron::contracts_gen::UpdateStatus> {
                unimplemented!()
            }
            async fn status(
                &self,
            ) -> neutron::wire::NeutronResult<neutron::contracts_gen::UpdateStatus> {
                unimplemented!()
            }
            async fn acquire_lease(
                &self,
                _kind: neutron::updater::LeaseKind,
            ) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn release_lease(
                &self,
                _kind: neutron::updater::LeaseKind,
            ) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn apply_staged(&self) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn defer(
                &self,
            ) -> neutron::wire::NeutronResult<neutron::contracts_gen::UpdateStatus> {
                unimplemented!()
            }
            async fn rollback(
                &self,
            ) -> neutron::wire::NeutronResult<neutron::contracts_gen::UpdateStatus> {
                unimplemented!()
            }
            async fn uninstall(&self) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            async fn check_rollback_on_launch(&self) -> neutron::wire::NeutronResult<bool> {
                neutron::ports::ok_result(self.rolled_back.load(Ordering::SeqCst))
            }
            fn note_healthy(&self) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
            fn note_clean_exit(&self) -> neutron::wire::NeutronResult<()> {
                neutron::ports::ok_result(())
            }
        }

        let installer = FakeInstaller {
            restarts: AtomicUsize::new(0),
        };
        let healthy = StubUpdater {
            rolled_back: AtomicBool::new(false),
        };
        assert!(!run_startup_rollback_check(&healthy, &installer).await);
        assert_eq!(installer.restarts.load(Ordering::SeqCst), 0);

        let rolled = StubUpdater {
            rolled_back: AtomicBool::new(true),
        };
        assert!(run_startup_rollback_check(&rolled, &installer).await);
        assert_eq!(installer.restarts.load(Ordering::SeqCst), 1);
    }
}
