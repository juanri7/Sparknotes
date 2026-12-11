// @vitest-environment jsdom
/** Where the line-to-action popover opens: whole inside the window. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { LineActionPopover } from "./LineActionPopover.js";

const W = 320;
const H = 240;
const rect = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    width,
    height,
    x: left,
    y: top,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  }) as DOMRect;

let size = { width: 1024, height: 768 };
beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("shell-line-pop")
        ? rect(0, 0, W, H)
        : rect(0, 0, 0, 0);
    },
  );
  vi.spyOn(window, "innerWidth", "get").mockImplementation(() => size.width);
  vi.spyOn(window, "innerHeight", "get").mockImplementation(() => size.height);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  size = { width: 1024, height: 768 };
});

/** The popover's box, from its style. */
function openAt(anchor: DOMRect) {
  render(
    <LineActionPopover
      text="Call Bob"
      anchor={anchor}
      onAdd={() => undefined}
      onClose={() => undefined}
    />,
  );
  const { style } = screen.getByRole("dialog");
  return { top: parseFloat(style.top), left: parseFloat(style.left) };
}

describe("the line-to-action popover's position", () => {
  it("opens below the anchor, its right edge on the anchor's", () => {
    expect(openAt(rect(520, 100, 80, 20))).toEqual({ top: 126, left: 280 });
  });

  it("opens above an anchor near the bottom, fully visible", () => {
    const at = openAt(rect(520, 700, 80, 20));
    expect(at).toEqual({ top: 700 - 6 - H, left: 280 });
    expect(at.top).toBeGreaterThanOrEqual(8);
    expect(at.top + H).toBeLessThanOrEqual(768);
  });

  it("stays inside the window for an anchor at its right edge", () => {
    size = { width: 800, height: 768 };
    const at = openAt(rect(780, 100, 50, 20));
    expect(at).toEqual({ top: 126, left: 800 - 8 - W });
  });

  it("keeps a margin when the window is too short either way", () => {
    size = { width: 1024, height: 300 };
    expect(openAt(rect(520, 100, 80, 20)).top).toBe(8);
  });
});
