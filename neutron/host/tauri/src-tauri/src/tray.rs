//! Task 10 tray menu: New capture (the bound hotkey) · Open Spark ·
//! [Spark X is available | Update ready — restart to apply] · Settings… ·
//! Quit Spark.
//!
//! The app launches to tray with no visible windows (AD-5); main-window
//! close hides to tray instead of quitting. The conditional update row is
//! refreshed through [`set_update_row`]; clicking it opens Spark, where the
//! Settings button carries the matching dot.

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
#[cfg(any(target_os = "windows", test))]
use std::time::Instant;

use tauri::{
    image::Image,
    menu::{Menu, MenuItemBuilder, PredefinedMenuItem},
    tray::{TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder,
};

const TRAY_ID: &str = "main";

/// Managed dynamic tray status. Seeded once before the first OS tray menu
/// build (`AUDIT-29`) so startup avoids double menu construction, and caches
/// the main window's appearance init script in memory so `open_main` never
/// reads `settings.json` synchronously from disk.
#[derive(Debug)]
pub struct TrayStatus {
    inner: Mutex<TrayStatusInner>,
    /// The capture hotkey actually registered (H12); seeded from settings
    /// before building the tray menu once at startup (`AUDIT-29`).
    capture_hotkey: Mutex<Option<String>>,
    /// Cached JS init script derived from `Settings::appearance` + `motion`,
    /// updated on `settings.changed` (`AUDIT-29`).
    appearance_init_script: Mutex<String>,
    /// Cached reduced-motion setting (`Settings::motion == Reduced`) so
    /// `tray.blink` can fall back from the 2-beat arrival pulse to a calm
    /// single static ring without touching disk.
    reduced_motion: AtomicBool,
}

fn is_reduced_motion_setting(settings: &neutron::contracts_gen::Settings) -> bool {
    matches!(
        settings.motion,
        Some(neutron::contracts_gen::MotionPreference::Reduced)
    )
}

impl TrayStatus {
    fn new(
        initial_hotkey: Option<String>,
        initial_settings: &neutron::contracts_gen::Settings,
    ) -> Self {
        Self {
            inner: Mutex::new(TrayStatusInner { update_row: None }),
            capture_hotkey: Mutex::new(initial_hotkey),
            appearance_init_script: Mutex::new(neutron::settings::appearance_init_script(
                initial_settings,
            )),
            reduced_motion: AtomicBool::new(is_reduced_motion_setting(initial_settings)),
        }
    }

    fn cached_init_script(&self) -> String {
        self.appearance_init_script
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn is_reduced_motion(&self) -> bool {
        self.reduced_motion.load(Ordering::Relaxed)
    }

    fn update_appearance(&self, settings: &neutron::contracts_gen::Settings) {
        let script = neutron::settings::appearance_init_script(settings);
        *self
            .appearance_init_script
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = script;
        self.reduced_motion
            .store(is_reduced_motion_setting(settings), Ordering::Relaxed);
    }
}

/// Refresh the cached main-window appearance init script from the latest
/// committed settings (`AUDIT-29`). Called on `settings.changed` so
/// `open_main` never touches `settings.json` synchronously on window open.
pub fn set_appearance_init_script(app: &AppHandle, settings: &neutron::contracts_gen::Settings) {
    if let Some(status) = app.try_state::<TrayStatus>() {
        status.update_appearance(settings);
    }
}

/// Record the capture hotkey that is live, so "New capture" shows the
/// user's binding rather than the default (H12).
pub fn set_capture_hotkey(app: &AppHandle, accelerator: &str) {
    let changed = if let Some(status) = app.try_state::<TrayStatus>() {
        let mut slot = status.capture_hotkey.lock().expect("tray hotkey lock");
        if slot.as_deref() == Some(accelerator) {
            false
        } else {
            *slot = Some(accelerator.to_string());
            true
        }
    } else {
        false
    };
    if changed {
        refresh(app);
    }
}

#[derive(Debug, Default, Clone)]
struct TrayStatusInner {
    update_row: Option<String>,
}

/// Called on `update.available` / `update.ready` (a label) and
/// `update.applied` (`None`).
pub fn set_update_row(app: &AppHandle, label: Option<String>) {
    let changed = if let Some(status) = app.try_state::<TrayStatus>() {
        let mut inner = status.inner.lock().expect("tray status lock");
        if inner.update_row == label {
            false
        } else {
            inner.update_row = label;
            true
        }
    } else {
        false
    };
    if changed {
        refresh(app);
    }
}

/// Rebuild the menu from current status. Called on build and on every
/// status change.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_menu(app) {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                tracing::error!(event = "tray.menu_refresh.failed", error = %e);
            }
        }
        Err(e) => tracing::error!(event = "tray.menu_build.failed", error = %e),
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let status = app
        .try_state::<TrayStatus>()
        .map(|s| s.inner.lock().expect("tray status lock").clone())
        .unwrap_or_default();

    let keys = app
        .try_state::<TrayStatus>()
        .and_then(|s| s.capture_hotkey.lock().expect("tray hotkey lock").clone())
        .unwrap_or_else(|| crate::capture::CAPTURE_HOTKEY.to_string());
    // A binding the menu can't render as an accelerator still shows, as text.
    let new_capture = match MenuItemBuilder::with_id("new-capture", "New capture")
        .accelerator(&keys)
        .build(app)
    {
        Ok(item) => item,
        Err(_) => {
            MenuItemBuilder::with_id("new-capture", format!("New capture ({keys})")).build(app)?
        }
    };
    let open = MenuItemBuilder::with_id("open", "Open Spark").build(app)?;
    let settings = MenuItemBuilder::with_id("settings", "Settings…").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Spark").build(app)?;

    let menu = Menu::with_items(
        app,
        &[&new_capture, &open, &PredefinedMenuItem::separator(app)?],
    )?;

    // Conditional update row, hidden when there's nothing to say. It opens
    // Spark: Download and Restart live in Settings → General, where the
    // editor is flushed before a restart.
    if let Some(label) = &status.update_row {
        menu.append(&MenuItemBuilder::with_id("update", label).build(app)?)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }

    menu.append(&settings)?;
    menu.append(&quit)?;
    Ok(menu)
}

/// Show the main window, creating it on first open (AD-5: it is never
/// pre-created). "Settings…" opens the same window — v1 settings live in
/// the main UI (decision, task 10). Close hides it, so later opens reuse it.
pub(crate) fn open_main(app: &AppHandle) {
    let window = match app.get_webview_window("main") {
        Some(window) => window,
        None => {
            // AUDIT-29: read the cached appearance init script from managed
            // memory instead of synchronously reading `settings.json` from disk.
            let init_script =
                app.try_state::<TrayStatus>()
                    .map(|s| s.cached_init_script())
                    .unwrap_or_else(|| {
                        neutron::settings::appearance_init_script(
                            &neutron::settings::default_settings(),
                        )
                    });
            match WebviewWindowBuilder::new(app, "main", WebviewUrl::App("main.html".into()))
                .title("Spark")
                // AD-18: appearance on <html> before the first frame.
                .initialization_script(init_script)
                .inner_size(1100.0, 720.0)
                .min_inner_size(720.0, 480.0)
                // Wave 3B: images dropped on the note body are HTML5 drops;
                // WebView2 only delivers them with Tauri's handler off. No
                // code listens for Tauri `DragDropEvent`s.
                .disable_drag_drop_handler()
                .build()
            {
                Ok(window) => window,
                Err(e) => {
                    tracing::error!(event = "tray.open_main.create_failed", error = %e);
                    return;
                }
            }
        }
    };
    let _ = window.show();
    let _ = window.set_focus();
}

/// `main.pin`: while set, Open Spark only shows (first-run onboarding pins it).
/// Process state, so a restart unpins.
static PINNED: AtomicBool = AtomicBool::new(false);

pub(crate) fn set_pinned(pinned: bool) {
    PINNED.store(pinned, Ordering::Relaxed);
}

/// Open Spark hides the main window only when it is really in front:
/// visible, focused and not minimized, and never while pinned. Anything else
/// is a show.
pub(crate) fn should_hide(visible: bool, focused: bool, minimized: bool, pinned: bool) -> bool {
    !pinned && visible && focused && !minimized
}

/// The Open Spark hotkey (`app.toggle`): show the main window on the Inbox,
/// or hide it when it is already in front. `main.toggled` tells the UI which,
/// so the shell lands on the Inbox and onboarding/Settings hear the key.
pub(crate) fn toggle_main(app: &AppHandle) {
    let window = app.get_webview_window("main");
    let in_front = window.as_ref().is_some_and(|w| {
        should_hide(
            w.is_visible().unwrap_or(false),
            w.is_focused().unwrap_or(false),
            w.is_minimized().unwrap_or(false),
            PINNED.load(Ordering::Relaxed),
        )
    });
    if in_front {
        if let Some(w) = &window {
            let _ = w.hide();
        }
        // Only the window hides, never the app: a hidden macOS app keeps its
        // later windows (capture included) from appearing until unhidden.
    } else {
        if let Some(w) = &window {
            if w.is_minimized().unwrap_or(false) {
                let _ = w.unminimize();
            }
        }
        open_main(app);
    }
    let payload =
        serde_json::to_value(neutron::contracts_gen::MainToggledPayload { visible: !in_front })
            .expect("main.toggled serializes");
    neutron::wire::emit_contract_event(
        app,
        "main.toggled",
        neutron::wire::envelope("main.toggled", payload),
    );
}

/// Build the tray once at startup with the seeded capture hotkey and
/// cached appearance init script (`AUDIT-29`).
pub fn build(
    app: &AppHandle,
    initial_hotkey: Option<String>,
    initial_settings: &neutron::contracts_gen::Settings,
) -> tauri::Result<()> {
    app.manage(TrayStatus::new(initial_hotkey, initial_settings));
    let menu = build_menu(app)?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(companion(app, false))
        .icon_as_template(cfg!(target_os = "macos"))
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "new-capture" => crate::capture::summon_capture_from_tray(app),
            "open" | "settings" | "update" => open_main(app),
            "quit" => app.exit(0),
            id => tracing::warn!(event = "tray.menu.unknown", id, "unknown tray menu id"),
        })
        // H12: a left click shows the menu only; it used to also open the
        // main window, so both happened at once.
        .build(app)?;
    // H3: the menu opening (or a hover) re-reads the taskbar theme.
    app.on_tray_icon_event(|app, event| {
        if matches!(
            event,
            TrayIconEvent::Enter { .. } | TrayIconEvent::Click { .. }
        ) {
            follow_taskbar(app);
        }
    });
    Ok(())
}

// ---------------------------------------------------------------------------
// Tray art (H3) and the save arrival pulse (H4 / OQ-17)
// ---------------------------------------------------------------------------

/// One timed step in a tray arrival pulse: wait `delay`, then draw `blink`
/// (`true` = ring on, `false` = idle) iff this generation is still current.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BlinkStep {
    delay: Duration,
    blink: bool,
}

/// OQ-17 full-motion 2-beat arrival pulse:
/// ring on (130 ms) -> brief settle off (70 ms) -> ring on (110 ms) -> idle.
const BLINK_PULSE_STEPS: [BlinkStep; 4] = [
    BlinkStep {
        delay: Duration::ZERO,
        blink: true,
    },
    BlinkStep {
        delay: Duration::from_millis(130),
        blink: false,
    },
    BlinkStep {
        delay: Duration::from_millis(70),
        blink: true,
    },
    BlinkStep {
        delay: Duration::from_millis(110),
        blink: false,
    },
];

/// Reduced-motion tray blink: a single calm static ring (240 ms) -> idle.
const BLINK_REDUCED_STEPS: [BlinkStep; 2] = [
    BlinkStep {
        delay: Duration::ZERO,
        blink: true,
    },
    BlinkStep {
        delay: Duration::from_millis(240),
        blink: false,
    },
];

fn blink_schedule(reduced_motion: bool) -> &'static [BlinkStep] {
    if reduced_motion {
        &BLINK_REDUCED_STEPS
    } else {
        &BLINK_PULSE_STEPS
    }
}

/// The taskbar theme the icon was last drawn for: 0 none yet, 1 dark, 2 light.
static DRAWN: AtomicU8 = AtomicU8::new(0);

/// Generation counter for overlapping save blinks: only the latest blink's
/// timer may advance the pulse or restore the idle icon.
static BLINK_GEN: AtomicU64 = AtomicU64::new(0);

fn next_blink_gen(counter: &AtomicU64) -> u64 {
    counter.fetch_add(1, Ordering::SeqCst) + 1
}

fn is_current_blink(counter: &AtomicU64, gen_id: u64) -> bool {
    counter.load(Ordering::SeqCst) == gen_id
}

/// Execute the delayed steps of a blink schedule, aborting immediately if a
/// newer generation supersedes `gen_id`. Step 0 (`delay == 0`) is drawn
/// synchronously by the caller so the first ring paints without scheduling lag.
async fn run_blink_tail_with<F, S, Fut>(
    counter: &AtomicU64,
    gen_id: u64,
    tail: &[BlinkStep],
    mut sleep: S,
    mut on_draw: F,
) where
    F: FnMut(bool),
    S: FnMut(Duration) -> Fut,
    Fut: Future<Output = ()>,
{
    for step in tail {
        if !step.delay.is_zero() {
            sleep(step.delay).await;
        }
        if !is_current_blink(counter, gen_id) {
            return;
        }
        on_draw(step.blink);
    }
}

/// Each art set, idle then blink (a 2px ring), at 1x (24px) and 2x.
macro_rules! art {
    ($set:literal) => {
        [
            [
                include_bytes!(concat!("../icons/tray/", $set, "-idle.png")).as_slice(),
                include_bytes!(concat!("../icons/tray/", $set, "-idle@2x.png")).as_slice(),
            ],
            [
                include_bytes!(concat!("../icons/tray/", $set, "-blink.png")).as_slice(),
                include_bytes!(concat!("../icons/tray/", $set, "-blink@2x.png")).as_slice(),
            ],
        ]
    };
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayIconTheme {
    Mono = 0,
    Light = 1,
    Dark = 2,
}

impl TrayIconTheme {
    fn raw_png(self, blink: bool, hidpi: bool) -> &'static [u8] {
        let set = match self {
            TrayIconTheme::Mono => art!("mono"),
            TrayIconTheme::Light => art!("light"),
            TrayIconTheme::Dark => art!("dark"),
        };
        set[usize::from(blink)][usize::from(hidpi)]
    }
}

struct DecodedIcon {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
}

/// Decoded RGBA tray icon cache (`AUDIT-29`): indexed by
/// `[theme][blink][hidpi]`. Each variant is
/// PNG-decoded at most once per process lifetime, and [`cached_icon`]
/// returns a zero-allocation borrowed `Image<'static>` referencing the static
/// buffer.
type IconSlots = [[[OnceLock<DecodedIcon>; 2]; 2]; 3];
// Array initializers only: each const is copied into the static, never shared.
#[allow(clippy::declare_interior_mutable_const)]
const EMPTY_ICON: OnceLock<DecodedIcon> = OnceLock::new();
#[allow(clippy::declare_interior_mutable_const)]
const EMPTY_PAIR: [OnceLock<DecodedIcon>; 2] = [EMPTY_ICON; 2];
#[allow(clippy::declare_interior_mutable_const)]
const EMPTY_THEME: [[OnceLock<DecodedIcon>; 2]; 2] = [EMPTY_PAIR; 2];
#[allow(clippy::declare_interior_mutable_const)]
static DECODED_TRAY_ICONS: IconSlots = [EMPTY_THEME; 3];

fn cached_icon(theme: TrayIconTheme, blink: bool, hidpi: bool) -> Image<'static> {
    let slot = &DECODED_TRAY_ICONS[theme as usize][usize::from(blink)][usize::from(hidpi)];
    let decoded = slot.get_or_init(|| {
        let img = Image::from_bytes(theme.raw_png(blink, hidpi)).expect("tray art is a valid PNG");
        DecodedIcon {
            rgba: img.rgba().to_vec(),
            width: img.width(),
            height: img.height(),
        }
    });
    Image::new(decoded.rgba.as_slice(), decoded.width, decoded.height)
}

/// Mur at tray size. macOS: a
/// monochrome template glyph the menu bar tints. Windows: the colour art drawn
/// for the taskbar's light or dark theme (the OS look, not the app theme,
/// AD-18).
fn companion(app: &AppHandle, blink: bool) -> Image<'static> {
    let light = taskbar_is_light();
    DRAWN.store(if light { 2 } else { 1 }, Ordering::Relaxed);
    let theme = if cfg!(target_os = "macos") {
        TrayIconTheme::Mono
    } else if light {
        TrayIconTheme::Light
    } else {
        TrayIconTheme::Dark
    };
    // The menu bar draws at Retina scale; a Windows taskbar past 150% too.
    let hidpi = cfg!(target_os = "macos")
        || app
            .primary_monitor()
            .ok()
            .flatten()
            .is_some_and(|m| m.scale_factor() > 1.5);
    cached_icon(theme, blink, hidpi)
}

fn draw(app: &AppHandle, blink: bool) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    if let Err(e) = tray.set_icon(Some(companion(app, blink))) {
        tracing::warn!(event = "tray.icon_failed", error = %e);
    }
}

/// Redraw when the taskbar theme moved since the last draw. Called when the
/// OS look changes, when the tray menu opens or is hovered, and by the blink.
/// The macOS template follows the menu bar by itself.
pub fn follow_taskbar(app: &AppHandle) {
    let now = if taskbar_is_light() { 2 } else { 1 };
    if !cfg!(target_os = "macos") && DRAWN.load(Ordering::Relaxed) != now {
        draw(app, false);
    }
}

/// `tray.blink` (H4 / OQ-17): crisp 2-beat arrival pulse (ring on -> brief
/// settle -> ring on -> idle) in full motion, or a single static ring under
/// reduced motion. Reuses cached `OnceLock` RGBA icons and `BLINK_GEN`
/// superseding so back-to-back captures never leave a stuck blink icon.
pub fn blink(app: &AppHandle) {
    let reduced = app
        .try_state::<TrayStatus>()
        .is_some_and(|s| s.is_reduced_motion());
    let schedule = blink_schedule(reduced);
    let Some((first, tail)) = schedule.split_first() else {
        return;
    };
    let gen_id = next_blink_gen(&BLINK_GEN);
    draw(app, first.blink);
    if tail.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run_blink_tail_with(&BLINK_GEN, gen_id, tail, tokio::time::sleep, |on| {
            draw(&app, on);
        })
        .await;
    });
}

/// TTL cache for the Windows taskbar light/dark Registry query (`AUDIT-29`)
/// so tray hover/click/blink bursts don't hammer `RegGetValueW`.
#[cfg(any(target_os = "windows", test))]
const TASKBAR_THEME_TTL: Duration = Duration::from_secs(5);

#[cfg(any(target_os = "windows", test))]
struct TtlBoolCache {
    ttl: Duration,
    entry: Mutex<Option<(Instant, bool)>>,
}

#[cfg(any(target_os = "windows", test))]
impl TtlBoolCache {
    const fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            entry: Mutex::new(None),
        }
    }

    fn get_or_refresh(&self, now: Instant, fetch: impl FnOnce() -> bool) -> bool {
        let mut guard = self.entry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((captured_at, value)) = *guard {
            if now.saturating_duration_since(captured_at) < self.ttl {
                return value;
            }
        }
        let fresh = fetch();
        *guard = Some((now, fresh));
        fresh
    }
}

/// Windows: `SystemUsesLightTheme` (the taskbar's mode, not the apps'),
/// throttled behind a 5-second TTL cache (`AUDIT-29`). Absent means the dark
/// taskbar Windows ships with.
#[cfg(target_os = "windows")]
fn taskbar_is_light() -> bool {
    static CACHE: TtlBoolCache = TtlBoolCache::new(TASKBAR_THEME_TTL);
    CACHE.get_or_refresh(Instant::now(), query_taskbar_is_light)
}

#[cfg(target_os = "windows")]
fn query_taskbar_is_light() -> bool {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let key = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
    let name = wide("SystemUsesLightTheme");
    let mut value: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: both names are NUL-terminated UTF-16 that outlive the call, and
    // the out-pointers are a DWORD and its size.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut value as *mut u32).cast(),
            &mut size,
        )
    };
    status == 0 && value == 1
}

#[cfg(not(target_os = "windows"))]
fn taskbar_is_light() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_spark_hides_only_a_window_that_is_in_front() {
        assert!(should_hide(true, true, false, false));
        assert!(!should_hide(true, false, false, false));
        assert!(!should_hide(true, true, true, false));
        assert!(!should_hide(false, false, false, false));
        assert!(!should_hide(false, true, false, false));
    }

    #[test]
    fn open_spark_never_hides_while_pinned() {
        assert!(!should_hide(true, true, false, true));
        assert!(!should_hide(false, false, false, true));
    }

    #[test]
    fn overlapping_blinks_only_clear_on_latest_generation() {
        let counter = AtomicU64::new(0);
        let first = next_blink_gen(&counter);
        assert!(is_current_blink(&counter, first));

        let second = next_blink_gen(&counter);
        assert!(!is_current_blink(&counter, first));
        assert!(is_current_blink(&counter, second));
    }

    #[test]
    fn blink_schedule_full_motion_is_two_beat_pulse_ending_idle() {
        let steps = blink_schedule(false);
        assert_eq!(steps.len(), 4);
        assert_eq!(
            steps[0],
            BlinkStep {
                delay: Duration::ZERO,
                blink: true
            }
        );
        assert_eq!(
            steps[1],
            BlinkStep {
                delay: Duration::from_millis(130),
                blink: false
            }
        );
        assert_eq!(
            steps[2],
            BlinkStep {
                delay: Duration::from_millis(70),
                blink: true
            }
        );
        assert_eq!(
            steps[3],
            BlinkStep {
                delay: Duration::from_millis(110),
                blink: false
            }
        );
        // Must end on idle (`false`) so the tray icon can never stay stuck lit.
        assert!(!steps.last().unwrap().blink);
        let total: Duration = steps.iter().map(|s| s.delay).sum();
        assert_eq!(total, Duration::from_millis(310));
    }

    #[test]
    fn blink_schedule_reduced_motion_is_single_static_ring() {
        let steps = blink_schedule(true);
        assert_eq!(steps.len(), 2);
        assert_eq!(
            steps[0],
            BlinkStep {
                delay: Duration::ZERO,
                blink: true
            }
        );
        assert_eq!(
            steps[1],
            BlinkStep {
                delay: Duration::from_millis(240),
                blink: false
            }
        );
        assert!(!steps.last().unwrap().blink);
    }

    #[tokio::test]
    async fn run_blink_tail_emits_two_beat_pulse_in_order() {
        let counter = AtomicU64::new(0);
        let gen_id = next_blink_gen(&counter);
        let schedule = blink_schedule(false);
        let (first, tail) = schedule.split_first().unwrap();

        let mut sleeps = Vec::new();
        let mut draws = vec![first.blink];

        run_blink_tail_with(
            &counter,
            gen_id,
            tail,
            |d| {
                sleeps.push(d);
                std::future::ready(())
            },
            |on| draws.push(on),
        )
        .await;

        assert_eq!(
            sleeps,
            vec![
                Duration::from_millis(130),
                Duration::from_millis(70),
                Duration::from_millis(110),
            ]
        );
        assert_eq!(draws, vec![true, false, true, false]);
    }

    #[tokio::test]
    async fn run_blink_tail_aborts_cleanly_when_superseded_mid_pulse() {
        // Superseding at every point in the tail (before settle, before beat 2,
        // and before final idle) must stop the old pulse immediately with zero
        // stale draws, while the new generation completes and lands on idle.
        for supersede_on_sleep_idx in 0..3usize {
            let counter = AtomicU64::new(0);
            let gen1 = next_blink_gen(&counter);
            let schedule = blink_schedule(false);
            let (first, tail) = schedule.split_first().unwrap();

            let mut gen1_draws = vec![first.blink];
            let mut sleep_idx = 0usize;
            let mut gen2 = 0u64;

            run_blink_tail_with(
                &counter,
                gen1,
                tail,
                |_| {
                    if sleep_idx == supersede_on_sleep_idx {
                        gen2 = next_blink_gen(&counter);
                    }
                    sleep_idx += 1;
                    std::future::ready(())
                },
                |on| gen1_draws.push(on),
            )
            .await;

            assert_ne!(gen2, 0);
            assert_eq!(
                gen1_draws.len(),
                1 + supersede_on_sleep_idx,
                "gen1 must emit no draws at or after superseding index {supersede_on_sleep_idx}"
            );

            // Winning generation runs its full 2-beat pulse and ends on idle.
            let mut gen2_draws = vec![first.blink];
            run_blink_tail_with(
                &counter,
                gen2,
                tail,
                |_| std::future::ready(()),
                |on| gen2_draws.push(on),
            )
            .await;
            assert_eq!(gen2_draws, vec![true, false, true, false]);
        }
    }

    #[tokio::test]
    async fn overlapping_async_blinks_supersede_without_stuck_blink_icon() {
        use std::sync::Arc;

        let counter = Arc::new(AtomicU64::new(0));
        let log: Arc<Mutex<Vec<(u64, bool)>>> = Arc::new(Mutex::new(Vec::new()));
        let fast_tail = [
            BlinkStep {
                delay: Duration::from_millis(25),
                blink: false,
            },
            BlinkStep {
                delay: Duration::from_millis(15),
                blink: true,
            },
            BlinkStep {
                delay: Duration::from_millis(20),
                blink: false,
            },
        ];

        // Start capture #1 pulse.
        let gen1 = next_blink_gen(&counter);
        log.lock().unwrap().push((gen1, true));
        let c1 = Arc::clone(&counter);
        let l1 = Arc::clone(&log);
        let t1 = tokio::spawn(async move {
            run_blink_tail_with(&c1, gen1, &fast_tail, tokio::time::sleep, |on| {
                l1.lock().unwrap().push((gen1, on));
            })
            .await;
        });

        // Supersede mid-beat-1 with capture #2.
        tokio::time::sleep(Duration::from_millis(10)).await;
        let gen2 = next_blink_gen(&counter);
        log.lock().unwrap().push((gen2, true));
        let c2 = Arc::clone(&counter);
        let l2 = Arc::clone(&log);
        let t2 = tokio::spawn(async move {
            run_blink_tail_with(&c2, gen2, &fast_tail, tokio::time::sleep, |on| {
                l2.lock().unwrap().push((gen2, on));
            })
            .await;
        });

        t1.await.unwrap();
        t2.await.unwrap();

        let entries = log.lock().unwrap().clone();
        // gen1 drew only its initial synchronous beat; all tail steps were cancelled.
        let gen1_events: Vec<bool> = entries
            .iter()
            .filter(|(g, _)| *g == gen1)
            .map(|(_, on)| *on)
            .collect();
        assert_eq!(gen1_events, vec![true]);

        // gen2 completed its full 2-beat pulse and ended on idle (`false`).
        let gen2_events: Vec<bool> = entries
            .iter()
            .filter(|(g, _)| *g == gen2)
            .map(|(_, on)| *on)
            .collect();
        assert_eq!(gen2_events, vec![true, false, true, false]);
        assert_eq!(entries.last(), Some(&(gen2, false)));
    }

    #[test]
    fn decoded_tray_icon_is_cached_in_once_lock() {
        let first = cached_icon(TrayIconTheme::Dark, false, false);
        let second = cached_icon(TrayIconTheme::Dark, false, false);
        assert!(first.width() > 0 && first.height() > 0);
        assert_eq!(first.width(), second.width());
        assert_eq!(first.height(), second.height());
        assert_eq!(
            first.rgba().as_ptr(),
            second.rgba().as_ptr(),
            "repeat calls must reuse the cached decoded RGBA buffer"
        );

        let blink_img = cached_icon(TrayIconTheme::Dark, true, false);
        assert_ne!(first.rgba().as_ptr(), blink_img.rgba().as_ptr());
    }

    #[test]
    fn every_tray_icon_decodes_at_24_and_48_px() {
        for theme in [
            TrayIconTheme::Mono,
            TrayIconTheme::Light,
            TrayIconTheme::Dark,
        ] {
            for blink in [false, true] {
                let small = cached_icon(theme, blink, false);
                let large = cached_icon(theme, blink, true);
                assert_eq!((small.width(), small.height()), (24, 24));
                assert_eq!((large.width(), large.height()), (48, 48));
            }
        }
    }

    #[test]
    fn ttl_bool_cache_throttles_queries_within_ttl_and_refreshes_after() {
        let cache = TtlBoolCache::new(TASKBAR_THEME_TTL);
        let t0 = Instant::now();
        let mut fetches = 0usize;

        let v1 = cache.get_or_refresh(t0, || {
            fetches += 1;
            true
        });
        assert!(v1);
        assert_eq!(fetches, 1);

        // Within TTL: returns cached value without invoking `fetch`.
        let v2 = cache.get_or_refresh(t0 + Duration::from_secs(2), || {
            fetches += 1;
            false
        });
        assert!(v2);
        assert_eq!(fetches, 1);

        // At/past TTL: re-queries and updates cached value.
        let v3 = cache.get_or_refresh(t0 + TASKBAR_THEME_TTL, || {
            fetches += 1;
            false
        });
        assert!(!v3);
        assert_eq!(fetches, 2);
    }

    #[test]
    fn tray_status_caches_seeded_hotkey_and_appearance() {
        let mut settings = neutron::settings::default_settings();
        let status = TrayStatus::new(Some("Ctrl+Space".to_string()), &settings);
        assert_eq!(
            status.capture_hotkey.lock().unwrap().as_deref(),
            Some("Ctrl+Space")
        );
        assert!(status
            .cached_init_script()
            .contains("setAttribute(\"data-theme\",\"light\")"));
        assert!(!status.is_reduced_motion());

        settings.appearance = Some(neutron::contracts_gen::Appearance {
            theme: Some(neutron::contracts_gen::AppearanceTheme::Dark),
            ..neutron::settings::default_appearance()
        });
        settings.motion = Some(neutron::contracts_gen::MotionPreference::Reduced);
        status.update_appearance(&settings);
        assert!(status
            .cached_init_script()
            .contains("setAttribute(\"data-theme\",\"dark\")"));
        assert!(status.is_reduced_motion());

        settings.motion = Some(neutron::contracts_gen::MotionPreference::System);
        status.update_appearance(&settings);
        assert!(!status.is_reduced_motion());
    }
}
