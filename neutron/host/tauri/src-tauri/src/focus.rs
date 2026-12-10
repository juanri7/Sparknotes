//! OS focus tracking behind the [`AppFocus`](crate::ports::AppFocus) port
//! (task 10, FR-7).
//!
//! [`OsAppFocus`] is the real adapter. It is stateful: `record_active`
//! snapshots the currently focused application (called on the hotkey press,
//! *before* the capture window shows); `restore_recorded` best-effort
//! returns focus to it (called at the start of the SA-2 exit animation via
//! `capture.tuck`); `focus_center` reports the focused window's center in
//! screen coordinates so the summon can place the capture window on the
//! display containing it.
//!
//! Platform notes:
//! - macOS: snapshot via `active-win-pos` (CGWindowList, no permissions
//!   needed); restore via `NSRunningApplication::activateWithOptions`
//!   (ignoring other apps). The capture window itself is a non-activating
//!   `NSPanel`, so recording on the hotkey press sees the *previous* app.
//! - Windows: snapshot via `GetForegroundWindow`/`GetWindowThreadProcessId`/
//!   `GetWindowRect`; restore via `SetForegroundWindow` (best-effort — the
//!   OS may refuse when the calling thread has no input attachment).
//! - Other targets (Linux is not a Neutron target): every method degrades
//!   to a logged no-op / `None`, so the capture slice still works with
//!   primary-display placement.

use std::sync::Mutex;

use async_trait::async_trait;

use crate::ports::AppFocus;

/// What [`OsAppFocus::record_active`] snapshotted.
#[derive(Debug, Clone)]
struct FocusSnapshot {
    /// OS process id of the focused app.
    pid: u32,
    /// Exact window handle captured on Windows (`HWND` cast to `isize`), so
    /// multi-window apps (browsers, terminals, editors) restore the exact
    /// window the user was in rather than an arbitrary visible window of the
    /// same PID (`AUDIT-14`). `None` on non-Windows targets.
    #[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
    hwnd: Option<isize>,
    /// Human label for logs (app name / window title).
    label: String,
    /// Center of the focused window in screen coordinates, when known.
    center: Option<(f64, f64)>,
}

/// Real [`AppFocus`](crate::ports::AppFocus) adapter.
#[derive(Debug, Default)]
pub struct OsAppFocus {
    last: Mutex<Option<FocusSnapshot>>,
}

impl OsAppFocus {
    /// Build a fresh tracker with nothing recorded.
    pub fn new() -> Self {
        Self::default()
    }
}

#[async_trait]
impl AppFocus for OsAppFocus {
    async fn record_active(&self) {
        let snapshot = platform_snapshot();
        if let Some(ref snap) = snapshot {
            tracing::debug!(
                event = "focus.recorded",
                pid = snap.pid,
                app = %snap.label,
                "captured previously focused app"
            );
        } else {
            tracing::debug!(event = "focus.record_failed", "no focused app snapshot");
        }
        *self.last.lock().expect("focus lock") = snapshot;
    }

    async fn restore_recorded(&self) {
        let snapshot = self.last.lock().expect("focus lock").clone();
        let Some(snap) = snapshot else {
            tracing::debug!(event = "focus.restore_skipped", "nothing recorded");
            return;
        };
        if platform_restore(&snap) {
            tracing::debug!(
                event = "focus.restored",
                pid = snap.pid,
                app = %snap.label,
                "focus returned to previously focused app"
            );
        } else {
            tracing::warn!(
                event = "focus.restore_failed",
                pid = snap.pid,
                app = %snap.label,
                "could not restore focus; leaving as-is"
            );
        }
    }

    async fn focus_center(&self) -> Option<(f64, f64)> {
        self.last
            .lock()
            .expect("focus lock")
            .as_ref()
            .and_then(|snap| snap.center)
    }
}

/// `capture.tuck` (H1), the part that is policy rather than OS calls; the
/// binary runs it in one main-thread turn with the real window.
///
/// - `stale`: a summon newer than the one the view is leaving already
///   showed the window again. Do nothing: hiding now would hide that one.
/// - Return focus only while the capture window still holds it. If the user
///   clicked into another app during the moment, restoring would yank them
///   back to the app they left before the capture.
/// - Restore before hiding: Windows lets `SetForegroundWindow` through only
///   while our process is foreground, and hiding first gives that away.
///
/// Returns whether the window was hidden (the lease is released only then).
pub fn tuck(stale: bool, foreground: bool, restore: impl FnOnce(), hide: impl FnOnce()) -> bool {
    if stale {
        return false;
    }
    if foreground {
        restore();
    }
    hide();
    true
}

// ---------------------------------------------------------------------------
// Platform backends
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn platform_snapshot() -> Option<FocusSnapshot> {
    let win = active_win_pos_rs::get_active_window().ok()?;
    let pid = u32::try_from(win.process_id).ok()?;
    let label = if win.app_name.is_empty() {
        win.title.clone()
    } else {
        win.app_name.clone()
    };
    let pos = win.position;
    let center = if pos.width > 0.0 && pos.height > 0.0 {
        // kCGWindowBounds is reported in logical screen coordinates (points);
        // `capture.rs` scales Tauri's physical monitor bounds by `scale_factor`
        // before containment checks (`AUDIT-14`).
        Some((pos.x + pos.width / 2.0, pos.y + pos.height / 2.0))
    } else {
        None
    };
    Some(FocusSnapshot {
        pid,
        hwnd: None,
        label,
        center,
    })
}

#[cfg(target_os = "macos")]
fn platform_restore(snap: &FocusSnapshot) -> bool {
    use objc2_app_kit::{NSApplication, NSApplicationActivationOptions, NSRunningApplication};
    use tauri_nspanel::objc2::MainThreadMarker;
    use tauri_nspanel::objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};

    let pid = snap.pid as i32;
    let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
        return false;
    };

    // macOS 14+ (Sonoma) deprecated `ActivateIgnoringOtherApps` (making it a
    // no-op) in favor of cooperative activation (`AUDIT-14`): yield activation
    // from our NSApplication to the target app, then activate it via
    // `activateFromApplication:options:` (or `NSApplication::activate` when
    // restoring to our own process).
    let is_macos_14_plus =
        NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(NSOperatingSystemVersion {
            majorVersion: 14,
            minorVersion: 0,
            patchVersion: 0,
        });
    if is_macos_14_plus {
        let current = NSRunningApplication::currentApplication();
        if let Some(mtm) = MainThreadMarker::new() {
            let ns_app = NSApplication::sharedApplication(mtm);
            if std::process::id() == snap.pid {
                ns_app.activate();
                return true;
            }
            ns_app.yieldActivationToApplication(&app);
        }
        if app.activateFromApplication_options(&current, NSApplicationActivationOptions::empty()) {
            return true;
        }
        return app.activateWithOptions(NSApplicationActivationOptions::empty());
    }

    // macOS 13 and earlier still honor `ActivateIgnoringOtherApps`.
    #[allow(deprecated)]
    app.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps)
}

/// Pure exact-HWND restore policy (`AUDIT-14`): prefer the recorded `HWND`
/// whenever it is still a live window owned by `snap.pid`, and fall back to
/// enumerating visible top-level windows by `snap.pid` only when the recorded
/// handle is missing, destroyed, or reassigned to another process.
#[cfg(any(target_os = "windows", test))]
fn restore_hwnd_with_fallback(
    snap: &FocusSnapshot,
    is_valid_window: impl FnOnce(isize, u32) -> bool,
    mut focus_hwnd: impl FnMut(isize) -> bool,
    find_by_pid: impl FnOnce(u32) -> Option<isize>,
) -> bool {
    if let Some(hwnd) = snap.hwnd.filter(|&h| h != 0) {
        if is_valid_window(hwnd, snap.pid) {
            return focus_hwnd(hwnd);
        }
    }
    match find_by_pid(snap.pid) {
        Some(hwnd) if hwnd != 0 => focus_hwnd(hwnd),
        _ => false,
    }
}

#[cfg(target_os = "windows")]
fn platform_snapshot() -> Option<FocusSnapshot> {
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId,
    };

    // SAFETY: plain Win32 queries; null/out-param handling is checked below.
    unsafe {
        let hwnd: HWND = GetForegroundWindow();
        if hwnd.is_null() {
            return None;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        let center = if GetWindowRect(hwnd, &mut rect) != 0
            && rect.right > rect.left
            && rect.bottom > rect.top
        {
            Some((
                f64::from(rect.left + rect.right) / 2.0,
                f64::from(rect.top + rect.bottom) / 2.0,
            ))
        } else {
            None
        };
        // Persist the exact foreground HWND alongside the pid so multi-window
        // apps restore the exact window the user left (`AUDIT-14`).
        Some(FocusSnapshot {
            pid,
            hwnd: Some(hwnd as isize),
            label: format!("pid:{pid}"),
            center,
        })
    }
}

#[cfg(target_os = "windows")]
fn platform_restore(snap: &FocusSnapshot) -> bool {
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsWindow, IsWindowVisible, SetForegroundWindow,
    };

    struct Ctx {
        pid: u32,
        found: HWND,
    }

    // SAFETY: EnumWindows callback contract — `lparam` round-trips our
    // `*mut Ctx`; we stop enumeration at the first visible top-level
    // window owned by the recorded pid.
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut Ctx);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == ctx.pid && IsWindowVisible(hwnd) != 0 {
            ctx.found = hwnd;
            return 0; // stop
        }
        1 // continue
    }

    restore_hwnd_with_fallback(
        snap,
        |raw_hwnd, expected_pid| unsafe {
            let hwnd = raw_hwnd as HWND;
            if IsWindow(hwnd) == 0 {
                return false;
            }
            let mut actual_pid: u32 = 0;
            GetWindowThreadProcessId(hwnd, &mut actual_pid);
            actual_pid == expected_pid
        },
        |raw_hwnd| unsafe { SetForegroundWindow(raw_hwnd as HWND) != 0 },
        |pid| unsafe {
            let mut ctx = Ctx {
                pid,
                found: std::ptr::null_mut(),
            };
            EnumWindows(Some(enum_cb), &mut ctx as *mut Ctx as LPARAM);
            if ctx.found.is_null() {
                None
            } else {
                Some(ctx.found as isize)
            }
        },
    )
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn platform_snapshot() -> Option<FocusSnapshot> {
    tracing::debug!(
        event = "focus.unsupported_platform",
        "focus tracking is a no-op"
    );
    None
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn platform_restore(_snap: &FocusSnapshot) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::tuck;
    use std::cell::RefCell;

    fn run(stale: bool, foreground: bool) -> (bool, Vec<&'static str>) {
        let calls = RefCell::new(Vec::new());
        let hidden = tuck(
            stale,
            foreground,
            || calls.borrow_mut().push("restore"),
            || calls.borrow_mut().push("hide"),
        );
        (hidden, calls.into_inner())
    }

    #[test]
    fn tuck_restores_focus_before_hiding_while_foreground() {
        assert_eq!(run(false, true), (true, vec!["restore", "hide"]));
    }

    #[test]
    fn tuck_never_steals_focus_back_once_the_user_moved_on() {
        assert_eq!(run(false, false), (true, vec!["hide"]));
    }

    #[test]
    fn a_stale_tuck_leaves_the_newer_summon_alone() {
        assert_eq!(run(true, true), (false, vec![]));
    }

    #[test]
    fn windows_restore_prefers_valid_exact_hwnd_over_pid_enum() {
        let snap = super::FocusSnapshot {
            pid: 4242,
            hwnd: Some(0x1234),
            label: "pid:4242".to_string(),
            center: None,
        };
        let mut focused = Vec::new();
        let mut fallback_called = false;
        let ok = super::restore_hwnd_with_fallback(
            &snap,
            |hwnd, pid| hwnd == 0x1234 && pid == 4242,
            |hwnd| {
                focused.push(hwnd);
                true
            },
            |_pid| {
                fallback_called = true;
                Some(0x9999)
            },
        );
        assert!(ok);
        assert_eq!(focused, vec![0x1234]);
        assert!(
            !fallback_called,
            "PID enumeration must not run when exact HWND is valid"
        );
    }

    #[test]
    fn windows_restore_falls_back_to_pid_when_hwnd_is_stale_or_reassigned() {
        let snap = super::FocusSnapshot {
            pid: 4242,
            hwnd: Some(0x1234),
            label: "pid:4242".to_string(),
            center: None,
        };
        let mut focused = Vec::new();
        let ok = super::restore_hwnd_with_fallback(
            &snap,
            |_hwnd, _pid| false,
            |hwnd| {
                focused.push(hwnd);
                true
            },
            |pid| {
                assert_eq!(pid, 4242);
                Some(0x5678)
            },
        );
        assert!(ok);
        assert_eq!(focused, vec![0x5678]);
    }
}
