/**
 * The shell's command registry: one table that the key handler (`keys.ts`),
 * the command palette and the key-hint footer all read, so a shortcut is
 * written down once (EXPERIENCE.md Interaction Primitives, main scope).
 *
 * A binding is a spec: `Mod+K`, `Mod+Backspace`, `/`, or a two-key chord written
 * with a space (`G A`). `Mod` is Ctrl on Windows and ⌘ on macOS; the glyphs
 * come from `app.platform` when a keycap is drawn, never from sniffing the OS.
 * The first spec of a command is the one the palette and the footer show; the
 * others fire too (`/` and `Mod+F` both search).
 *
 * Scope rules, the same ones the old keymap kept: a spec with `Mod` fires
 * anywhere, inside text fields too; a bare key or a chord never fires while
 * the user is typing. `scope: "list"` narrows a `Mod` spec to the list, so
 * `Mod+Backspace` still deletes a word in the editor. A chord waits
 * `CHORD_MS` for its second key.
 *
 * Keys that depend on the focused region (arrows and `Enter` in the list,
 * `Esc`) are not commands: they live where they act. `external` commands live in a pane that handles them itself
 * (`Mod+0` in Settings > Appearance); they are here so the footer can name
 * them.
 */
import type { PlatformInfo } from "@neutron/contracts";
import { bindingMatches, type KeyBinding } from "../keymap.js";
import { keyLabel, type Hint } from "./chrome.js";

export type CommandId =
  | "palette"
  | "capture"
  | "note.new"
  | "delete"
  | "undo"
  | "search"
  | "list"
  | "editor"
  | "line.action"
  | "line.remove_action"
  | "note.clear_actions"
  | "note.find_actions"
  | "go.actions"
  | "go.companion"
  | "settings"
  | "note.actions"
  | "window.close"
  | "text.reset"
  | "color";

/** What a palette row draws; the palette owns the pictures. */
export type CommandIcon =
  | "plus"
  | "spark"
  | "trash"
  | "inbox"
  | "note"
  | "search"
  | "actions"
  | "settings"
  | "close";

export interface Command {
  id: CommandId;
  /** The palette label, and the footer label when `hint` is absent. */
  title: string;
  /** The footer label, when it is shorter than the title. */
  hint?: string;
  /** Bindings: the first is shown, all fire. Empty: a palette row without a key. */
  keys: readonly string[];
  icon: CommandIcon;
  /**
   * In the palette: `true` always, `"note"` only with a note open in the
   * inbox, absent never.
   */
  palette?: true | "note";
  /** `list`: only with focus in the list, never in a text field. */
  scope?: "list";
  /** The OS owns the key (the capture hotkey): shown, never matched here. */
  os?: true;
  /** A pane handles the key itself: shown in the footer, never run here. */
  external?: true;
}

export const COMMANDS: readonly Command[] = [
  {
    id: "palette",
    title: "Command palette",
    hint: "Commands",
    keys: ["Mod+K"],
    icon: "search",
  },
  {
    id: "capture",
    title: "New capture",
    hint: "Capture",
    keys: ["F2"],
    icon: "plus",
    palette: true,
    os: true,
  },
  {
    id: "note.new",
    title: "New note",
    keys: ["Mod+N"],
    icon: "plus",
    palette: true,
  },
  {
    id: "delete",
    title: "Delete note",
    keys: ["Mod+Backspace", "Delete"],
    icon: "trash",
    palette: "note",
    scope: "list",
  },
  { id: "undo", title: "Undo", keys: ["Mod+Z"], icon: "note" },
  {
    id: "search",
    title: "Search notes",
    hint: "Search",
    keys: ["/", "Mod+F"],
    icon: "search",
    palette: true,
  },
  {
    id: "list",
    title: "Focus list",
    hint: "Inbox",
    keys: ["Mod+1"],
    icon: "inbox",
    palette: true,
  },
  {
    id: "editor",
    title: "Focus editor",
    keys: ["Mod+2"],
    icon: "note",
    palette: "note",
  },
  {
    id: "line.action",
    title: "Turn line into action",
    // Flags or unflags the caret's line, like the flag in its margin.
    keys: ["Mod+Enter"],
    icon: "actions",
    palette: "note",
  },
  {
    id: "line.remove_action",
    title: "Remove action",
    keys: [],
    icon: "actions",
    palette: "note",
  },
  {
    id: "note.clear_actions",
    title: "Clear actions",
    keys: [],
    icon: "actions",
    palette: "note",
  },
  {
    id: "note.find_actions",
    title: "Find actions",
    keys: [],
    icon: "actions",
    palette: "note",
  },
  {
    id: "go.actions",
    title: "Go to Actions",
    keys: ["G A"],
    icon: "actions",
    palette: true,
  },
  {
    id: "go.companion",
    title: "Open Companion",
    hint: "Companion",
    keys: ["G M"],
    icon: "spark",
    palette: true,
  },
  {
    id: "settings",
    title: "Open Settings",
    hint: "Settings",
    keys: ["Mod+,"],
    icon: "settings",
    palette: true,
  },
  {
    id: "note.actions",
    title: "Actions for this note",
    keys: ["Mod+."],
    icon: "actions",
  },
  {
    id: "window.close",
    title: "Close window",
    keys: ["Mod+W"],
    icon: "close",
    palette: true,
  },
  {
    // Wave 2: the open note's color menu, from the list or the reader.
    id: "color",
    title: "Color",
    keys: ["C"],
    icon: "note",
  },
  {
    id: "text.reset",
    title: "Reset text size",
    hint: "Reset to Default",
    keys: ["Mod+0"],
    icon: "note",
    external: true,
  },
];

export const command = (id: CommandId): Command => {
  const found = COMMANDS.find((c) => c.id === id);
  if (!found) throw new Error(`unknown command ${id}`);
  return found;
};

/** A `G` waits this long for its `A`. */
export const CHORD_MS = 1500;

const isChord = (spec: string): boolean => spec.includes(" ");

/** `Mod+Shift+E` as a keymap binding. A `Mod` binding never answers AltGr (Ctrl+Alt on Windows). */
export function toBinding(spec: string): KeyBinding {
  const parts = spec.split("+");
  const key = parts.pop() ?? "";
  const mod = parts.includes("Mod");
  return {
    label: spec,
    key,
    ...(mod && { mod: true, shift: parts.includes("Shift"), alt: false }),
  };
}

export interface KeyBindingOf {
  command: Command;
  binding: KeyBinding;
}

/** Every single-key spec the shell matches, in registry order. */
const SINGLE: readonly KeyBindingOf[] = COMMANDS.filter(
  (c) => !c.os && !c.external,
).flatMap((command) =>
  command.keys
    .filter((s) => !isChord(s))
    .map((spec) => ({ command, binding: toBinding(spec) })),
);

/** The command a keydown fires on its own (no chord), before text-field and scope rules. */
export function matchSingle(e: KeyboardEvent): readonly KeyBindingOf[] {
  return SINGLE.filter((b) => bindingMatches(b.binding, e));
}

/** The first keys of every chord (`g`). */
export const CHORD_LEADERS: ReadonlySet<string> = new Set(
  COMMANDS.flatMap((c) =>
    c.keys.filter(isChord).map((s) => (s.split(" ")[0] ?? "").toLowerCase()),
  ),
);

/** The command a chord's second key completes, or undefined. */
export function matchChord(leader: string, key: string): Command | undefined {
  return COMMANDS.find((c) =>
    c.keys.some((s) => {
      if (!isChord(s)) return false;
      const [a, b] = s.toLowerCase().split(" ");
      return a === leader && b === key.toLowerCase();
    }),
  );
}

const GLYPHS: Record<string, string> = { Enter: "↵", Backspace: "⌫" };

/**
 * The keycaps of a command, one string per cap: `["Ctrl K"]`, `["⌘E"]`, or
 * `["G", "C"]` for a chord. `hotkey` is the bound capture hotkey, which the
 * OS owns and settings can change.
 */
export function keycaps(
  c: Command,
  platform: PlatformInfo,
  hotkey?: string,
): string[] {
  const spec = c.keys[0];
  if (spec === undefined) return [];
  if (c.os) return [hotkey ?? spec];
  if (isChord(spec)) return spec.split(" ");
  const parts = spec.split("+");
  const last = parts.pop() ?? "";
  return [keyLabel([...parts, GLYPHS[last] ?? last].join("+"), platform)];
}

/** `aria-keyshortcuts` for a command's first binding (`Control+K`, `Meta+K`); none for a chord or an OS key. */
export function ariaShortcut(
  c: Command,
  platform: PlatformInfo,
): string | undefined {
  const spec = c.keys[0];
  if (spec === undefined || c.os || isChord(spec)) return undefined;
  const mod = platform.os === "macos" ? "Meta" : "Control";
  return spec
    .split("+")
    .map((p) => (p === "Mod" ? mod : p))
    .join("+");
}

/** A footer hint for a command: its keycaps and its short label. */
export function hintFor(
  id: CommandId,
  platform: PlatformInfo,
  hotkey?: string,
): Hint {
  const c = command(id);
  return { keys: keycaps(c, platform, hotkey), label: c.hint ?? c.title };
}

/** The footer's hints for the inbox: Move, Open, Search, Commands. */
export function inboxHints(platform: PlatformInfo): Hint[] {
  return [
    { keys: ["↑↓"], label: "Move" },
    { keys: ["↵"], label: "Open" },
    hintFor("search", platform),
    hintFor("palette", platform),
  ];
}

/** The palette's footer: Navigate, Run, Close. */
export const PALETTE_HINTS: readonly Hint[] = [
  { keys: ["↑↓"], label: "Navigate" },
  { keys: ["↵"], label: "Run" },
  { keys: ["Esc"], label: "Close" },
];
