import { describe, expect, it } from "vitest";
import { dayHeight, rowHeight } from "./rows.js";

describe("row height", () => {
  it("comfortable at M is two lines, 68px (88px with a tag line)", () => {
    expect(rowHeight("comfortable", 3)).toBe(68);
    expect(rowHeight("comfortable", 3, true)).toBe(88);
  });

  it("compact is one line, 36px, at the steps the 36px holds", () => {
    expect(rowHeight("compact", 1)).toBe(36);
    expect(rowHeight("compact", 2)).toBe(36);
    expect(rowHeight("compact", 3)).toBe(36);
  });

  it("compact grows past 36px only when the title line needs it (OQ-20)", () => {
    expect(rowHeight("compact", 4)).toBeGreaterThan(36);
    expect(rowHeight("compact", 5)).toBeGreaterThan(rowHeight("compact", 4));
  });

  it("comfortable rows grow with the step", () => {
    const heights = [1, 2, 3, 4, 5].map((s) => rowHeight("comfortable", s));
    expect(heights).toEqual([...heights].sort((a, b) => a - b));
    expect(new Set(heights).size).toBe(5);
  });

  it("density is independent of the step: compact is always the shorter row", () => {
    for (const s of [1, 2, 3, 4, 5]) {
      expect(rowHeight("compact", s)).toBeLessThan(rowHeight("comfortable", s));
    }
  });

  it("tags never lengthen a compact row (they are hidden there)", () => {
    expect(rowHeight("compact", 3, true)).toBe(rowHeight("compact", 3));
  });
});

describe("day header height", () => {
  it("is 38px at M: 12px, the label line, 8px and the 2px rule", () => {
    expect(dayHeight(3)).toBe(38);
  });
  it("grows with the label at the larger steps", () => {
    expect(dayHeight(1)).toBe(38);
    expect(dayHeight(5)).toBeGreaterThan(dayHeight(4));
    expect(dayHeight(4)).toBeGreaterThan(dayHeight(3));
  });
});
