import { describe, expect, it } from "vitest";
import { dueChips, dueLabel, localDay } from "./due.js";

// Tuesday, Dec 8 2026, late in the evening: still the 8th locally.
const TUE = new Date(2026, 11, 8, 23, 30);

describe("due dates", () => {
  it("a day is the local calendar day", () => {
    expect(localDay(TUE)).toBe("2026-12-08");
    expect(localDay(new Date(2027, 0, 3, 0, 5))).toBe("2027-01-03");
  });

  it("the chips are Today, Tomorrow and next Monday", () => {
    expect(dueChips(TUE)).toEqual([
      { label: "Today", due: "2026-12-08" },
      { label: "Tomorrow", due: "2026-12-09" },
      { label: "Next week", due: "2026-12-14" },
    ]);
    // On a Monday, next week is seven days on; on a Sunday, it is tomorrow.
    expect(dueChips(new Date(2026, 11, 14))[2]?.due).toBe("2026-12-21");
    expect(dueChips(new Date(2026, 11, 13))[2]?.due).toBe("2026-12-14");
  });

  it("a due date reads relative to today", () => {
    const label = (due: string) => dueLabel(due, TUE);
    expect(label("2026-12-08")).toBe("Today");
    expect(label("2026-12-09")).toBe("Tomorrow");
    expect(label("2026-12-07")).toBe("Yesterday");
    expect(label("2026-12-05")).toBe("3d late");
    expect(label("2026-12-11")).toBe("Fri");
    expect(label("2026-12-21")).toBe("Dec 21");
    expect(label("2027-01-04")).toBe("Jan 4 2027");
  });
});
