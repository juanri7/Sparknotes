/**
 * Golden tests for the Actions domain (task 19, CAP-11/FR-23).
 *
 * Fixtures mirror the parity inventory's ACT-01..ACT-06 semantics:
 * grouped TODAY / THIS WEEK / LATER / UNDATED, toggle, reorder, filter,
 * and jump (noteId carried on every item). The nightly reset (ACT-06) is
 * retired: done items are kept.
 */
import { describe, expect, it } from "vitest";
import {
  addDays,
  filterActionItems,
  groupActionItems,
  parseActionItems,
  reorderActionItem,
  serializeActionItems,
  toggleActionItem,
  type ActionItem,
} from "./actions.js";

/** Fail loudly instead of a non-null assertion. */
function getItem<T>(arr: T[], i: number): T {
  const v = arr[i];
  if (v === undefined) throw new Error(`missing item at index ${i.toString()}`);
  return v;
}

function item(partial: Partial<ActionItem> & { id: string }): ActionItem {
  return {
    noteId: "n1",
    text: "text",
    done: false,
    order: 0,
    ...partial,
  };
}

// today = 2026-09-30 (Wednesday)
const TODAY = "2026-09-30";

describe("parseActionItems", () => {
  it("parses a well-formed meta actions array", () => {
    const items = parseActionItems("n1", {
      actions: [
        {
          id: "a1",
          text: "Buy milk",
          due: "2026-09-30",
          done: false,
          order: 0,
        },
        {
          id: "a2",
          text: "Call bank",
          due: "2026-10-05",
          done: true,
          order: 1,
        },
      ],
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "a1",
      noteId: "n1",
      due: "2026-09-30",
    });
    expect(getItem(items, 1).done).toBe(true);
  });

  it("skips malformed entries and returns [] for missing meta", () => {
    expect(parseActionItems("n1", {})).toEqual([]);
    expect(parseActionItems("n1", { actions: "nope" })).toEqual([]);
    const items = parseActionItems("n1", {
      actions: [
        null,
        { text: "  " },
        { id: "a1", text: "Good", due: "not-a-date", order: 3 },
      ],
    });
    expect(items).toHaveLength(1);
    expect(getItem(items, 0).due).toBeUndefined();
    expect(getItem(items, 0).order).toBe(3);
  });

  it("round-trips through serializeActionItems", () => {
    const items = parseActionItems("n1", {
      actions: [
        {
          id: "a1",
          text: "Buy milk",
          due: "2026-09-30",
          done: false,
          order: 0,
        },
      ],
    });
    const back = parseActionItems("n1", {
      actions: serializeActionItems(items),
    });
    expect(back).toEqual(items);
  });

  it("never collides generated ids with explicit or duplicate ids in the same note (AUDIT-20)", () => {
    const items = parseActionItems("n1", {
      actions: [
        { id: "a1", text: "Explicit a1 at index 0", order: 0 },
        { text: "Omitted id at index 1", order: 1 },
        { id: "a1", text: "Duplicate explicit a1", order: 2 },
      ],
    });
    const ids = items.map((it) => it.id);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe("a1");

    const reversed = parseActionItems("n1", {
      actions: [
        { text: "Omitted id at index 0", order: 0 },
        { id: "a0", text: "Explicit a0 at index 1", order: 1 },
      ],
    });
    const reversedIds = reversed.map((it) => it.id);
    expect(new Set(reversedIds).size).toBe(2);
    expect(reversedIds).toContain("a0");
  });
});

describe("groupActionItems (ACT-01)", () => {
  const items = [
    item({ id: "overdue", text: "Overdue", due: "2026-09-28", order: 0 }),
    item({ id: "today", text: "Today", due: "2026-09-30", order: 1 }),
    item({ id: "week", text: "This week", due: "2026-10-03", order: 2 }),
    item({ id: "weekEnd", text: "Week boundary", due: "2026-10-07", order: 3 }),
    item({ id: "later", text: "Later", due: "2026-10-08", order: 4 }),
    item({ id: "undated", text: "Someday", order: 5 }),
  ];

  it("groups into TODAY / THIS WEEK / LATER / UNDATED", () => {
    const g = groupActionItems(items, TODAY);
    expect(g.today.map((i) => i.id)).toEqual(["overdue", "today"]);
    expect(g.thisWeek.map((i) => i.id)).toEqual(["week", "weekEnd"]);
    expect(g.later.map((i) => i.id)).toEqual(["later"]);
    expect(g.undated.map((i) => i.id)).toEqual(["undated"]);
  });

  it("keeps done items in their groups", () => {
    const done = items.map((i) =>
      i.id === "today"
        ? { ...i, done: true, doneAt: "2026-09-30T10:00:00Z" }
        : i,
    );
    const g = groupActionItems(done, TODAY);
    expect(g.today.map((i) => i.id)).toContain("today");
  });
});

describe("toggleActionItem (ACT-02)", () => {
  it("marks done with a timestamp and unmarks cleanly", () => {
    const items = [item({ id: "a1", order: 0 })];
    const done = toggleActionItem(
      items,
      "n1",
      "a1",
      true,
      "2026-09-30T12:00:00Z",
    );
    expect(getItem(done, 0).done).toBe(true);
    expect(getItem(done, 0).doneAt).toBe("2026-09-30T12:00:00Z");
    // Original untouched (no mutation).
    expect(getItem(items, 0).done).toBe(false);
    const undone = toggleActionItem(
      done,
      "n1",
      "a1",
      false,
      "2026-09-30T13:00:00Z",
    );
    expect(getItem(undone, 0).done).toBe(false);
    expect(getItem(undone, 0).doneAt).toBeUndefined();
  });

  it("ignores unknown ids or mismatched noteIds", () => {
    const items = [item({ id: "a1", noteId: "n1", order: 0 })];
    expect(
      toggleActionItem(items, "n1", "nope", true, "2026-09-30T12:00:00Z"),
    ).toEqual(items);
    expect(
      toggleActionItem(items, "n2", "a1", true, "2026-09-30T12:00:00Z"),
    ).toEqual(items);
  });

  it("scopes toggle by (noteId, actionId) so per-note ids never collide (AUDIT-20)", () => {
    const items = [
      item({ id: "a0", noteId: "n1", order: 0 }),
      item({ id: "a0", noteId: "n2", order: 0 }),
    ];
    const toggled = toggleActionItem(
      items,
      "n2",
      "a0",
      true,
      "2026-09-30T12:00:00Z",
    );
    expect(getItem(toggled, 0).done).toBe(false);
    expect(getItem(toggled, 1).done).toBe(true);
    expect(getItem(toggled, 1).doneAt).toBe("2026-09-30T12:00:00Z");
  });
});

describe("reorderActionItem (ACT-03)", () => {
  it("swaps order with the neighbor in the same note", () => {
    const items = [
      item({ id: "a1", order: 0 }),
      item({ id: "a2", order: 1 }),
      item({ id: "a3", order: 2 }),
    ];
    const moved = reorderActionItem(items, "n1", "a2", "up");
    const byId = Object.fromEntries(moved.map((i) => [i.id, i.order]));
    expect(byId).toEqual({ a1: 1, a2: 0, a3: 2 });
    const movedDown = reorderActionItem(moved, "n1", "a2", "down");
    const byId2 = Object.fromEntries(movedDown.map((i) => [i.id, i.order]));
    expect(byId2).toEqual({ a1: 0, a2: 1, a3: 2 });
  });

  it("is a no-op at the edges and never crosses notes", () => {
    const items = [
      item({ id: "a1", noteId: "n1", order: 0 }),
      item({ id: "b1", noteId: "n2", order: 0 }),
    ];
    expect(reorderActionItem(items, "n1", "a1", "up")).toEqual(items);
    expect(reorderActionItem(items, "n1", "a1", "down")).toEqual(items);
  });

  it("scopes reorder by (noteId, actionId) when notes share per-note ids (AUDIT-20)", () => {
    const items = [
      item({ id: "a0", noteId: "n1", order: 0 }),
      item({ id: "a1", noteId: "n1", order: 1 }),
      item({ id: "a0", noteId: "n2", order: 0 }),
      item({ id: "a1", noteId: "n2", order: 1 }),
    ];
    const moved = reorderActionItem(items, "n2", "a1", "up");
    // n1 untouched
    expect(getItem(moved, 0)).toMatchObject({
      noteId: "n1",
      id: "a0",
      order: 0,
    });
    expect(getItem(moved, 1)).toMatchObject({
      noteId: "n1",
      id: "a1",
      order: 1,
    });
    // n2 swapped
    expect(getItem(moved, 2)).toMatchObject({
      noteId: "n2",
      id: "a0",
      order: 1,
    });
    expect(getItem(moved, 3)).toMatchObject({
      noteId: "n2",
      id: "a1",
      order: 0,
    });
  });

  it("assigns dense sequential orders so equal-order ties always swap cleanly (AUDIT-20)", () => {
    const items = [
      item({ id: "a0", noteId: "n1", order: 0 }),
      item({ id: "a1", noteId: "n1", order: 0 }),
      item({ id: "a2", noteId: "n1", order: 0 }),
    ];
    const moved = reorderActionItem(items, "n1", "a1", "up");
    expect(Object.fromEntries(moved.map((i) => [i.id, i.order]))).toEqual({
      a1: 0,
      a0: 1,
      a2: 2,
    });
  });
});

describe("filterActionItems (ACT-04)", () => {
  const items = [
    item({ id: "a1", text: "Buy milk", order: 0 }),
    item({ id: "a2", text: "Call the bank", order: 1 }),
  ];

  it("filters case-insensitively; empty query returns all", () => {
    expect(filterActionItems(items, "milk").map((i) => i.id)).toEqual(["a1"]);
    expect(filterActionItems(items, "BANK").map((i) => i.id)).toEqual(["a2"]);
    expect(filterActionItems(items, "  ")).toHaveLength(2);
    expect(filterActionItems(items, "zzz")).toHaveLength(0);
  });
});

describe("jump to source (ACT-05)", () => {
  it("every item carries its source note id", () => {
    const items = parseActionItems("note-abc", {
      actions: [{ id: "a1", text: "Do it", order: 0 }],
    });
    expect(getItem(items, 0).noteId).toBe("note-abc");
  });
});

describe("addDays", () => {
  it("adds days across month boundaries", () => {
    expect(addDays("2026-09-30", 7)).toBe("2026-10-07");
    expect(addDays("2026-09-30", 0)).toBe("2026-09-30");
  });
});
