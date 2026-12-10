import { describe, expect, it } from "vitest";
import { continueList } from "./bullets.js";

describe("continueList", () => {
  it("carries a dash bullet to the next line", () => {
    expect(continueList("- a", 3, 3)).toEqual({ value: "- a\n- ", caret: 6 });
  });

  it("keeps the indent and the marker", () => {
    expect(continueList("  * a", 5, 5)).toEqual({
      value: "  * a\n  * ",
      caret: 10,
    });
  });

  it("numbers on, keeping the delimiter", () => {
    expect(continueList("1. a", 4, 4)).toEqual({
      value: "1. a\n2. ",
      caret: 8,
    });
    expect(continueList("9) a", 4, 4)).toEqual({
      value: "9) a\n10) ",
      caret: 9,
    });
  });

  it("ends the list on an empty marker line", () => {
    expect(continueList("x\n- ", 4, 4)).toEqual({ value: "x\n", caret: 2 });
  });

  it("splits a line mid-way into two bullets", () => {
    expect(continueList("- ab", 3, 3)).toEqual({
      value: "- a\n- b",
      caret: 6,
    });
  });

  it("leaves plain Enter alone otherwise", () => {
    expect(continueList("a", 1, 1)).toBeNull();
    expect(continueList("- a", 1, 3)).toBeNull();
    expect(continueList("- a", 1, 1)).toBeNull();
    expect(continueList("-a", 2, 2)).toBeNull();
  });
});
