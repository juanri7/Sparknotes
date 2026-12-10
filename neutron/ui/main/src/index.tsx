/**
 * @neutron/ui-main — the main window view (S2–S18).
 * Router and heavier dependencies are allowed here ONLY — never in
 * @neutron/ui-capture (see the capture bundle budget).
 *
 * The view is host-agnostic: it receives a `ShellHost` (typed commands, the
 * events and the platform object) from the entry. All Tauri primitives live
 * in the entry (`neutron/ui/src/main.tsx`). The window itself is
 * `@neutron/ui-main/shell` (`MainRootV2`); this root carries the host types.
 */

export type {
  CaptureSummoned,
  MainHost,
  NoteChanged,
  SettingsChanged,
  ShellHost,
} from "./host.js";
export { bindingMatches, isTextField } from "./keymap.js";
export type { KeyBinding } from "./keymap.js";
export { useNotes } from "./notes.js";
export type { NotesActions, NotesState } from "./notes.js";
export type { UpdateEvent } from "./host.js";
