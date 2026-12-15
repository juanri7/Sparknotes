// @vitest-environment jsdom
/**
 * Hotkey recorder (task 16, S11/S16/S17).
 *
 * Chord formatting plus the arm/record/cancel interaction contract:
 * Enter arms, the next chord records, Esc cancels, blur disarms.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  HotkeyRecorder,
  displayChord,
  formatChord,
  suggestedOpenKey,
} from "./HotkeyRecorder.js";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("formatChord", () => {
  const base = {
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    code: "",
  };
  it("formats a bare function key", () => {
    expect(formatChord({ ...base, key: "F2", code: "F2" })).toBe("F2");
  });
  it("formats modifiers in canonical order", () => {
    expect(
      formatChord({
        ...base,
        key: "k",
        code: "KeyK",
        ctrlKey: true,
        shiftKey: true,
        metaKey: true,
      }),
    ).toBe("Ctrl+Shift+Cmd+K");
  });
  it("names a plus key by its physical key, never a second '+'", () => {
    expect(
      formatChord({ ...base, key: "+", code: "NumpadAdd", ctrlKey: true }),
    ).toBe("Ctrl+NumpadAdd");
    expect(
      formatChord({
        ...base,
        key: "+",
        code: "Equal",
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe("Ctrl+Shift+Equal");
  });
  it("ignores the arming keys and bare modifiers", () => {
    expect(formatChord({ ...base, key: "Enter", code: "Enter" })).toBeNull();
    expect(formatChord({ ...base, key: "Escape", code: "Escape" })).toBeNull();
    expect(
      formatChord({ ...base, key: "Control", code: "ControlLeft" }),
    ).toBeNull();
    expect(
      formatChord({ ...base, key: "AltGraph", code: "AltRight", altKey: true }),
    ).toBeNull();
  });

  it("AUDIT-25: rejects bare and Shift-only non-function keys so typing cannot be hijacked", () => {
    expect(formatChord({ ...base, key: "Tab", code: "Tab" })).toBeNull();
    expect(formatChord({ ...base, key: "a", code: "KeyA" })).toBeNull();
    expect(formatChord({ ...base, key: " ", code: "Space" })).toBeNull();
    expect(
      formatChord({ ...base, key: "A", code: "KeyA", shiftKey: true }),
    ).toBeNull();
    expect(
      formatChord({ ...base, key: " ", code: "Space", shiftKey: true }),
    ).toBeNull();
    // Function keys still work bare or with Shift.
    expect(
      formatChord({ ...base, key: "F12", code: "F12", shiftKey: true }),
    ).toBe("Shift+F12");
  });

  it("AUDIT-25: maps Space via e.code === 'Space' and never emits a literal space", () => {
    expect(
      formatChord({ ...base, key: " ", code: "Space", ctrlKey: true }),
    ).toBe("Ctrl+Space");
    expect(
      formatChord({
        ...base,
        key: " ",
        code: "Space",
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe("Ctrl+Shift+Space");
  });

  it("AUDIT-25: derives ASCII letters and digits from e.code when Alt or Shift is held", () => {
    // macOS Option+K produces "˚" as e.key, Option+E produces "Dead".
    expect(formatChord({ ...base, key: "˚", code: "KeyK", altKey: true })).toBe(
      "Alt+K",
    );
    expect(
      formatChord({ ...base, key: "Dead", code: "KeyE", altKey: true }),
    ).toBe("Alt+E");
    // Shift+Digit1 produces "!" as e.key, Option+2 produces "™".
    expect(
      formatChord({
        ...base,
        key: "!",
        code: "Digit1",
        ctrlKey: true,
        shiftKey: true,
      }),
    ).toBe("Ctrl+Shift+1");
    expect(
      formatChord({ ...base, key: "™", code: "Digit2", altKey: true }),
    ).toBe("Alt+2");
  });

  it("AUDIT-25: formats Meta as Cmd on macOS and Super on Windows/Linux", () => {
    const ev = { ...base, key: "k", code: "KeyK", metaKey: true };
    expect(formatChord(ev, "macos")).toBe("Cmd+K");
    expect(formatChord(ev, "windows")).toBe("Super+K");
    expect(formatChord(ev, "linux")).toBe("Super+K");
    expect(formatChord(ev, { os: "windows" })).toBe("Super+K");
  });
});

describe("suggestedOpenKey", () => {
  it("is Cmd+Shift+F2 on a Mac and Ctrl+F2 elsewhere", () => {
    expect(suggestedOpenKey({ os: "macos" })).toBe("Cmd+Shift+F2");
    expect(suggestedOpenKey({ os: "windows" })).toBe("Ctrl+F2");
    expect(suggestedOpenKey("linux")).toBe("Ctrl+F2");
  });
});

describe("displayChord", () => {
  it("AUDIT-25: harmonizes Super/Cmd/Win/Ctrl across platforms", () => {
    expect(displayChord("Super+Shift+K", { os: "windows" })).toBe(
      "Win Shift K",
    );
    expect(displayChord("Cmd+Shift+K", { os: "windows" })).toBe("Win Shift K");
    expect(displayChord("Ctrl+Shift+K", { os: "windows" })).toBe(
      "Ctrl Shift K",
    );
    expect(
      displayChord("Super+Shift+K", {
        os: "macos",
        modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
      }),
    ).toBe("⌘ Shift K");
    expect(displayChord("Super+K", { os: "linux" })).toBe("Super K");
  });
});

describe("HotkeyRecorder", () => {
  it("records the next chord after Enter arms it", () => {
    const onRecord = vi.fn();
    render(<HotkeyRecorder value="F2" label="Rebind" onRecord={onRecord} />);
    const btn = screen.getByRole("button", { name: "Rebind" });
    fireEvent.keyDown(btn, { key: "Enter", code: "Enter" });
    expect(screen.getByText(/Press the new shortcut/i)).toBeTruthy();
    fireEvent.keyDown(btn, { key: "F9", code: "F9" });
    expect(onRecord).toHaveBeenCalledWith("F9");
    expect(screen.queryByText(/Press the new shortcut/i)).toBeNull();
  });

  it("cancels on Escape without recording", () => {
    const onRecord = vi.fn();
    render(<HotkeyRecorder value="F2" label="Rebind" onRecord={onRecord} />);
    const btn = screen.getByRole("button", { name: "Rebind" });
    fireEvent.keyDown(btn, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(btn, { key: "Escape", code: "Escape" });
    expect(onRecord).not.toHaveBeenCalled();
    expect(screen.getByText("F2")).toBeTruthy();
  });

  it("a click arms it and takes focus, so the next chord records", () => {
    const onRecord = vi.fn();
    render(<HotkeyRecorder value="F2" label="Rebind" onRecord={onRecord} />);
    const btn = screen.getByRole("button", { name: "Rebind" });
    // detail: 1 is a real mouse click; WebKit on macOS doesn't focus a
    // clicked button by itself, so the recorder has to.
    fireEvent.click(btn, { detail: 1 });
    expect(document.activeElement).toBe(btn);
    expect(screen.getByText(/Press the new shortcut/i)).toBeTruthy();
    fireEvent.keyDown(btn, {
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(onRecord).toHaveBeenCalledWith("Ctrl+Shift+K");
  });

  it("a keyboard-made click (after Ctrl+Space records) doesn't re-arm it", () => {
    render(<HotkeyRecorder value="F2" label="Rebind" onRecord={vi.fn()} />);
    const btn = screen.getByRole("button", { name: "Rebind" });
    fireEvent.click(btn, { detail: 0 });
    expect(screen.queryByText(/Press the new shortcut/i)).toBeNull();
  });

  it("does not arm on plain typing", () => {
    const onRecord = vi.fn();
    render(<HotkeyRecorder value="F2" label="Rebind" onRecord={onRecord} />);
    const btn = screen.getByRole("button", { name: "Rebind" });
    fireEvent.keyDown(btn, { key: "a", code: "KeyA" });
    expect(onRecord).not.toHaveBeenCalled();
  });

  it("AUDIT-25: ignores bare non-function keys while armed and records valid platform chords", () => {
    const onRecord = vi.fn();
    render(
      <HotkeyRecorder
        value="Super+K"
        label="Rebind"
        platform={{ os: "windows" }}
        onRecord={onRecord}
      />,
    );
    const btn = screen.getByRole("button", { name: "Rebind" });
    expect([...btn.querySelectorAll("kbd")].map((k) => k.textContent)).toEqual([
      "Win",
      "K",
    ]);
    fireEvent.keyDown(btn, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(btn, { key: "a", code: "KeyA" });
    fireEvent.keyDown(btn, { key: "Tab", code: "Tab" });
    expect(onRecord).not.toHaveBeenCalled();
    expect(screen.getByText(/Press the new shortcut/i)).toBeTruthy();

    fireEvent.keyDown(btn, { key: "k", code: "KeyK", metaKey: true });
    expect(onRecord).toHaveBeenCalledWith("Super+K");
  });
});
