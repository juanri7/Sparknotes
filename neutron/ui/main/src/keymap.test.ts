// @vitest-environment jsdom
/**
 * The shared key matcher (task 11, slice 5). The bindings themselves are
 * tested with the command registry (`shell/commands.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { bindingMatches, isTextField, type KeyBinding } from "./keymap.js";

function key(init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: "",
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    target: document.body,
    ...init,
  } as KeyboardEvent;
}

const K: KeyBinding = { label: "Mod+K", key: "k", mod: true };
const CTRL_D: KeyBinding = { label: "Ctrl+D", key: "d", ctrl: true };

describe("bindingMatches", () => {
  it("matches letters case-insensitively", () => {
    expect(bindingMatches({ label: "N", key: "n" }, key({ key: "N" }))).toBe(
      true,
    );
  });

  it("matches Mod with either Ctrl or Cmd", () => {
    expect(bindingMatches(K, key({ key: "k", ctrlKey: true }))).toBe(true);
    expect(bindingMatches(K, key({ key: "k", metaKey: true }))).toBe(true);
    expect(bindingMatches(K, key({ key: "k" }))).toBe(false);
  });

  it("requires the specified modifiers, ignores unspecified ones", () => {
    expect(bindingMatches(CTRL_D, key({ key: "d", ctrlKey: true }))).toBe(true);
    expect(bindingMatches(CTRL_D, key({ key: "d", metaKey: true }))).toBe(
      false,
    );
    // Unspecified modifiers (shift) don't disqualify.
    expect(
      bindingMatches(CTRL_D, key({ key: "d", ctrlKey: true, shiftKey: true })),
    ).toBe(true);
    // Specified ones do.
    expect(
      bindingMatches(
        { ...K, shift: false },
        key({ key: "k", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
  });
});

describe("isTextField", () => {
  it("is true for inputs, textareas and selects, false for the rest", () => {
    for (const tag of ["input", "textarea", "select"]) {
      expect(isTextField(document.createElement(tag))).toBe(true);
    }
    expect(isTextField(document.createElement("button"))).toBe(false);
    expect(isTextField(document.body)).toBe(false);
    expect(isTextField(null)).toBe(false);
  });
});
