import { describe, expect, it } from "vitest";
import {
  bufferKey,
  createKeyBuffer,
  flushKeyBuffer,
} from "./keystroke-buffer.js";

const NO_MODS = { meta: false, ctrl: false, alt: false };

describe("keystroke buffer", () => {
  it("buffers five characters typed within 20 ms with zero loss, in order", () => {
    const buffer = createKeyBuffer();
    const start = Date.now();
    // Simulate five keydown events arriving back-to-back on the window
    // (target = body: no text field focused yet).
    for (const ch of ["h", "e", "l", "l", "o"]) {
      expect(bufferKey(buffer, ch, null, NO_MODS)).toBe(true);
    }
    const elapsed = Date.now() - start;

    const text = flushKeyBuffer(buffer);
    expect(text).toBe("hello");
    expect(buffer.keys).toEqual([]);
    // Sanity: the burst really was fast (the guarantee is order + zero
    // loss, not a timing bound — this just documents the test premise).
    expect(elapsed).toBeLessThan(20);
  });

  it("does not buffer when a text field already has focus", () => {
    const buffer = createKeyBuffer();
    const textarea = { tagName: "TEXTAREA" } as unknown as EventTarget;
    expect(bufferKey(buffer, "x", textarea, NO_MODS)).toBe(false);
    expect(flushKeyBuffer(buffer)).toBe("");
  });

  it("ignores non-printable keys and modified keys", () => {
    const buffer = createKeyBuffer();
    expect(bufferKey(buffer, "Enter", null, NO_MODS)).toBe(false);
    expect(bufferKey(buffer, "Shift", null, NO_MODS)).toBe(false);
    expect(bufferKey(buffer, "s", null, { ...NO_MODS, meta: true })).toBe(
      false,
    );
    expect(bufferKey(buffer, "s", null, { ...NO_MODS, ctrl: true })).toBe(
      false,
    );
    expect(flushKeyBuffer(buffer)).toBe("");
  });

  it("buffers AltGr characters (Ctrl+Alt with AltGraph set)", () => {
    const buffer = createKeyBuffer();
    const altGr = { meta: false, ctrl: true, alt: true, altGraph: true };
    expect(bufferKey(buffer, "@", null, altGr)).toBe(true);
    expect(bufferKey(buffer, "€", null, altGr)).toBe(true);
    // A real Ctrl+Alt chord (no AltGraph) is still a shortcut.
    expect(bufferKey(buffer, "s", null, { ...altGr, altGraph: false })).toBe(
      false,
    );
    expect(flushKeyBuffer(buffer)).toBe("@€");
  });

  it("flush preserves arrival order across interleaved drains", () => {
    const buffer = createKeyBuffer();
    bufferKey(buffer, "a", null, NO_MODS);
    bufferKey(buffer, "b", null, NO_MODS);
    expect(flushKeyBuffer(buffer)).toBe("ab");
    bufferKey(buffer, "c", null, NO_MODS);
    expect(flushKeyBuffer(buffer)).toBe("c");
  });

  it("ignores IME composition events (isComposing: true)", () => {
    const buffer = createKeyBuffer();
    expect(bufferKey(buffer, "a", null, NO_MODS)).toBe(true);
    expect(
      bufferKey(buffer, "k", null, { ...NO_MODS, isComposing: true }),
    ).toBe(false);
    expect(
      bufferKey(buffer, "Backspace", null, { ...NO_MODS, isComposing: true }),
    ).toBe(false);
    expect(flushKeyBuffer(buffer)).toBe("a");
  });

  it("pops the last buffered key on Backspace", () => {
    const buffer = createKeyBuffer();
    bufferKey(buffer, "h", null, NO_MODS);
    bufferKey(buffer, "e", null, NO_MODS);
    bufferKey(buffer, "x", null, NO_MODS);
    expect(bufferKey(buffer, "Backspace", null, NO_MODS)).toBe(true);
    bufferKey(buffer, "l", null, NO_MODS);
    expect(flushKeyBuffer(buffer)).toBe("hel");

    // Backspace on an empty buffer or with modifiers is a no-op.
    expect(bufferKey(buffer, "Backspace", null, NO_MODS)).toBe(false);
    bufferKey(buffer, "a", null, NO_MODS);
    expect(
      bufferKey(buffer, "Backspace", null, { ...NO_MODS, alt: true }),
    ).toBe(false);
    expect(flushKeyBuffer(buffer)).toBe("a");
  });

  it("buffers macOS Option+<key> printable characters without catching non-macOS Alt chords", () => {
    const buffer = createKeyBuffer();
    const macOption = { meta: false, ctrl: false, alt: true, isMac: true };
    expect(bufferKey(buffer, "#", null, macOption)).toBe(true);
    expect(bufferKey(buffer, "€", null, macOption)).toBe(true);
    // Dead keys and Ctrl/Cmd+Option chords are still ignored on macOS.
    expect(bufferKey(buffer, "Dead", null, macOption)).toBe(false);
    expect(bufferKey(buffer, "s", null, { ...macOption, ctrl: true })).toBe(
      false,
    );
    expect(bufferKey(buffer, "s", null, { ...macOption, meta: true })).toBe(
      false,
    );
    // Non-macOS Alt+key remains a shortcut, not text.
    expect(
      bufferKey(buffer, "f", null, {
        meta: false,
        ctrl: false,
        alt: true,
        isMac: false,
      }),
    ).toBe(false);
    expect(flushKeyBuffer(buffer)).toBe("#€");
  });
});
