/**
 * The shell's keys (EXPERIENCE.md Interaction Primitives, main scope). Pure:
 * a keydown plus where focus is gives an action, and `MainRootV2` runs it.
 * The bindings live in the command registry (`commands.ts`); this file only
 * applies the scope rules and owns the keys that act on a region instead of
 * naming a command:
 *
 *   ↑ ↓ Home End   move in the list            Enter   open (the editor)
 *   ← →            fold / unfold the selected note's day
 *   Esc            close the topmost thing: a toast, Settings, the search,
 *                  the editor (back to the list)
 *   ↓ or Enter     from the search field, go to the results
 *
 * Bare keys never fire inside a text field; `Mod+…` and `Esc` always do
 * (except a `scope: "list"` command, which is the list's alone). `F2` is the
 * OS's global hotkey, not a webview key.
 */
import { isTextField } from "../keymap.js";
import type { Dest } from "./chrome.js";
import {
  CHORD_LEADERS,
  matchChord,
  matchSingle,
  type CommandId,
} from "./commands.js";

export type Region = "list" | "editor" | "search" | "other";

/** Where a keydown came from. The body counts as the list: nothing else has focus. */
export function regionOf(target: EventTarget | null): Region {
  if (!(target instanceof HTMLElement) || target === document.body) {
    return "list";
  }
  if (target.closest(".shell-list-scroll")) return "list";
  if (target.closest(".shell-reader")) return "editor";
  if (target.closest(".shell-search")) return "search";
  return "other";
}

export type ShellAction =
  | { type: "cmd"; id: CommandId }
  | { type: "move"; to: "up" | "down" | "first" | "last" }
  | { type: "open" }
  /** ← folds the selected note's day; → opens the folded day just above it. */
  | { type: "fold" }
  | { type: "unfold" }
  | { type: "back" }
  /** A chord leader (`G`) was pressed: its second key is the next keydown. */
  | { type: "chord"; leader: string };

export interface KeyContext {
  dest: Dest;
  region: Region;
  /** The chord leader waiting for its second key (lowercase), if any. */
  chord: string | null;
}

export function resolveShellKey(
  e: KeyboardEvent,
  { dest, region, chord }: KeyContext,
): ShellAction | null {
  const inText = isTextField(e.target);
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;

  // A waiting chord takes its second key first: `G A` is Actions, not `A`.
  const second =
    chord && plain && !inText ? matchChord(chord, e.key) : undefined;
  if (second) return { type: "cmd", id: second.id };

  for (const { command, binding } of matchSingle(e)) {
    // List-scoped commands (Mod+Backspace, Delete) only fire in the list, never while typing.
    if (command.scope === "list" && (inText || region !== "list")) continue;
    if (binding.mod) return { type: "cmd", id: command.id };
    if (plain && !inText && !(e.shiftKey && binding.key.length > 1)) {
      return { type: "cmd", id: command.id };
    }
  }
  if (!plain) return null;

  if (e.key === "Escape") return { type: "back" };

  // From the search field, ↓ or Enter go to the results.
  if (region === "search" && (e.key === "ArrowDown" || e.key === "Enter")) {
    return { type: "cmd", id: "list" };
  }
  if (inText) return null;

  const key = e.key.toLowerCase();
  if (CHORD_LEADERS.has(key)) return { type: "chord", leader: key };

  if (dest === "inbox" && region === "list") {
    if (e.key === "ArrowDown") return { type: "move", to: "down" };
    if (e.key === "ArrowUp") return { type: "move", to: "up" };
    if (e.key === "Home") return { type: "move", to: "first" };
    if (e.key === "End") return { type: "move", to: "last" };
    if (e.key === "ArrowLeft") return { type: "fold" };
    if (e.key === "ArrowRight") return { type: "unfold" };
    if (e.key === "Enter") return { type: "open" };
  }
  return null;
}
