// @vitest-environment jsdom
/**
 * The command registry and the key rules built on it (EXPERIENCE.md
 * Interaction Primitives): every main-window binding is in the table, a
 * binding fires where the spec says it does, and the keycaps the palette and
 * the footer draw come from the same rows.
 */
import { describe, expect, it } from "vitest";
import type { PlatformInfo } from "@neutron/contracts";
import {
  CHORD_LEADERS,
  COMMANDS,
  PALETTE_HINTS,
  ariaShortcut,
  command,
  hintFor,
  inboxHints,
  keycaps,
  matchChord,
  toBinding,
} from "./commands.js";
import { resolveShellKey, type KeyContext } from "./keys.js";
import { PLATFORM } from "./testHost.js";

const MAC: PlatformInfo = {
  ...PLATFORM,
  os: "macos",
  modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
};

function key(init: Partial<KeyboardEvent> & { key: string }): KeyboardEvent {
  return {
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    target: document.body,
    ...init,
  } as KeyboardEvent;
}
const ctrl = (k: string, init: Partial<KeyboardEvent> = {}) =>
  key({ key: k, ctrlKey: true, ...init });

const LIST: KeyContext = { dest: "inbox", region: "list", chord: null };
const act = (e: KeyboardEvent, ctx: Partial<KeyContext> = {}) =>
  resolveShellKey(e, { ...LIST, ...ctx });
const cmdOf = (e: KeyboardEvent, ctx: Partial<KeyContext> = {}) => {
  const a = act(e, ctx);
  return a?.type === "cmd" ? a.id : (a?.type ?? null);
};

describe("the registry", () => {
  it("has every main-window binding from EXPERIENCE.md", () => {
    const keys = (id: Parameters<typeof command>[0]) => command(id).keys;
    expect(keys("palette")).toEqual(["Mod+K"]);
    expect(keys("note.new")).toEqual(["Mod+N"]);
    expect(keys("search")).toEqual(["/", "Mod+F"]);
    expect(keys("list")).toEqual(["Mod+1"]);
    expect(keys("editor")).toEqual(["Mod+2"]);
    expect(keys("go.actions")).toEqual(["G A"]);
    expect(keys("go.companion")).toEqual(["G M"]);
    expect(keys("settings")).toEqual(["Mod+,"]);
    expect(keys("window.close")).toEqual(["Mod+W"]);
    expect(keys("delete")).toEqual(["Mod+Backspace", "Delete"]);
    expect(keys("note.actions")).toEqual(["Mod+."]);
    expect(keys("undo")).toEqual(["Mod+Z"]);
    expect(keys("text.reset")).toEqual(["Mod+0"]);
    expect(keys("color")).toEqual(["C"]);
  });

  it("has unique ids, a title on every row, and no key bound twice", () => {
    expect(new Set(COMMANDS.map((c) => c.id)).size).toBe(COMMANDS.length);
    const specs = COMMANDS.filter((c) => !c.os).flatMap((c) => c.keys);
    expect(new Set(specs).size).toBe(specs.length);
    for (const c of COMMANDS) expect(c.title).not.toBe("");
  });

  it("draws keycaps per platform: Ctrl on Windows, ⌘ on a Mac, two caps for a chord", () => {
    expect(keycaps(command("palette"), PLATFORM)).toEqual(["Ctrl K"]);
    expect(keycaps(command("palette"), MAC)).toEqual(["⌘K"]);
    expect(keycaps(command("settings"), MAC)).toEqual(["⌘,"]);
    expect(keycaps(command("go.actions"), PLATFORM)).toEqual(["G", "A"]);
    expect(keycaps(command("delete"), PLATFORM)).toEqual(["Ctrl ⌫"]);
  });

  it("shows the bound capture hotkey, not a fixed F2", () => {
    expect(keycaps(command("capture"), PLATFORM, "Ctrl Shift K")).toEqual([
      "Ctrl Shift K",
    ]);
    expect(keycaps(command("capture"), PLATFORM)).toEqual(["F2"]);
  });

  it("names the keys for assistive tech, except chords and the OS's own key", () => {
    expect(ariaShortcut(command("palette"), PLATFORM)).toBe("Control+K");
    expect(ariaShortcut(command("palette"), MAC)).toBe("Meta+K");
    expect(ariaShortcut(command("go.actions"), PLATFORM)).toBeUndefined();
    expect(ariaShortcut(command("capture"), PLATFORM)).toBeUndefined();
  });

  it("feeds the footer from the same rows", () => {
    expect(inboxHints(PLATFORM)).toEqual([
      { keys: ["↑↓"], label: "Move" },
      { keys: ["↵"], label: "Open" },
      { keys: ["/"], label: "Search" },
      { keys: ["Ctrl K"], label: "Commands" },
    ]);
    expect(hintFor("text.reset", PLATFORM)).toEqual({
      keys: ["Ctrl 0"],
      label: "Reset to Default",
    });
    expect(PALETTE_HINTS.map((h) => h.label)).toEqual([
      "Navigate",
      "Run",
      "Close",
    ]);
  });

  it("parses a spec into a binding that never answers AltGr", () => {
    expect(toBinding("Mod+Shift+E")).toMatchObject({
      key: "E",
      mod: true,
      shift: true,
      alt: false,
    });
    expect(toBinding("Mod+K")).toMatchObject({ shift: false, alt: false });
    // Bare keys leave modifiers to the shell's own text-field rule.
    expect(toBinding("/")).toEqual({ label: "/", key: "/" });
  });
});

describe("keys fire where the spec says", () => {
  it("every Mod binding fires from the list, from a text field and from Settings", () => {
    const input = document.createElement("input");
    for (const [k, id] of [
      ["k", "palette"],
      ["n", "note.new"],
      ["f", "search"],
      ["1", "list"],
      ["2", "editor"],
      [",", "settings"],
      ["w", "window.close"],
      [".", "note.actions"],
      ["z", "undo"],
    ] as const) {
      expect(cmdOf(ctrl(k))).toBe(id);
      expect(cmdOf(ctrl(k, { target: input }), { region: "editor" })).toBe(id);
      expect(cmdOf(ctrl(k), { dest: "settings", region: "other" })).toBe(id);
    }
    // ⌘ is Mod too. Mod+E and Mod+Shift+E were Enrich's: stable has none.
    expect(cmdOf(key({ key: "k", metaKey: true }))).toBe("palette");
    expect(cmdOf(ctrl("e"))).toBeNull();
    expect(cmdOf(ctrl("E", { shiftKey: true }))).toBeNull();
  });

  it("Mod+0 is Settings' own key: the shell leaves it alone", () => {
    expect(act(ctrl("0"))).toBeNull();
  });

  it("a Mod key does not answer AltGr (Ctrl+Alt on Windows)", () => {
    expect(act(ctrl("e", { altKey: true }))).toBeNull();
    expect(act(ctrl("k", { altKey: true }))).toBeNull();
  });

  it("bare keys and chords never fire while typing", () => {
    const input = document.createElement("input");
    const ta = document.createElement("textarea");
    for (const target of [input, ta]) {
      const ctx = { region: "editor" as const };
      expect(act(key({ key: "/", target }), ctx)).toBeNull();
      expect(act(key({ key: "g", target }), ctx)).toBeNull();
      expect(act(key({ key: "a", target }), { ...ctx, chord: "g" })).toBeNull();
      expect(act(key({ key: "ArrowDown", target }), ctx)).toBeNull();
    }
  });

  it("/ opens the search from anywhere that is not a text field", () => {
    expect(cmdOf(key({ key: "/" }))).toBe("search");
    expect(cmdOf(key({ key: "/" }), { dest: "actions", region: "other" })).toBe(
      "search",
    );
    // German layouts type / with Shift: still the search.
    expect(cmdOf(key({ key: "/", shiftKey: true }))).toBe("search");
    // Ctrl+/ is not /.
    expect(act(ctrl("/"))).toBeNull();
  });

  it("G then A goes to Actions; a lone letter does nothing", () => {
    expect(CHORD_LEADERS.has("g")).toBe(true);
    expect(act(key({ key: "g" }))).toEqual({ type: "chord", leader: "g" });
    expect(cmdOf(key({ key: "a" }), { chord: "g" })).toBe("go.actions");
    expect(matchChord("g", "c")).toBeUndefined();
    expect(act(key({ key: "a" }))).toBeNull();
    expect(matchChord("g", "x")).toBeUndefined();
    expect(matchChord("x", "a")).toBeUndefined();
  });

  it("C is the note's color, off the list or the reader, never while typing (F5)", () => {
    expect(cmdOf(key({ key: "c" }))).toBe("color");
    expect(cmdOf(key({ key: "C", shiftKey: true }))).toBe("color");
    const button = document.createElement("button");
    expect(cmdOf(key({ key: "c", target: button }), { region: "editor" })).toBe(
      "color",
    );
    for (const target of [
      document.createElement("input"),
      document.createElement("textarea"),
    ]) {
      expect(act(key({ key: "c", target }), { region: "editor" })).toBeNull();
    }
    expect(act(ctrl("c"))).toBeNull();
  });

  it("Mod+Backspace and Delete delete in the list only, never in a field or off the list", () => {
    expect(cmdOf(ctrl("Backspace"))).toBe("delete");
    expect(cmdOf(ctrl("Backspace", { target: document.body }))).toBe("delete");
    expect(cmdOf(key({ key: "Delete" }))).toBe("delete");
    expect(cmdOf(key({ key: "Delete", target: document.body }))).toBe("delete");
    const input = document.createElement("input");
    const btn = document.createElement("button");
    expect(
      act(ctrl("Backspace", { target: input }), { region: "search" }),
    ).toBeNull();
    expect(
      act(ctrl("Backspace", { target: input }), { region: "editor" }),
    ).toBeNull();
    expect(
      act(key({ key: "Delete", target: input }), { region: "search" }),
    ).toBeNull();
    expect(
      act(key({ key: "Delete", target: input }), { region: "editor" }),
    ).toBeNull();
    expect(
      act(key({ key: "Delete", target: btn }), { region: "editor" }),
    ).toBeNull();
    // Off the list (a rail button, Settings) or modified Delete: not a delete either.
    expect(act(ctrl("Backspace"), { region: "other" })).toBeNull();
    expect(act(key({ key: "Delete" }), { region: "other" })).toBeNull();
    expect(act(ctrl("Delete"))).toBeNull();
    expect(act(key({ key: "Delete", shiftKey: true }))).toBeNull();
  });

  it("Esc is the shell's from anywhere; ↓ and Enter leave the search for the results", () => {
    const input = document.createElement("input");
    expect(
      act(key({ key: "Escape", target: input }), { region: "editor" }),
    ).toEqual({
      type: "back",
    });
    expect(
      cmdOf(key({ key: "ArrowDown", target: input }), { region: "search" }),
    ).toBe("list");
    expect(
      cmdOf(key({ key: "Enter", target: input }), { region: "search" }),
    ).toBe("list");
  });

  it("the list's own keys: arrows, Home, End and Enter, in the inbox list only", () => {
    expect(act(key({ key: "ArrowDown" }))).toEqual({
      type: "move",
      to: "down",
    });
    expect(act(key({ key: "ArrowUp" }))).toEqual({ type: "move", to: "up" });
    expect(act(key({ key: "Home" }))).toEqual({ type: "move", to: "first" });
    expect(act(key({ key: "End" }))).toEqual({ type: "move", to: "last" });
    expect(act(key({ key: "Enter" }))).toEqual({ type: "open" });
    expect(act(key({ key: "ArrowDown" }), { dest: "actions" })).toBeNull();
    expect(act(key({ key: "ArrowDown" }), { region: "other" })).toBeNull();
  });
});
