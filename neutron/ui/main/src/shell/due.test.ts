import { describe, expect, it } from "vitest";
import { dueLabel, localDay, snoozeChips } from "./due.js";

// Tuesday, Dec 8 2026, late in the evening: still the 8th locally.
const TUE = new Date(2026, 11, 8, 23, 30);

describe("due dates", () => {
  it("a day is the local calendar day", () => {
    expect(localDay(TUE)).toBe("2026-12-08");
    expect(localDay(new Date(2027, 0, 3, 0, 5))).toBe("2027-01-03");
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

describe("snooze choices", () => {
  it("are Today, Tomorrow, In 3 days and next Monday, each with its date", () => {
    expect(snoozeChips(undefined, TUE)).toEqual([
      { label: "Today", due: "2026-12-08", hint: "Tue, Dec 8" },
      { label: "Tomorrow", due: "2026-12-09", hint: "Wed, Dec 9" },
      { label: "In 3 days", due: "2026-12-11", hint: "Fri, Dec 11" },
      { label: "Next week", due: "2026-12-14", hint: "Mon, Dec 14" },
    ]);
  });

  it("leave Today out when it is already due today", () => {
    expect(snoozeChips("2026-12-08", TUE).map((c) => c.label)).toEqual([
      "Tomorrow",
      "In 3 days",
      "Next week",
    ]);
    expect(snoozeChips("2026-12-01", TUE)[0]?.label).toBe("Today");
  });

  it("next week is the next Monday, never today, as a line's words read it", () => {
    const next = (d: number) =>
      snoozeChips("2026-12-01", new Date(2026, 11, d)).at(-1)?.due;
    expect(next(20)).toBe("2026-12-21"); // Sunday
    expect(next(18)).toBe("2026-12-21"); // Friday
    expect(next(21)).toBe("2026-12-28"); // Monday
  });
});
