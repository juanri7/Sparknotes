# Task 10 — Capture slice hardware runbook (NEEDS-HARDWARE)

Self-contained. Run on Juan's Mac **and** his Windows laptop. Linux cannot
exercise this slice (global hotkeys, focus restoration, NSPanel/tool-window
behavior are all platform-native). Everything below assumes the `task-10-capture`
branch is checked out and built on the target machine.

## 0. Build

```bash
cd neutron
cargo build --release -p neutron          # builds the Tauri binary
pnpm build                                # builds the UI bundle
```

Then run the app binary from `../target/release/neutron` (or the bundle).
The tray icon should appear in the system tray / menu bar.

## 1. Warm F2 latency — target: p95 ≤ 100 ms

On this VM the F2 path is unverifiable; the requirement is F2 keypress to
first glyph, warm, p95 ≤ 100 ms (steering target from 2026-09-29).

Procedure:

1. Launch the app, let it idle until the tray icon is up.
2. Press F2. The capture window must appear on the display whose window is
   currently focused, with the caret blinking immediately.
3. Type one character; it must appear on the first keystroke (no
   swallow — the UI carries a 5-chars-in-20 ms zero-loss keystroke test).
4. Repeat F2 → type → Esc ten times (Esc discards nothing: it preserves the
   draft; each new summon restores the caret at end). Measure keypress →
   glyph time with a screen recorder at 60+ fps if a stopwatch isn't enough.
5. **Pass:** warm summon p95 ≤ 100 ms on both machines. Record the numbers.

If latency misses: the suspect list is `summon_capture_from` in
`host/tauri/src-tauri/src/capture.rs` (monitor resolution, main-thread
dispatch) and the pre-created window first-show path. Note the 2026-09-30
Task-1 probe measured ~707 ms F2-to-glyph on Windows — that included probe
injection overhead, not the real path.

## 2. Hotkey conflict UX

1. Bind F2 to something else first (e.g. rename in Finder on Mac, or an
   F2-binding in another app on Windows), then launch Neutron.
2. Launch must succeed; the tray status row should read
   "⚠ F2 hotkey unavailable — using tray only", and a typed `hotkey.status`
   event with `conflict: "F2"` is emitted (check the devtools console of the
   main window, or watch the log line `F2 global hotkey registration failed`).
3. "New capture" from the tray menu must still summon the window.
4. Free the conflicting binding, restart Neutron: status row disappears.

## 3. Focus restoration (the core of `capture.tuck`)

The UI calls `capture.save`, and **immediately after the durable ack** calls
`capture.tuck` — focus restoration starts at the beginning of the SA-2 exit
animation. Failure must degrade to "no restore", never to a stuck window.

1. Focus any app (e.g. a text editor), press F2, type "hello",
   Mod+Enter. The capture window runs SA-2 (fades + lifts) and hides; the
   text editor regains focus with no click. **Pass:** focus returns without
   manual intervention.
2. Repeat but Alt-Tab to a _different_ app between summon and save — the
   recorded app (the one focused at summon time) must be the one restored.
3. Repeat with the summon from the tray menu ("New capture") instead of F2 —
   same restore behavior; the save record carries `source: "tray"`.
4. **Mac:** the window is an NSPanel (floating, non-activating, visible on
   all Spaces). Activating another Space while capture is open must not
   strand it.
5. **Windows:** the window is a tool window (WS_EX_TOOLWINDOW — no taskbar
   button) kept topmost while open. Alt-Tab must never show it.
6. Kill the recorded app mid-capture (force-quit the editor after summon,
   before save): save + tuck must still complete, window hides, no crash,
   log shows the restore failure degraded gracefully.

## 4. Draft preservation (Esc / F2-while-open)

1. F2, type "keep me", Esc. Window runs SA-3 and hides.
2. F2 again: "keep me" is back, caret at end.
3. F2 while capture is already open with a draft: same as Esc (dismiss,
   draft preserved) — this path is what stops a second F2 from re-recording
   the capture window itself as the "previous app" on Windows.
4. Mod+Enter on an EMPTY capture: dismisses (same as Esc), no note created,
   no draft saved.

## 5. Save failure UX

Stop the database (rename `neutron.db` while running, or point the app at a
read-only data dir). F2, type, Mod+Enter: the window stays OPEN, the draft
is intact, and a red danger banner appears ("Couldn't save. Your draft is
intact."). Nothing hides, nothing is lost.

## 6. Multi-monitor placement

With two displays: focus a window on the secondary display, press F2. The
capture window must center on the _secondary_ display (the one holding the
focused window), not the primary. If the focused window's position is
unknown, it falls back to primary — log line says so.

## 7. Target builds for cfg-gated code

The macOS (`focus.rs`/`capture.rs` Mac arms, `tauri-nspanel`) and Windows
(`windows-sys` arms) implementations are `#[cfg(target_os)]`-gated and
cannot typecheck on Linux. On each machine, from the repo root:

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cd neutron
cargo clippy --all-targets -- -D warnings
cargo test -p neutron --lib
```

All must pass. This is the first compile of the target-gated arms; treat
any error as a real task-10 defect, not a probe artifact.

## 8. Save provenance

After a save, the note's `meta.capture.source` should be `"hotkey"` or
`"tray"` (the UI tags the summon source via the typed `capture.summoned`
event). Verify via the note.get path or the devtools console: the
`note.changed` event fires with `change: "created"` on every save.

## What to report back

For each machine: pass/fail per section, the warm-F2 p95 number, and any
log lines around failures. Paste-ready for the org layer.
