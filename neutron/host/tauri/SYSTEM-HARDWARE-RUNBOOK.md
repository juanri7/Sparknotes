# Task 16 — System integration hardware runbook (NEEDS-HARDWARE)

Self-contained. Run on Juan's Mac **and** his Windows laptop. The Linux VM
verified every logic gate (192 TS tests, 75 Rust harness tests, clippy,
fmt, typecheck, eslint on task-16 files, boundaries, contract drift); what
remains needs a real OS: global hotkey registration, fn-key behavior,
LaunchAgent/Run-key persistence across reboot, and idle CPU measurement.
Everything below assumes the `task-16-system` branch is checked out and
built on the target machine.

## 0. Build

```bash
cd neutron
cargo build --release -p neutron          # builds the Tauri binary
pnpm build                                # builds the UI bundle
```

Run the app binary. First launch shows the carry-over screen (task 15),
then the onboarding flow (task 16, S16).

## 1. Hotkey rebind atomicity — acceptance: no dead window, no silent loss

1. Open Settings → Hotkey & Startup (S11 pane; currently rendered
   standalone — wire into the settings shell when it lands).
2. Focus the "Quick capture" binding, press Enter, then press `F9`.
   - The new chord test-registers immediately. Press `F9` from another
     app: the capture window appears.
   - `hotkey.status` carries the fresh bindings with zero conflicts.
3. Rebind to a chord the OS holds (e.g. macOS `Cmd+Space`, Windows
   `Win+L`):
   - An inline conflict banner names the chord and the reason.
   - The **old** binding still summons capture. Verify by pressing it.
   - Settings on disk still list the old chord (no half-write).
4. Two-step swap `F2 → F9 → F2` completes with no duplicates in the OS
   hotkey table (on macOS, check that only one registration is live by
   pressing `F2` once — a single capture window, not two).

## 2. macOS fn-key + Accessibility onboarding (S17) — acceptance: exact panes open

On the Mac only:

1. Fresh-run the onboarding (delete `onboardingCompletedAt` from
   `~/Library/Application Support/neutron/settings.json`, or use a fresh
   profile) and reach the hotkey check.
2. Click "It didn't appear" → "Show me how":
   - The copy explains the fn-key behavior.
   - **Open Keyboard Settings** lands on the exact Keyboard pane
     (`x-apple.systempreferences:com.apple.preference.keyboard`).
   - **Open Accessibility Settings** lands on the exact Accessibility
     pane (`…/Privacy_Accessibility`).
3. Grant Accessibility to Neutron, return, press `F2` — "It worked"
   continues the flow.
4. Toggle "Use F1, F2 as standard function keys" and confirm the
   explainer's guidance matches reality (F2 alone vs fn+F2).

## 3. Launch at login across reboot — acceptance: tray-only start, no window

1. In S11 (or the S16 onboarding step), turn **Launch Neutron at login**
   on. Confirm via the OS:
   - macOS: `osascript -e 'tell application "System Events" to get the name of every login item'`
     shows Neutron, **or** `~/Library/LaunchAgents/` contains the
     Neutron agent plist.
   - Windows: `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`
     contains Neutron.
2. Reboot. Acceptance:
   - The tray icon appears; **no main window opens** (`--hidden`
     honored).
   - Press `F2`: the capture window summons (hotkeys registered before
     any window exists).
   - `autostart.status` returns `{ enabled: true }`.
3. Turn the toggle off, reboot: no tray icon, `autostart.status` returns
   `{ enabled: false }`, and the LaunchAgent plist / Run value is gone.

## 4. Quit flushes autosave — acceptance: no loss on tray Quit

1. Open a note, type a sentence, **immediately** choose Quit from the
   tray menu (don't wait for the 800ms debounce).
2. Relaunch: the sentence is present. The tray Quit path goes through
   `RunEvent::ExitRequested` → bounded 2s `flush_settings` (task 8.4),
   same as Cmd+Q.

## 5. NFR-9 idle CPU — acceptance: < 0.5% average over 10 minutes

No periodic wakeups exist by construction: the dispatcher is
event-driven, the tray does not poll, autostart only fires at login,
and the S17 permission poll runs only while that screen is visible.

1. Launch the app, open then hide the main window (tray-only idle).
2. Record baseline CPU for 10 minutes:
   - macOS: `powermetrics --samplers cpu_power -n 600 -i 1000`
     (or Activity Monitor, 10-min average).
   - Windows: Performance Monitor / Task Manager, 10-min average.
3. Acceptance: process average < 0.5% CPU. If it misses, capture a
   30-second `spindump` (macOS) / ETW trace (Windows) and file it
   against task 16 — the prime suspects are the webview renderer and
   the global-shortcut runloop, not the Rust dispatcher.

## 6. Cross-machine sanity

Repeat sections 1–4 on the second machine. The two OSes differ where it
matters: fn-key behavior and Accessibility are macOS-only (the S17
screen and the macOS explainer in S11 never render on Windows);
Windows has no permission equivalent for global hotkeys, so a failed
registration there goes straight to the conflict banner.
