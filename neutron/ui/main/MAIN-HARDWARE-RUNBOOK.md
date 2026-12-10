# Task 11 — Main window hardware runbook (NEEDS-HARDWARE)

Self-contained. Run on Juan's Mac **and** his Windows laptop. The Linux VM
verified every logic gate (136 TS tests, 50 Rust tests, lint, typecheck,
boundaries, contract drift); what remains needs a real window manager,
screen reader, display scaling, and human input timing. Everything below
assumes the `task-11-main` branch is checked out and built on the target
machine.

## 0. Build

```bash
cd neutron
cargo build --release -p neutron          # builds the Tauri binary
pnpm build                                # builds the UI bundle
```

Then run the app binary. The main window opens on the Inbox list.

Seed scripts: the perf checks below need a 10k-note store. Seed from the
devtools console of the main window (or a scratch script) by invoking
`note.create` 10,000 times — ids must be ULIDs; the host accepts any
unique id. Alternatively restore a backup SQLite file if one exists.

## 1. Force-quit durability — acceptance: content older than 1s survives SIGKILL

The editor autosaves 800ms after the last keystroke (debounced); blur and
`visibilitychange` flush immediately.

1. Open a note, type a sentence, **wait 2 seconds**, then force-quit the
   app (Mac: `kill -9`; Windows: End task).
2. Relaunch: the sentence must be present, verbatim.
3. Type another sentence and force-quit **within 500ms** of the last
   keystroke. Relaunch: the sentence _may_ be missing — this is the
   documented ≤1s window, not a bug. Anything older than 1s must survive.
4. **Pass:** 10/10 trials at the 2s mark preserve content on both machines.

## 2. Hide/quit flush

1. Type in the editor, then immediately Cmd+H (Mac) / minimize (Windows)
   without waiting for the debounce. Relaunch or restore: the text must be
   there (the `visibilitychange` → hidden flush fires on hide).
2. Type, then quit normally (Cmd+Q / Alt+F4) within the debounce window.
   Relaunch: the text must be there (blur flush on window teardown).
3. **Pass:** no keystroke loss on hide or graceful quit, both machines.

## 3. Screen reader pass

1. Mac: turn on VoiceOver (Cmd+F5). Windows: turn on Narrator
   (Win+Ctrl+Enter).
2. Tab to the notes list. The reader must announce it as a listbox
   ("Notes, list box").
3. Arrow down/up: each row must announce its title (or "Untitled") plus the
   relative timestamp, and the selected state.
4. `/` must move focus to the search field ("Search notes"); type a query —
   the result count ("N results") is a live region and must be announced.
5. Enter on a row must move focus to the note title field.
6. Mod+K: the palette must announce as a dialog; typing filters commands;
   Esc must close it and return focus to where it was.
7. Ctrl+D on a note: the confirmation dialog must announce
   "Delete this note?" and "This cannot be undone"; the Delete button must
   be the safe-default focused control (Cancel is focused on open — verify
   the focus target is announced).
8. **Pass:** every step announces correctly on both screen readers. Log any
   deviation with the exact announcement heard.

## 4. 200% text scaling — rows must reflow, not clip

1. Mac: System Settings → Accessibility → Display → Text size → maximum
   (or 200% via `defaults`); Windows: Settings → Accessibility → Text size
   → 200%.
2. Relaunch the app. Every row must grow vertically to fit its two lines —
   no clipped or overlapping text. (Rows are measured per-element via
   `measureElement`; the 72px figure is only the initial estimate.)
3. Scroll the full 10k list: no blank gaps, no overlapping rows, scroll
   position stable.
4. The editor, palette, and delete dialog must also reflow without clipped
   buttons.
5. **Pass:** zero clipped text at 200% on both machines.

## 5. Input/scroll p95 ≤ 50ms at 10k notes (NFR-6/NFR-7)

Seed 10,000 notes first (see §0).

1. Open devtools in the main window (or attach a profiler).
2. Typing: focus the editor, type continuously for 30s. Record
   keydown→paint latency via `performance.mark` around the input handler
   (or the devtools Performance panel's event log).
3. Scrolling: fling-scroll the list top→bottom→top three times. Record
   frame times; flag any frame > 100ms.
4. Searching: type a 6-character query one char at a time (debounce is
   300ms — wait between chars), record query→results-painted latency.
5. Write the raw samples to `bench/results/main-10k-<machine>-<date>.csv`
   with columns `scenario, sample_ms`.
6. **Pass:** p95 ≤ 50ms per scenario, no frame > 100ms, on both machines.
   The repo already pins the structural guarantee (bounded virtualized
   window, `NotesList.test.tsx`); these numbers are the empirical proof.

If scrolling misses: the suspect list is row measurement thrash (check
that `measureElement` isn't re-measuring on every scroll — the item size
cache should hold), oversized row DOM, or the search debounce firing
during scroll.

## 6. Keyboard-only walkthrough (e2e scenarios)

No mouse. Windows: tauri-driver WebDriver if available; macOS: drive via
the same key events (AppleScript/UI scripting only if automation is
needed — a human run is acceptable and preferred for feel).

Scenario A — full loop:

1. `/` → type a query → arrows move selection → Enter focuses the editor.
2. Type in title and body; wait 1s; quit-and-relaunch proves the save.
3. Mod+K → type "delete" → Enter → confirm → note gone, count decremented.
4. `n` summons the capture window (source "main"); save from capture; the
   new note appears at the top of the main list.

Scenario B — external changes:

1. With the main window open, save a capture note from the tray/F2.
2. The main list must show it at the top without a manual refresh; the
   header count must match the store count.
3. Delete a note from the capture side if possible, or via a second client:
   selection must move to the next note, never to a dead id.

**Pass:** both scenarios complete keyboard-only on both machines.

## 7. What is NOT covered here (already verified on the VM)

- All 28+ UI unit tests, contract schema/drift checks, Rust store tests
  (53), search golden agreement (TS + Rust), ESLint, dependency
  boundaries, Prettier — all green on the Linux VM before push.
- The `capture.summon` → `capture.summoned` (source `"main"`) round trip is
  covered by `App.test.tsx` (fake host) and the transport unit tests; the
  real end-to-end (button → native window) is Scenario A step 4 above.
