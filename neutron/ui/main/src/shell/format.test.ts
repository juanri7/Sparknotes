import { describe, expect, it, vi } from "vitest";
import {
  ageLabel,
  dateSlot,
  dayHeader,
  dayOf,
  editedAgo,
  preview,
  rowText,
  tagLabel,
} from "./format.js";

const NOW = new Date(2026, 9, 5, 15, 30).getTime(); // 5 Oct 2026, 15:30 local
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("dayHeader (the list's day groups)", () => {
  const at = (y: number, m: number, d: number, h = 9) =>
    new Date(y, m, d, h, 0).toISOString();
  it("says Today and Yesterday by the local calendar day", () => {
    expect(dayHeader(ago(0), NOW)).toBe("Today");
    expect(dayHeader(at(2026, 9, 5, 0), NOW)).toBe("Today");
    expect(dayHeader(at(2026, 9, 4, 23), NOW)).toBe("Yesterday");
  });
  it("then the weekday and date, with the year only when it isn't this year", () => {
    expect(dayHeader(at(2026, 9, 3), NOW)).toBe("Sat, Oct 3");
    expect(dayHeader(at(2025, 11, 5), NOW)).toBe("Fri, Dec 5, 2025");
  });
  it("tolerates junk, like the date slot", () => {
    expect(dayHeader("not a date", NOW)).toBe("");
  });
  it("keys a note by its local day, so notes on one day share a header", () => {
    expect(dayOf(at(2026, 9, 3, 1))).toBe(dayOf(at(2026, 9, 3, 23)));
    expect(dayOf(at(2026, 9, 3, 23))).not.toBe(dayOf(at(2026, 9, 4, 0)));
  });
});

describe("dateSlot", () => {
  it("says now for a just-captured note", () => {
    expect(dateSlot(ago(0), NOW)).toBe("now");
    expect(dateSlot(ago(59_000), NOW)).toBe("now");
  });
  it("counts minutes and hours", () => {
    expect(dateSlot(ago(2 * MIN), NOW)).toBe("2m");
    expect(dateSlot(ago(59 * MIN), NOW)).toBe("59m");
    expect(dateSlot(ago(HOUR), NOW)).toBe("1h");
    expect(dateSlot(ago(23 * HOUR), NOW)).toBe("23h");
  });
  it("says Yesterday for the previous calendar day, then the date", () => {
    expect(dateSlot(new Date(2026, 9, 4, 9, 0).toISOString(), NOW)).toBe(
      "Yesterday",
    );
    expect(dateSlot(new Date(2026, 9, 2, 9, 0).toISOString(), NOW)).toBe(
      "Oct 2",
    );
    expect(dateSlot(new Date(2026, 8, 30, 9, 0).toISOString(), NOW)).toBe(
      "Sep 30",
    );
  });
  it("adds the year for another year, and tolerates junk", () => {
    expect(dateSlot(new Date(2025, 11, 31, 9, 0).toISOString(), NOW)).toBe(
      "Dec 31 2025",
    );
    expect(dateSlot("not a date", NOW)).toBe("");
  });
  it("treats a clock-skewed future time as now", () => {
    expect(dateSlot(ago(-5 * MIN), NOW)).toBe("now");
  });
  it("formats older dates with the cached Intl.DateTimeFormat without calling toLocaleDateString (AUDIT-24)", () => {
    const spy = vi.spyOn(Date.prototype, "toLocaleDateString");
    try {
      expect(dateSlot(new Date(2026, 9, 2, 9, 0).toISOString(), NOW)).toBe(
        "Oct 2",
      );
      expect(dateSlot(new Date(2026, 8, 30, 9, 0).toISOString(), NOW)).toBe(
        "Sep 30",
      );
      expect(dateSlot(new Date(2025, 11, 31, 9, 0).toISOString(), NOW)).toBe(
        "Dec 31 2025",
      );
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("editedAgo", () => {
  it("reads like the reader's status line", () => {
    expect(editedAgo(ago(10_000), NOW)).toBe("Edited just now");
    expect(editedAgo(ago(5 * MIN), NOW)).toBe("Edited 5m ago");
    expect(editedAgo(ago(HOUR), NOW)).toBe("Edited 1h ago");
    expect(editedAgo(ago(3 * DAY), NOW)).toBe("Edited 3d ago");
    expect(editedAgo(ago(30 * DAY), NOW)).toMatch(/^Edited [A-Z][a-z]{2} \d+/);
    expect(editedAgo("nope", NOW)).toBe("");
  });
});

describe("preview and tags", () => {
  it("collapses whitespace and caps the length", () => {
    expect(preview("  one\n\n two\t three ")).toBe("one two three");
    expect(preview("x".repeat(500)).length).toBeLessThanOrEqual(200);
  });
  it("replaces Markdown image syntax with [image]", () => {
    expect(
      preview(
        "Architecture diagram:\n![image](neutron-asset://01J00000000000000000000001)\nNext steps",
      ),
    ).toBe("Architecture diagram: [image] Next steps");
    expect(
      preview("![screenshot](../assets/01J00000000000000000000001.png)"),
    ).toBe("[image]");
  });
  it("shows a tag as #word once", () => {
    expect(tagLabel("pricing")).toBe("#pricing");
    expect(tagLabel("#pricing")).toBe("#pricing");
  });
});

describe("rowText", () => {
  it("uses the title and the body preview when the note has a title", () => {
    expect(rowText("Q4 pricing", "Per-seat feels\nwrong")).toEqual({
      title: "Q4 pricing",
      body: "Per-seat feels wrong",
    });
  });

  it("lifts a title-less capture's first line into the title", () => {
    expect(rowText("", "Call Pablo re: van\n\n7:40 tee time")).toEqual({
      title: "Call Pablo re: van",
      body: "7:40 tee time",
    });
  });

  it("renders image-only title-less notes cleanly as [image]", () => {
    expect(
      rowText("", "![image](neutron-asset://01J00000000000000000000001)"),
    ).toEqual({
      title: "[image]",
      body: "",
    });
  });

  it("falls back to Untitled only when there is no text at all", () => {
    expect(rowText("", "  \n ")).toEqual({ title: "Untitled", body: "" });
  });
});

describe("ageLabel", () => {
  it("counts seconds, minutes, hours, then days", () => {
    const at = (s: number) => new Date(NOW - s * 1000).toISOString();
    expect(ageLabel(at(0), NOW)).toBe("just now");
    expect(ageLabel(at(12), NOW)).toBe("12s ago");
    expect(ageLabel(at(180), NOW)).toBe("3m ago");
    expect(ageLabel(at(7200), NOW)).toBe("2h ago");
    expect(ageLabel(at(172_800), NOW)).toBe("2d ago");
    expect(ageLabel("nope", NOW)).toBe("");
  });
});
