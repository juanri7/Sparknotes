//! Capture slice host wiring (task 10, FR-7).
//!
//! - [`register_capture_hotkey`]: registers the default F2 global shortcut.
//!   A registration failure emits `hotkey.status` with a conflict entry —
//!   it is never silent.
//! - [`summon_capture`] / [`summon_capture_from_tray`]: the summon path.
//!   Records the previously focused app, positions the capture window on
//!   the display containing the focused window, emits `capture.summoned`,
//!   then shows + focuses the window in the same main-thread turn.
//! - Platform dressing: macOS converts the pre-created capture window into
//!   a real non-activating `NSPanel` (floating level, all Spaces); Windows
//!   marks it a tool window (`WS_EX_TOOLWINDOW`) + always-on-top.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use neutron::contracts_gen::{
    CaptureSummonedPayload, CaptureSummonedPayloadSource, HotkeyBindingAction, HotkeyConflict,
    HotkeyStatusPayload,
};
use neutron::dispatcher::IPC_VERSION;
use neutron::ports::{err_result, hotkey_taken, ok_result, AppFocus, HotkeyService};
use neutron::wire::{EventEnvelope, NeutronResult};
use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

/// Managed-state wrapper so the summon and tuck paths reach the focus port.
pub struct FocusPort(pub Arc<dyn AppFocus>);

/// Summons so far. Read and bumped on the main thread only, so summons and
/// tucks are totally ordered (see `capture.summoned`'s `seq`).
static SUMMONS: AtomicU64 = AtomicU64::new(0);

/// Physical top-edge `y` from the most recent summon placement. Used by the
/// resize guard to keep vertical auto-grow top-anchored (tao's macOS
/// `set_inner_size` calls `-[NSWindow setContentSize:]`, which anchors the
/// AppKit bottom-left corner) and clamped to the monitor work area.
static CAPTURE_ANCHOR_Y: Mutex<Option<i32>> = Mutex::new(None);
static RESIZE_GUARD_INSTALLED: AtomicBool = AtomicBool::new(false);

/// Default capture hotkey (task 10): F2, or Cmd+F2 on macOS.
pub const CAPTURE_HOTKEY: &str = neutron::settings::DEFAULT_CAPTURE_KEYS;

/// [`HotkeyService`] backed by `tauri-plugin-global-shortcut` (task 16).
///
/// A press does what its saved binding says (`hotkeys::action_for`, read from
/// the dispatcher's settings snapshot at press time): New capture summons the
/// capture window, Open Spark toggles the main window. Registration failures
/// map to the contract
/// `hotkey_taken` error. The plugin dispatches to the main thread
/// internally, so the dispatcher may call this from its tokio task.
pub struct TauriHotkeyService {
    app: AppHandle,
}

impl TauriHotkeyService {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }
}

#[async_trait::async_trait]
impl HotkeyService for TauriHotkeyService {
    async fn register(&self, accelerator: String) -> NeutronResult<()> {
        let pressed = accelerator.clone();
        let result = self.app.global_shortcut().on_shortcut(
            accelerator.as_str(),
            move |app, _shortcut, event| {
                if event.state != ShortcutState::Pressed {
                    return;
                }
                let action = app
                    .try_state::<neutron::dispatcher::DispatcherHandle>()
                    .map(|d| neutron::hotkeys::action_for(&d.settings_snapshot().hotkeys, &pressed))
                    .unwrap_or(HotkeyBindingAction::CaptureQuick);
                match action {
                    HotkeyBindingAction::CaptureQuick => {
                        // Task 18: bench t0 for the warm-F2 probe.
                        if let Some(markers) = app.try_state::<neutron::bench::BenchMarkers>() {
                            markers.mark("hotkey_f2");
                        }
                        summon_capture(app);
                    }
                    HotkeyBindingAction::AppToggle => crate::tray::toggle_main(app),
                }
            },
        );
        match result {
            Ok(()) => {
                tracing::info!(event = "hotkey.registered", binding = %accelerator, "hotkey live");
                ok_result(())
            }
            Err(e) => {
                tracing::warn!(event = "hotkey.register_failed", binding = %accelerator, error = %e, "hotkey NOT registered");
                err_result(hotkey_taken(&accelerator))
            }
        }
    }

    async fn unregister(&self, accelerator: String) -> NeutronResult<()> {
        match self.app.global_shortcut().unregister(accelerator.as_str()) {
            Ok(()) => ok_result(()),
            Err(e) => {
                tracing::warn!(event = "hotkey.unregister_failed", binding = %accelerator, error = %e);
                // Unregister is best-effort (the accelerator may never have
                // been registered); never fail a rebind on it.
                ok_result(())
            }
        }
    }
}

/// Logical size of the capture window at text step M (mirrors
/// `tauri.conf.json`). The view resizes it per step while hidden (H2).
const CAPTURE_LOGICAL_SIZE: (f64, f64) = (608.0, 166.0);

fn emit_envelope(app: &AppHandle, name: &str, payload: serde_json::Value) {
    let envelope = EventEnvelope {
        v: IPC_VERSION,
        name: name.to_string(),
        at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        payload,
    };
    let wire = serde_json::to_value(envelope).expect("event envelope serializes");
    neutron::wire::emit_contract_event(app, name, wire);
}

/// Register every saved hotkey at startup (task 10 FR-7, task 16; Open Spark
/// rides the same path). Goes through the [`HotkeyService`] so the dispatcher and
/// startup agree on the registration path. A failed registration emits
/// `hotkey.status` with a conflict entry — never silent.
pub async fn register_hotkeys(
    app: &AppHandle,
    service: &dyn HotkeyService,
    bindings: &[neutron::contracts_gen::HotkeyBinding],
) {
    let mut conflicts = Vec::new();
    for binding in bindings {
        let keys = binding.keys.to_string();
        match service.register(keys.clone()).await {
            neutron::wire::NeutronResult::OkResult { .. } => {
                if binding.action == HotkeyBindingAction::CaptureQuick {
                    crate::tray::set_capture_hotkey(app, &keys);
                }
            }
            neutron::wire::NeutronResult::ErrResult { error, .. } => {
                tracing::error!(
                    event = "hotkey.register_failed",
                    binding = %keys,
                    "hotkey NOT registered"
                );
                conflicts.push(HotkeyConflict {
                    binding: keys,
                    reason: format!("registration failed: {error:?}"),
                });
            }
        }
    }
    if !conflicts.is_empty() {
        let payload = serde_json::to_value(HotkeyStatusPayload {
            bindings: bindings.to_vec(),
            conflicts,
        })
        .expect("hotkey status serializes");
        emit_envelope(app, "hotkey.status", payload);
    }
}

/// Summon from the F2 hotkey.
pub fn summon_capture(app: &AppHandle) {
    summon_capture_from(app, CaptureSummonedPayloadSource::Hotkey);
}

/// Summon from the tray menu ("New capture").
pub fn summon_capture_from_tray(app: &AppHandle) {
    summon_capture_from(app, CaptureSummonedPayloadSource::Tray);
}

/// Summon from the main window (task 11, parity KEY-04: `n` in the inbox).
/// Focus recording follows the shared rule: skipped only when the capture
/// window is already open. Summoning from the main window snapshots the
/// main window itself, so tuck restores focus there — the user's context
/// was Neutron, not another app.
///
/// Async so the `capture_summon` Tauri command never calls `block_on`
/// (`AUDIT-04`).
pub async fn summon_capture_from_main(app: &AppHandle) {
    let already_open = capture_is_open(app);
    let center = if already_open {
        tracing::debug!(
            event = "capture.summon_while_open",
            "keeping previous focus snapshot"
        );
        None
    } else {
        let Some(focus) = app.try_state::<FocusPort>().map(|s| s.0.clone()) else {
            tracing::error!(event = "capture.summon_failed", "FocusPort state missing");
            return;
        };
        focus.record_active().await;
        focus.focus_center().await
    };
    dispatch_summon_on_main_thread(
        app,
        CaptureSummonedPayloadSource::Main,
        already_open,
        center,
    );
}

fn capture_is_open(app: &AppHandle) -> bool {
    app.get_webview_window("capture")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

/// Set or clear the capture busy lease directly on [`BusyLeases`] without
/// going through the dispatcher channel or `block_on` (`AUDIT-04`, `AUDIT-14`).
fn set_capture_lease(app: &AppHandle, held: bool) {
    if let Some(dispatcher) = app.try_state::<neutron::dispatcher::DispatcherHandle>() {
        dispatcher.leases().set_capture_held(held);
    }
}

fn summon_capture_from(app: &AppHandle, source: CaptureSummonedPayloadSource) {
    // F2-while-open: the window is already up, so this summon must NOT
    // re-record focus (on Windows the foreground window would be the
    // capture window itself). The UI toggles away (draft kept) or, during
    // the save moment, opens an empty capture.
    let already_open = capture_is_open(app);

    // The hotkey/tray handler is synchronous; `OsAppFocus` methods do fast
    // synchronous OS queries and never suspend, so `futures::executor::block_on`
    // drives them without nesting the tokio runtime.
    let center = if already_open {
        tracing::debug!(
            event = "capture.summon_while_open",
            "keeping previous focus snapshot"
        );
        None
    } else {
        let Some(focus) = app.try_state::<FocusPort>().map(|s| s.0.clone()) else {
            tracing::error!(event = "capture.summon_failed", "FocusPort state missing");
            return;
        };
        futures::executor::block_on(async {
            focus.record_active().await;
            focus.focus_center().await
        })
    };

    dispatch_summon_on_main_thread(app, source, already_open, center);
}

fn dispatch_summon_on_main_thread(
    app: &AppHandle,
    source: CaptureSummonedPayloadSource,
    already_open: bool,
    center: Option<(f64, f64)>,
) {
    // Window ops hop to the main thread (AppKit requirement on macOS).
    // Lease acquisition + emit + position + show happen in one closure so:
    // - the idempotent capture busy lease is held BEFORE `capture.summoned`
    //   is emitted (zero race with tuck/update.apply, zero `block_on`,
    //   AUDIT-04 & AUDIT-14),
    // - when `already_open == true`, we skip `position_capture` so capture
    //   stays on its current/secondary monitor instead of snapping to primary.
    let handle = app.clone();
    let inner = app.clone();
    if let Err(e) = handle.run_on_main_thread(move || {
        set_capture_lease(&inner, true);
        let seq = SUMMONS.fetch_add(1, Ordering::Relaxed) + 1;
        let payload = serde_json::to_value(CaptureSummonedPayload {
            source,
            seq: std::num::NonZeroU64::new(seq),
        })
        .expect("summoned payload serializes");
        emit_envelope(&inner, "capture.summoned", payload);
        if !already_open {
            position_capture(&inner, center);
        }
        show_capture(&inner);
    }) {
        tracing::error!(
            event = "capture.summon_failed",
            error = %e,
            "main-thread summon dispatch failed"
        );
    }
}

/// Pure monitor rectangle used for containment checks and unit tests.
#[derive(Debug, Clone, Copy)]
struct MonitorBounds {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    scale_factor: f64,
}

/// Test whether `(x, y)` lies inside `bounds`.
///
/// On macOS (`point_is_logical == true`), `kCGWindowBounds` reports logical
/// screen points while Tauri's `Monitor::position` and `Monitor::size` are
/// physical pixels; dividing both by `scale_factor` brings them into the same
/// logical coordinate space (`AUDIT-14`).
fn bounds_contains(bounds: MonitorBounds, x: f64, y: f64, point_is_logical: bool) -> bool {
    let scale = if point_is_logical && bounds.scale_factor > 0.0 {
        bounds.scale_factor
    } else {
        1.0
    };
    let left = bounds.x / scale;
    let top = bounds.y / scale;
    let width = bounds.width / scale;
    let height = bounds.height / scale;
    x >= left && x < left + width && y >= top && y < top + height
}

#[cfg(test)]
fn select_monitor_index(
    monitors: &[MonitorBounds],
    center: Option<(f64, f64)>,
    point_is_logical: bool,
) -> Option<usize> {
    let (x, y) = center?;
    monitors
        .iter()
        .position(|m| bounds_contains(*m, x, y, point_is_logical))
}

/// Pure physical pixel rectangle (top-left origin) used for work-area
/// placement, clamping, and unit tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PhysicalRectPx {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

/// Desired placement (position + clamped size) for the capture window in
/// physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CapturePlacement {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

/// Compute summon placement inside `work` (centered horizontally, upper third
/// vertically), clamping both size and position so the window never clips
/// outside the monitor work area (menu bar, Dock, or taskbar) at any text step.
fn compute_capture_placement(
    work: PhysicalRectPx,
    desired_w: f64,
    desired_h: f64,
) -> CapturePlacement {
    let width = (desired_w.round().max(1.0) as u32).min(work.width.max(1));
    let height = (desired_h.round().max(1.0) as u32).min(work.height.max(1));
    let max_x = work.x + (work.width.saturating_sub(width) as i32);
    let max_y = work.y + (work.height.saturating_sub(height) as i32);
    let raw_x = work.x + (work.width.saturating_sub(width) / 2) as i32;
    let raw_y = work.y + ((f64::from(work.height) / 3.0 - f64::from(height) / 2.0).round() as i32);
    CapturePlacement {
        x: raw_x.clamp(work.x, max_x),
        y: raw_y.clamp(work.y, max_y),
        width,
        height,
    }
}

/// Compute top-anchored placement after a programmatic resize while visible.
/// Keeps the top edge pinned at `anchor_top_y` (growing downward), shifts up
/// only if the grown bottom edge would cross `work.y + work.height`, and clamps
/// size to `work` on compact displays.
fn clamp_resized_capture(
    work: PhysicalRectPx,
    anchor_top_y: i32,
    new_w: u32,
    new_h: u32,
) -> CapturePlacement {
    let width = new_w.max(1).min(work.width.max(1));
    let height = new_h.max(1).min(work.height.max(1));
    let max_x = work.x + (work.width.saturating_sub(width) as i32);
    let max_y = work.y + (work.height.saturating_sub(height) as i32);
    let x = (work.x + (work.width.saturating_sub(width) / 2) as i32).clamp(work.x, max_x);
    let y = anchor_top_y.clamp(work.y, max_y);
    CapturePlacement {
        x,
        y,
        width,
        height,
    }
}

fn ensure_resize_guard(app: &AppHandle, window: &tauri::WebviewWindow) {
    if RESIZE_GUARD_INSTALLED.swap(true, Ordering::AcqRel) {
        return;
    }
    let app_handle = app.clone();
    window.on_window_event(move |event| {
        if !matches!(event, tauri::WindowEvent::Resized(_)) {
            return;
        }
        let inner = app_handle.clone();
        let _ = app_handle.run_on_main_thread(move || {
            clamp_capture_on_resize(&inner);
        });
    });
}

fn clamp_capture_on_resize(app: &AppHandle) {
    let Some(window) = app.get_webview_window("capture") else {
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    let Ok(cur_pos) = window.outer_position() else {
        return;
    };
    let Ok(cur_size) = window.inner_size() else {
        return;
    };
    if cur_size.width == 0 || cur_size.height == 0 {
        return;
    }
    let Some(monitor) = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten())
    else {
        return;
    };
    let work_rect = monitor.work_area();
    let work = PhysicalRectPx {
        x: work_rect.position.x,
        y: work_rect.position.y,
        width: work_rect.size.width,
        height: work_rect.size.height,
    };
    if work.width == 0 || work.height == 0 {
        return;
    }
    let anchor_y = CAPTURE_ANCHOR_Y
        .lock()
        .ok()
        .and_then(|g| *g)
        .unwrap_or(cur_pos.y);
    let target = clamp_resized_capture(work, anchor_y, cur_size.width, cur_size.height);
    if target.width != cur_size.width || target.height != cur_size.height {
        let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            target.width,
            target.height,
        )));
    }
    if target.x != cur_pos.x || target.y != cur_pos.y {
        let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
            target.x, target.y,
        )));
    }
}

/// Center the capture window horizontally, in the upper third of the monitor
/// work area containing the focused window, falling back to the primary
/// display. Long notes grow it downward. Runs on the main thread.
fn position_capture(app: &AppHandle, center: Option<(f64, f64)>) {
    let Some(window) = app.get_webview_window("capture") else {
        return;
    };
    ensure_resize_guard(app, &window);
    let monitors = app.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return;
    }
    let target: Option<tauri::Monitor> = center
        .and_then(|(x, y)| monitors.iter().find(|m| monitor_contains(m, x, y)).cloned())
        .or_else(|| app.primary_monitor().ok().flatten())
        .or_else(|| monitors.first().cloned());
    let Some(monitor) = target else { return };
    let scale = monitor.scale_factor();
    let work_rect = monitor.work_area();
    let work = PhysicalRectPx {
        x: work_rect.position.x,
        y: work_rect.position.y,
        width: work_rect.size.width,
        height: work_rect.size.height,
    };
    if work.width == 0 || work.height == 0 {
        return;
    }
    // The view sizes the window per text step (and preserves grown height for
    // a kept draft), so read it back in logical px and place it at the target
    // display's scale, clamped to the monitor work area.
    let (lw, lh) = window
        .inner_size()
        .ok()
        .zip(window.scale_factor().ok())
        .filter(|(_, f)| *f > 0.0)
        .map(|(s, f)| (f64::from(s.width) / f, f64::from(s.height) / f))
        .unwrap_or(CAPTURE_LOGICAL_SIZE);
    let desired_w = lw * scale;
    let desired_h = lh * scale;
    let placement = compute_capture_placement(work, desired_w, desired_h);
    if let Ok(mut anchor) = CAPTURE_ANCHOR_Y.lock() {
        *anchor = Some(placement.y);
    }
    if f64::from(placement.width) < desired_w.round()
        || f64::from(placement.height) < desired_h.round()
    {
        let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize::new(
            placement.width,
            placement.height,
        )));
    }
    let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition::new(
        placement.x,
        placement.y,
    )));
}

fn monitor_contains(monitor: &tauri::Monitor, x: f64, y: f64) -> bool {
    let pos = monitor.position();
    let size = monitor.size();
    let bounds = MonitorBounds {
        x: pos.x as f64,
        y: pos.y as f64,
        width: size.width as f64,
        height: size.height as f64,
        scale_factor: monitor.scale_factor(),
    };
    bounds_contains(bounds, x, y, cfg!(target_os = "macos"))
}

/// Show and focus the capture window in the same turn. macOS goes through
/// the NSPanel handle (non-activating show + make key); other platforms
/// use the plain window.
fn show_capture(app: &AppHandle) {
    // Task 18: bench marker — the window is ordered front now; the webview
    // reports `ui_first_keystroke` when the char actually renders.
    if let Some(markers) = app.try_state::<neutron::bench::BenchMarkers>() {
        markers.mark("capture_shown");
    }
    #[cfg(target_os = "macos")]
    {
        use tauri_nspanel::ManagerExt;
        match app.get_webview_panel("capture") {
            Ok(panel) => panel.make_key_and_order_front(),
            Err(_) => {
                tracing::warn!(
                    event = "capture.panel.missing",
                    "panel handle missing; falling back to plain window show"
                );
                if let Some(window) = app.get_webview_window("capture") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(window) = app.get_webview_window("capture") {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

/// `capture.tuck` (H1). In one main-thread turn: return focus to the
/// recorded app only while capture is still foreground, then hide (the
/// order Windows needs, see [`neutron::focus::tuck`]); then release the
/// capture lease. `seq` is the last summon the view saw: an older one means
/// a newer summon already re-showed the window, so this tuck is stale.
pub async fn tuck_capture(app: &AppHandle, seq: Option<u64>) {
    let focus = app.try_state::<FocusPort>().map(|s| s.0.clone());
    let inner = app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dispatched = app.run_on_main_thread(move || {
        let stale = seq.is_some_and(|s| s < SUMMONS.load(Ordering::Relaxed));
        let hidden = neutron::focus::tuck(
            stale,
            capture_is_foreground(&inner),
            || {
                if let Some(focus) = &focus {
                    // The OS adapter never awaits; this only drives it.
                    futures::executor::block_on(focus.restore_recorded());
                }
            },
            || {
                if let Some(window) = inner.get_webview_window("capture") {
                    let _ = window.hide();
                }
            },
        );
        if hidden {
            set_capture_lease(&inner, false);
        }
        let _ = tx.send(hidden);
    });
    if let Err(e) = dispatched {
        tracing::error!(event = "capture.tuck_failed", error = %e, "main-thread tuck dispatch failed");
        return;
    }
    if !rx.await.unwrap_or(false) {
        tracing::debug!(
            event = "capture.tuck_stale",
            "a newer summon owns the window"
        );
    }
}

/// Is the capture window still where the keys go? Windows: the foreground
/// window. macOS: the panel is key (it never activates the app).
#[cfg(target_os = "windows")]
fn capture_is_foreground(app: &AppHandle) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let Some(hwnd) = app
        .get_webview_window("capture")
        .and_then(|w| w.hwnd().ok())
    else {
        return false;
    };
    // SAFETY: a plain query; the handles are compared, never dereferenced.
    std::ptr::eq(unsafe { GetForegroundWindow() }, hwnd.0 as HWND)
}

#[cfg(target_os = "macos")]
fn capture_is_foreground(app: &AppHandle) -> bool {
    use tauri_nspanel::ManagerExt;
    match app.get_webview_panel("capture") {
        Ok(panel) => panel.as_panel().isKeyWindow(),
        Err(_) => app
            .get_webview_window("capture")
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false),
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn capture_is_foreground(_app: &AppHandle) -> bool {
    false
}

// ---------------------------------------------------------------------------
// Platform dressing (main thread, called from `.setup()`)
// ---------------------------------------------------------------------------

/// macOS: convert the pre-created capture window into a real non-activating
/// `NSPanel` — floating level, visible on all Spaces, never activates
/// Neutron when shown (Spotlight-style). Must run on the main thread.
#[cfg(target_os = "macos")]
pub fn setup_capture_panel(app: &AppHandle) {
    use tauri_nspanel::objc2_app_kit::{
        NSFloatingWindowLevel, NSWindowCollectionBehavior, NSWindowStyleMask,
    };
    use tauri_nspanel::{tauri_panel, WebviewWindowExt};

    tauri_panel! {
        panel!(CapturePanel {
            config: {
                can_become_key_window: true,
                can_become_main_window: false,
                is_floating_panel: true
            }
        })
    }

    let Some(window) = app.get_webview_window("capture") else {
        tracing::error!(
            event = "capture.panel.no_window",
            "capture window missing at panel setup"
        );
        return;
    };
    let panel = match window.to_panel::<CapturePanel>() {
        Ok(panel) => panel,
        Err(e) => {
            tracing::error!(
                event = "capture.panel.failed",
                error = %e,
                "NSPanel conversion failed; capture falls back to a plain window"
            );
            return;
        }
    };
    panel.set_level(NSFloatingWindowLevel as i64);
    panel.set_collection_behavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::FullScreenAuxiliary,
    );
    if let Err(e) = panel.add_style_mask(NSWindowStyleMask::NonactivatingPanel) {
        tracing::warn!(
            event = "capture.panel.style_mask_failed",
            error = %e,
            "non-activating mask not applied; panel may activate the app"
        );
    }
    tracing::info!(
        event = "capture.panel.ready",
        "capture window is a non-activating NSPanel"
    );
}

/// Windows: mark the capture window a tool window (`WS_EX_TOOLWINDOW`: no
/// taskbar button, no Alt+Tab entry), always-on-top, and square: Windows 11
/// rounds floating windows, Gallery doesn't (DWM corner preference off;
/// a no-op before Windows 11). Tauri exposes always-on-top; the rest needs
/// the raw `HWND`. Must run on the main thread.
#[cfg(target_os = "windows")]
pub fn setup_capture_window_flags(app: &AppHandle) {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST, SWP_NOMOVE,
        SWP_NOSIZE, WS_EX_TOOLWINDOW,
    };

    let Some(window) = app.get_webview_window("capture") else {
        tracing::error!(
            event = "capture.toolwindow.no_window",
            "capture window missing at tool-window setup"
        );
        return;
    };
    if let Err(e) = window.set_always_on_top(true) {
        tracing::warn!(
            event = "capture.toolwindow.topmost_failed",
            error = %e,
            "always-on-top not applied"
        );
    }
    match window.hwnd() {
        Ok(hwnd) => {
            // SAFETY: plain Win32 style-bit twiddling on our own window;
            // the HWND comes from Tauri and is valid for the window's life.
            unsafe {
                let hwnd = hwnd.0 as HWND;
                let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW as isize);
                SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
                let square = DWMWCP_DONOTROUND;
                DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                    (&square as *const i32).cast(),
                    std::mem::size_of::<i32>() as u32,
                );
            }
            tracing::info!(
                event = "capture.toolwindow.ready",
                "capture is a topmost tool window"
            );
        }
        Err(e) => {
            tracing::warn!(
                event = "capture.toolwindow.hwnd_failed",
                error = %e,
                "WS_EX_TOOLWINDOW not applied"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retina_2x_logical_point_selects_secondary_monitor_correctly() {
        // Primary: MacBook Retina 2x (logical 1440x900 -> Tauri physical 2880x1800 at 0,0).
        // Secondary: External 1x (logical 1920x1080 at 1440,0 -> physical 1920x1080 at 1440,0).
        let monitors = vec![
            MonitorBounds {
                x: 0.0,
                y: 0.0,
                width: 2880.0,
                height: 1800.0,
                scale_factor: 2.0,
            },
            MonitorBounds {
                x: 1440.0,
                y: 0.0,
                width: 1920.0,
                height: 1080.0,
                scale_factor: 1.0,
            },
        ];

        // Logical center (2000, 500) from kCGWindowBounds is on the secondary
        // display. Without dividing by scale_factor, 2000 < 2880 would falsely
        // match the primary Retina display.
        assert_eq!(
            select_monitor_index(&monitors, Some((2000.0, 500.0)), true),
            Some(1),
            "logical point on secondary monitor must select monitor 1"
        );
        // Logical center (720, 450) is on the primary Retina monitor.
        assert_eq!(
            select_monitor_index(&monitors, Some((720.0, 450.0)), true),
            Some(0)
        );
        // Dual Retina 2x monitors: secondary starts at logical x=1440 -> physical x=2880.
        let dual_retina = vec![
            MonitorBounds {
                x: 0.0,
                y: 0.0,
                width: 2880.0,
                height: 1800.0,
                scale_factor: 2.0,
            },
            MonitorBounds {
                x: 2880.0,
                y: 0.0,
                width: 3840.0,
                height: 2160.0,
                scale_factor: 2.0,
            },
        ];
        assert_eq!(
            select_monitor_index(&dual_retina, Some((2100.0, 600.0)), true),
            Some(1),
            "logical point on 2x secondary display must match after scaling both position & size"
        );
        // On Windows (physical points), no division occurs.
        assert_eq!(
            select_monitor_index(&dual_retina, Some((2100.0, 600.0)), false),
            Some(0)
        );
        assert_eq!(
            select_monitor_index(&dual_retina, Some((3200.0, 600.0)), false),
            Some(1)
        );
    }

    #[test]
    fn capture_lease_toggle_is_idempotent_across_repeated_summons() {
        let leases = neutron::updater::BusyLeases::default();
        assert!(!leases.is_busy());
        leases.set_capture_held(true);
        leases.set_capture_held(true);
        leases.set_capture_held(true);
        assert_eq!(leases.busy_count(), 1, "F2-while-open never leaks a lease");
        leases.set_capture_held(false);
        assert_eq!(leases.busy_count(), 0);
        assert!(!leases.is_busy());
        // Extra release is a safe no-op.
        leases.set_capture_held(false);
        assert_eq!(leases.busy_count(), 0);
    }

    #[test]
    fn summon_placement_centers_in_upper_third_of_work_area_and_clamps_large_steps() {
        // 13" MacBook Retina 2x work area (below 25pt menu bar, above Dock).
        let mac_work = PhysicalRectPx {
            x: 0,
            y: 50,
            width: 2880,
            height: 1620,
        };
        let m_empty = compute_capture_placement(mac_work, 608.0 * 2.0, 166.0 * 2.0);
        assert_eq!(m_empty.width, 1216);
        assert_eq!(m_empty.height, 332);
        assert_eq!(m_empty.x, (2880 - 1216) / 2);
        assert_eq!(m_empty.y, 50 + 540 - 166);
        assert!(m_empty.y >= mac_work.y);
        assert!(m_empty.y + m_empty.height as i32 <= mac_work.y + mac_work.height as i32);

        // Compact Windows laptop (1280x720 @ 125%, work height 528 logical -> 660 physical)
        // with XL grown draft (795x471 logical -> 994x589 physical): never clips top/bottom.
        let compact_work = PhysicalRectPx {
            x: 0,
            y: 0,
            width: 1280,
            height: 660,
        };
        let xl_grown = compute_capture_placement(compact_work, 994.0, 589.0);
        assert_eq!(xl_grown.width, 994);
        assert_eq!(xl_grown.height, 589);
        assert_eq!(xl_grown.y, 0);
        assert!(xl_grown.y + xl_grown.height as i32 <= compact_work.height as i32);

        // Ultra-compact work area shorter than XL grown height clamps height to work area.
        let tiny_work = PhysicalRectPx {
            x: -1024,
            y: 30,
            width: 1024,
            height: 420,
        };
        let clamped = compute_capture_placement(tiny_work, 795.0, 471.0);
        assert_eq!(clamped.height, 420);
        assert_eq!(clamped.y, 30);
        assert!(clamped.x >= tiny_work.x);
        assert!(clamped.x + clamped.width as i32 <= tiny_work.x + tiny_work.width as i32);
    }

    #[test]
    fn resize_clamp_keeps_top_anchor_downward_growth_and_work_area_bounds() {
        let work = PhysicalRectPx {
            x: 0,
            y: 25,
            width: 1280,
            height: 528,
        };
        // Initial XL summon anchor near upper third: 25 + round(528/3 - 217/2) = 25 + 68 = 93.
        let initial = compute_capture_placement(work, 795.0, 217.0);
        assert_eq!(initial.y, 93);

        // Normal growth within work area keeps top edge anchored at `initial.y` (93).
        let mid = clamp_resized_capture(work, initial.y, 795, 360);
        assert_eq!(mid.y, initial.y);
        assert_eq!(mid.height, 360);
        assert!(mid.y + mid.height as i32 <= work.y + work.height as i32);

        // Growth that would cross bottom (93 + 471 = 564 > 553) shifts top up to 553 - 471 = 82.
        let tall = clamp_resized_capture(work, initial.y, 795, 471);
        assert_eq!(tall.height, 471);
        assert_eq!(tall.y, 25 + 528 - 471);
        assert_eq!(tall.y + tall.height as i32, work.y + work.height as i32);

        // Shrinking back restores the original top anchor (93).
        let shrunk = clamp_resized_capture(work, initial.y, 795, 217);
        assert_eq!(shrunk.y, initial.y);

        // Oversized height on an ultra-compact screen clamps height and pins to work.y.
        let tiny = PhysicalRectPx {
            x: 0,
            y: 25,
            width: 800,
            height: 400,
        };
        let capped = clamp_resized_capture(tiny, 80, 795, 471);
        assert_eq!(capped.height, 400);
        assert_eq!(capped.y, 25);
    }
}
