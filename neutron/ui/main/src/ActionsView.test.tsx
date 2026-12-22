// @vitest-environment jsdom
/**
 * Actions (S8; task 19, CAP-11/FR-23; Wave 2), in the Gallery. Open items
 * group by due date against the local today (Overdue, Due soon, Later, No
 * date) with due chips; done items move to the Completed tab and stay there.
 * The chip, "+ Date" or `D` set a due date. Checking an item off plays the
 * completion moment (under reduced motion, an instant change), and the
 * toast's Undo or Mod+Z brings it back. The keyboard contract: Space toggles
 * (ACT-02), Alt+↑/↓ reorders (ACT-03), `/` filters (ACT-04), Enter opens the
 * note (ACT-05). The states: loading, nothing, no match, all done, and a read
 * failure with its cause and Retry.
 *
 * The clock is pinned to Tue Dec 8 2026, 10:00 local time.
 */
import { StrictMode, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ActionItem, Note } from "@neutron/contracts";
import { ActionsView } from "./ActionsView.js";
import "./editor/testing.js";
import { MainRootV2 } from "./shell/MainRootV2.js";
import { defaultSettings, makeShellFake, note } from "./shell/testHost.js";

beforeEach(() => {
  // jsdom has no layout; the cursor row is scrolled into view.
  Element.prototype.scrollIntoView = () => {};
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 8, 10));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-motion");
});

// ---- notes with actions in their meta, served by the fake's actions.* -------

const N1 = note(1, "", "").id;
const N2 = note(2, "", "").id;
const N3 = note(3, "", "").id;
/** A local time on a December 2026 day, as the host stamps `doneAt`. */
const doneOn = (day: number) => new Date(2026, 11, day, 9).toISOString();

const NOTES = (): Note[] => [
  note(1, "Weekly reset", "", {
    createdAt: "2026-11-28T12:00:00.000Z",
    meta: {
      actions: [
        {
          id: "a1",
          text: "Book the dentist",
          done: false,
          order: 0,
          due: "2026-12-06",
          createdAt: "2026-11-30",
          source: "manual",
        },
        {
          id: "a2",
          text: "Send Lina the questions",
          done: false,
          order: 1,
          due: "2026-12-07",
        },
      ],
    },
  }),
  note(2, "Standup", "", {
    createdAt: "2026-12-08T12:00:00.000Z",
    meta: {
      actions: [
        {
          id: "b1",
          text: "Check the PRs",
          done: false,
          order: 0,
          due: "2026-12-08",
        },
        {
          id: "b2",
          text: "Draft the email",
          done: false,
          order: 1,
          due: "2026-12-09",
        },
        {
          id: "b3",
          text: "Move the 1:1",
          done: false,
          order: 2,
          due: "2026-12-11",
        },
        {
          id: "b4",
          text: "Renew the certificate",
          done: false,
          order: 3,
          due: "2026-12-21",
        },
        {
          id: "b5",
          text: "Ask about the van",
          done: false,
          order: 4,
          createdAt: "2026-12-07",
        },
      ],
    },
  }),
  note(3, "Errands", "", {
    meta: {
      actions: [
        {
          id: "c1",
          text: "Ship the fix",
          done: true,
          order: 0,
          doneAt: doneOn(8),
        },
        {
          id: "c2",
          text: "Pick a tagline",
          done: true,
          order: 1,
          doneAt: doneOn(7),
        },
        {
          id: "c3",
          text: "Order limes",
          done: true,
          order: 2,
          doneAt: doneOn(5),
        },
      ],
    },
  }),
];

function mountNotes(
  notes: Note[] = NOTES(),
  props: Partial<ComponentProps<typeof ActionsView>> = {},
) {
  const fake = makeShellFake(notes);
  const jump = vi.fn();
  const onToggled = vi.fn();
  render(
    <ActionsView
      host={fake.host}
      onJumpToNote={jump}
      onToggled={onToggled}
      {...props}
    />,
  );
  return { fake, jump, onToggled };
}

/** NOTES with colours: Weekly reset orange, Standup blue, Errands none, and a
 * Garden note (no colour) with one open, undated action. */
const COLORED = (): Note[] => {
  const [weekly, standup, errands] = NOTES() as [Note, Note, Note];
  return [
    { ...weekly, meta: { ...weekly.meta, color: "orange" } },
    { ...standup, meta: { ...standup.meta, color: "blue" } },
    errands,
    note(4, "Garden", "", {
      meta: {
        actions: [{ id: "d1", text: "Water the ferns", done: false, order: 0 }],
      },
    }),
  ];
};
const NAMES = { orange: "Q1 launch", blue: "Hiring" };

// ---- hand-built lists, for the request and ordering guards ------------------

const item = (
  id: string,
  text: string,
  noteTitle: string,
  extra: Partial<ActionItem> = {},
): ActionItem => ({
  id,
  noteId: `n-${id}`,
  noteTitle,
  text,
  done: false,
  order: 0,
  createdAt: "2026-12-01",
  ...extra,
});

type Groups = Record<"overdue" | "dueSoon" | "later" | "undated", ActionItem[]>;
const EMPTY: Groups = { overdue: [], dueSoon: [], later: [], undated: [] };
const GROUPS: Groups = {
  ...EMPTY,
  dueSoon: [item("a1", "Buy milk", "Groceries", { due: "2026-12-08" })],
  later: [item("a2", "Call the plumber", "House", { due: "2026-12-30" })],
  undated: [item("a3", "Write the blog post", "Ideas")],
};

function mount(groups: Groups = GROUPS) {
  const fake = makeShellFake([]);
  let current = groups;
  fake.on("actions.list", () => ({ groups: current, done: [] }));
  fake.on("actions.reorder", () => ({}));
  const jump = vi.fn();
  render(<ActionsView host={fake.host} onJumpToNote={jump} />);
  return { fake, jump, set: (g: Groups) => (current = g) };
}

// ---- reading the screen ------------------------------------------------------

const list = () => screen.getByLabelText("Action items");
const cursor = () =>
  list().querySelector('[aria-current="true"] .pane-action-text')?.textContent;
const press = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(list(), { key, ...init });
const row = (text: string) => {
  const li = screen.getByText(text).closest("li");
  if (!li) throw new Error(`no row for ${text}`);
  return li;
};
const rowTexts = () =>
  [...list().querySelectorAll(".pane-action-text")].map((e) => e.textContent);
const groupLabels = () =>
  [...list().querySelectorAll(".pane-group > span:first-child")].map(
    (e) => e.textContent,
  );
const chip = (text: string) => row(text).querySelector(".pane-due");
const tab = (name: RegExp | string) => screen.getByRole("tab", { name });

describe("the Open tab", () => {
  it("Focus first (what is late and what is due today, under the accent rule), then Due soon, Later, No date", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    expect(groupLabels()).toEqual(["Focus", "Due soon", "Later", "No date"]);
    expect(
      screen.getByRole("heading", { level: 2, name: "Focus" }).className,
    ).toContain("is-overdue");
    const focus = screen.getByRole("region", { name: "Focus" });
    expect(
      [...focus.querySelectorAll(".pane-action-text")].map(
        (e) => e.textContent,
      ),
    ).toEqual(["Book the dentist", "Send Lina the questions", "Check the PRs"]);
    expect(rowTexts()).toEqual([
      "Book the dentist",
      "Send Lina the questions",
      "Check the PRs",
      "Draft the email",
      "Move the 1:1",
      "Renew the certificate",
      "Ask about the van",
    ]);
    // Done items are in Completed, not here.
    expect(screen.queryByText("Ship the fix")).toBeNull();
  });

  it("due labels are plain text: late in accent, the rest quiet, none when undated", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    for (const [text, label, tone] of [
      ["Book the dentist", "2d late", "is-late"],
      ["Send Lina the questions", "Yesterday", "is-late"],
      ["Check the PRs", "Today", "is-soon"],
      ["Draft the email", "Tomorrow", "is-soon"],
      ["Move the 1:1", "Fri", "is-soon"],
      ["Renew the certificate", "Dec 21", "is-later"],
    ] as const) {
      expect(chip(text)?.textContent, text).toBe(label);
      expect(chip(text)?.className, text).toContain(tone);
      expect(chip(text)?.tagName, text).toBe("SPAN");
    }
    expect(chip("Ask about the van")).toBeNull();
  });

  it("a row is one line: the box, the dot, the words, Snooze, the label", async () => {
    mountNotes(COLORED(), { colorNames: NAMES });
    await screen.findByText("Book the dentist");
    const r = row("Book the dentist");
    expect(r.querySelector(".pane-action-text")?.getAttribute("title")).toBe(
      "From Weekly reset",
    );
    expect(r.querySelector(".pane-action-meta, .pane-action-note")).toBeNull();
    expect(screen.queryByText(/^Created /)).toBeNull();
    expect(
      (r.querySelector(".shell-swatch") as HTMLElement).style.background,
    ).toBe("var(--note-orange)");
    expect(within(r).getByRole("button", { name: "Snooze" })).toBeTruthy();
    // A note with no colour leaves the slot empty.
    expect(row("Water the ferns").querySelector(".shell-swatch")).toBeNull();
    // Under a colour's own heading the dot would say it twice; Focus keeps it.
    fireEvent.click(screen.getByRole("radio", { name: "Color" }));
    expect(row("Draft the email").querySelector(".shell-swatch")).toBeNull();
    expect(row("Book the dentist").querySelector(".shell-swatch")).toBeTruthy();
    // Completed rows: no Snooze, no label.
    fireEvent.click(tab("Completed"));
    expect(screen.queryByRole("button", { name: "Snooze" })).toBeNull();
    expect(list().querySelector(".pane-due")).toBeNull();
  });

  it("the first row is the cursor, and ↑/↓ move it round the list", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    expect(cursor()).toBe("Book the dentist");
    press("ArrowDown");
    expect(cursor()).toBe("Send Lina the questions");
    press("ArrowUp");
    press("ArrowUp");
    expect(cursor()).toBe("Ask about the van");
  });

  it("Alt+↑/↓ reorders within the note (ACT-03)", async () => {
    const { fake } = mountNotes();
    fake.on("actions.reorder", () => ({}));
    await screen.findByText("Book the dentist");
    press("ArrowDown", { altKey: true });
    press("ArrowUp", { altKey: true });
    await waitFor(() => {
      expect(fake.of("actions.reorder")).toEqual([
        { noteId: N1, actionId: "a1", direction: "down" },
        { noteId: N1, actionId: "a1", direction: "up" },
      ]);
    });
  });

  it("Enter opens the source note (ACT-05)", async () => {
    const { jump } = mountNotes();
    await screen.findByText("Book the dentist");
    press("ArrowDown");
    press("ArrowDown");
    press("Enter");
    expect(jump).toHaveBeenLastCalledWith(N2, ["Check the PRs"]);
  });

  it("Enter jumps with the action's lines", async () => {
    const [first, ...rest] = NOTES() as [Note, ...Note[]];
    const [a1, ...others] = (first.meta?.["actions"] ?? []) as object[];
    const lines = ["Create deck:", "intro", "body"];
    const { jump } = mountNotes([
      {
        ...first,
        meta: { ...first.meta, actions: [{ ...a1, lines }, ...others] },
      },
      ...rest,
    ]);
    await screen.findByText("Book the dentist");
    press("Enter");
    expect(jump).toHaveBeenLastCalledWith(N1, lines);
  });

  it("Delete removes the cursor row and Undo brings it back", async () => {
    const onToast = vi.fn();
    const { fake } = mountNotes(NOTES(), { onToast });
    await screen.findByText("Book the dentist");
    press("Delete");
    await waitFor(() => {
      expect(screen.queryByText("Book the dentist")).toBeNull();
    });
    expect(fake.of("actions.remove")).toEqual([
      { noteId: N1, actionId: "a1", removed: true },
    ]);
    expect(onToast).toHaveBeenCalledWith("Removed", expect.any(Function));
    act(() => {
      (onToast.mock.calls[0]?.[1] as () => void)();
    });
    await screen.findByText("Book the dentist");
    expect(fake.of("actions.remove")[1]).toEqual({
      noteId: N1,
      actionId: "a1",
      removed: false,
    });
  });

  it("holding Delete removes one row, not one per key repeat", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Book the dentist");
    press("Delete");
    press("Delete", { repeat: true });
    press("Delete", { repeat: true });
    await waitFor(() => {
      expect(fake.of("actions.remove")).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.of("actions.remove")).toHaveLength(1);
  });

  it("the More menu offers Remove on Open and on Completed", async () => {
    const onToast = vi.fn();
    const { fake } = mountNotes(NOTES(), { onToast });
    await screen.findByText("Book the dentist");
    fireEvent.click(
      within(row("Ask about the van")).getByRole("button", { name: "More" }),
    );
    const menu = screen.getByRole("menu");
    expect(within(menu).getByText("Del")).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Remove/ }));
    await waitFor(() => {
      expect(screen.queryByText("Ask about the van")).toBeNull();
    });
    fireEvent.click(tab(/^Completed/));
    fireEvent.click(
      within(row("Pick a tagline")).getByRole("button", { name: "More" }),
    );
    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", {
        name: /Remove/,
      }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Pick a tagline")).toBeNull();
    });
    expect(fake.of("actions.remove")).toEqual([
      { noteId: N2, actionId: "b5", removed: true },
      { noteId: N3, actionId: "c2", removed: true },
    ]);
    expect(onToast).toHaveBeenCalledTimes(2);
  });

  it("double-click opens the row's note; on the box or Snooze it doesn't", async () => {
    const { fake, jump } = mountNotes();
    await screen.findByText("Ask about the van");
    const r = row("Ask about the van");
    fireEvent.doubleClick(within(r).getByRole("checkbox"));
    fireEvent.doubleClick(within(r).getByRole("button", { name: "Snooze" }));
    expect(jump).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByText("Ask about the van"));
    expect(jump).toHaveBeenLastCalledWith(N2, ["Ask about the van"]);
    expect(fake.of("actions.toggle")).toHaveLength(0);
  });

  it("re-lists when a note changes", async () => {
    const { fake, set } = mount();
    await screen.findByText("Buy milk");
    set({ ...GROUPS, undated: [item("a9", "Brand new", "Fresh")] });
    act(() => {
      fake.emitNote({ noteId: "n-a9", rev: 2, change: "updated" });
    });
    expect(await screen.findByText("Brand new")).toBeTruthy();
    expect(screen.queryByText("Write the blog post")).toBeNull();
  });
});

describe("the header and groups", () => {
  it("no counts anywhere: not on the tabs, not on the headings", async () => {
    mountNotes(COLORED(), { colorNames: NAMES });
    await screen.findByText("Book the dentist");
    expect(document.querySelector(".pane-tab-count, .pane-group-count")).toBe(
      null,
    );
    expect(tab("Open").textContent).toBe("Open");
    expect(tab("Completed").textContent).toBe("Completed");
    for (const label of groupLabels()) expect(label).not.toMatch(/\d/);
  });

  it("Due date is the default; Color groups by colour after Focus, No color last", async () => {
    const onView = vi.fn();
    mountNotes(COLORED(), { colorNames: NAMES, onView });
    await screen.findByText("Book the dentist");
    const due = screen.getByRole("radio", { name: "Due date" });
    expect(due.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Color" }));
    expect(onView).toHaveBeenLastCalledWith({ groupBy: "color", color: null });
    expect(groupLabels()).toEqual(["Focus", "Hiring", "No color"]);
    expect(
      [
        ...screen
          .getByRole("region", { name: "Hiring" })
          .querySelectorAll(".pane-action-text"),
      ].map((e) => e.textContent),
    ).toEqual([
      "Draft the email",
      "Move the 1:1",
      "Renew the certificate",
      "Ask about the van",
    ]);
    expect(
      within(screen.getByRole("region", { name: "No color" })).getByText(
        "Water the ferns",
      ),
    ).toBeTruthy();
  });

  it("the colour chips name the colours in use and filter both tabs", async () => {
    const onView = vi.fn();
    mountNotes(COLORED(), { colorNames: NAMES, onView });
    await screen.findByText("Book the dentist");
    const chips = screen.getByRole("group", { name: "Filter by color" });
    expect(
      within(chips)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["All", "Q1 launch", "Hiring"]);
    fireEvent.click(within(chips).getByRole("button", { name: "Q1 launch" }));
    expect(onView).toHaveBeenLastCalledWith({
      groupBy: "due",
      color: "orange",
    });
    expect(rowTexts()).toEqual(["Book the dentist", "Send Lina the questions"]);
    fireEvent.click(tab("Completed"));
    expect(screen.getByText("Nothing completed in Q1 launch.")).toBeTruthy();
    // The grouping is Open's alone.
    expect(screen.queryByRole("radio", { name: "Color" })).toBeNull();
  });

  it("a colour filter with nothing left goes back to All", async () => {
    const onView = vi.fn();
    mountNotes(COLORED(), {
      colorNames: NAMES,
      view: { groupBy: "due", color: "violet" },
      onView,
    });
    await screen.findByText("Book the dentist");
    expect(onView).toHaveBeenLastCalledWith({ groupBy: "due", color: null });
    expect(rowTexts()).toContain("Water the ferns");
  });

  it("/ brings out the filter field, and Esc puts it away", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    expect(screen.queryByLabelText("Filter action items")).toBeNull();
    press("/");
    const filter = screen.getByLabelText("Filter action items");
    expect(document.activeElement).toBe(filter);
    fireEvent.change(filter, { target: { value: "dentist" } });
    expect(rowTexts()).toEqual(["Book the dentist"]);
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(screen.queryByLabelText("Filter action items")).toBeNull();
    expect(rowTexts()).toHaveLength(7);
  });

  it("the shell keeps the grouping when you leave Actions and come back", async () => {
    for (const [prop, value] of [
      ["offsetHeight", 600],
      ["offsetWidth", 400],
    ] as const) {
      Object.defineProperty(HTMLElement.prototype, prop, {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains("shell-list-scroll") ? value : 0;
        },
      });
    }
    const fake = makeShellFake(COLORED(), defaultSettings());
    render(<MainRootV2 host={fake.host} />);
    const rail = await screen.findByRole("navigation", { name: "Main" });
    fireEvent.click(within(rail).getByRole("button", { name: "Actions" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Color" }));
    fireEvent.click(within(rail).getByRole("button", { name: "Inbox" }));
    fireEvent.click(within(rail).getByRole("button", { name: "Actions" }));
    expect(
      (await screen.findByRole("radio", { name: "Color" })).getAttribute(
        "aria-checked",
      ),
    ).toBe("true");
  });
});

describe("the header stays in sight", () => {
  it("the list takes the keyboard without scrolling the header away", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      mountNotes();
      await screen.findByText("Book the dentist");
      await waitFor(() => {
        expect(document.activeElement).toBe(list());
      });
      // On mount, from the filter, after a popover and after a click.
      press("/");
      fireEvent.keyDown(screen.getByLabelText("Filter action items"), {
        key: "ArrowDown",
      });
      press("d");
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
      fireEvent.click(row("Check the PRs"));
      const onList = focus.mock.contexts
        .map((el, i) => [el, focus.mock.calls[i]?.[0]] as const)
        .filter(([el]) => el === list());
      expect(onList.length).toBeGreaterThanOrEqual(4);
      for (const [, opts] of onList) {
        expect(opts).toEqual({ preventScroll: true });
      }
    } finally {
      focus.mockRestore();
    }
  });
});

describe("the Completed tab", () => {
  it("Completed groups by the day each was done", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    expect(tab("Open").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(tab("Completed"));
    expect(tab("Completed").getAttribute("aria-selected")).toBe("true");
    expect(groupLabels()).toEqual([
      "Done today",
      "Done yesterday",
      "Done earlier",
    ]);
    expect(rowTexts()).toEqual([
      "Ship the fix",
      "Pick a tagline",
      "Order limes",
    ]);
    expect(row("Order limes").className).toContain("is-done");
    expect(screen.queryByText("Book the dentist")).toBeNull();
  });

  it("← → move between the tabs", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    fireEvent.keyDown(tab(/^Open/), { key: "ArrowRight" });
    expect(tab(/^Completed/).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab(/^Completed/));
    fireEvent.keyDown(tab(/^Completed/), { key: "ArrowLeft" });
    expect(tab(/^Open/).getAttribute("aria-selected")).toBe("true");
  });

  it("checking an item there reopens it", async () => {
    const { fake, onToggled } = mountNotes();
    await screen.findByText("Book the dentist");
    fireEvent.click(tab(/^Completed/));
    fireEvent.click(
      screen.getByRole("checkbox", { name: 'Mark "Pick a tagline" not done' }),
    );
    await waitFor(() => {
      expect(screen.queryByText("Pick a tagline")).toBeNull();
    });
    fireEvent.click(tab("Open"));
    expect(screen.getByText("Pick a tagline")).toBeTruthy();
    expect(fake.of("actions.toggle")).toEqual([
      { noteId: N3, actionId: "c2", done: false },
    ]);
    expect(onToggled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "c2", text: "Pick a tagline" }),
      false,
    );
  });
});

describe("snooze", () => {
  it("Snooze opens the choices; Today shows only when it isn't due today", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Draft the email");
    fireEvent.click(
      within(row("Draft the email")).getByRole("button", { name: "Snooze" }),
    );
    const pop = screen.getByRole("dialog", { name: "Snooze until" });
    expect(within(pop).getByText("Snooze until")).toBeTruthy();
    expect(document.activeElement).toBe(
      within(pop).getByRole("button", { name: "Today Tue, Dec 8" }),
    );
    for (const name of [
      "Tomorrow Wed, Dec 9",
      "In 3 days Fri, Dec 11",
      "Remove date",
    ]) {
      expect(within(pop).getByRole("button", { name })).toBeTruthy();
    }
    expect(within(pop).getByLabelText("Pick a date")).toBeTruthy();
    fireEvent.click(
      within(pop).getByRole("button", { name: "Next week Mon, Dec 14" }),
    );
    await waitFor(() => {
      expect(fake.of("actions.set_due")).toEqual([
        { noteId: N2, actionId: "b2", due: "2026-12-14" },
      ]);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The host saved it, and the row follows: Monday is still due soon.
    const saved = fake.noteOf(N2).meta?.actions as { due?: string }[];
    expect(saved[1]?.due).toBe("2026-12-14");
    await waitFor(() => {
      expect(chip("Draft the email")?.textContent).toBe("Mon");
    });
    expect(document.activeElement).toBe(list());

    // Due today: no Today to snooze to.
    fireEvent.click(
      within(row("Check the PRs")).getByRole("button", { name: "Snooze" }),
    );
    expect(
      within(screen.getByRole("dialog", { name: "Snooze until" })).queryByRole(
        "button",
        { name: /^Today/ },
      ),
    ).toBeNull();
  });

  it("D opens it on the cursor row; undated has no Remove date; Esc closes it and gives focus back", async () => {
    mountNotes();
    await screen.findByText("Ask about the van");
    fireEvent.click(row("Ask about the van"));
    press("d");
    const pop = screen.getByRole("dialog", { name: "Snooze until" });
    expect(
      within(pop).queryByRole("button", { name: "Remove date" }),
    ).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(list());
    expect(cursor()).toBe("Ask about the van");
  });

  it("D then Enter snoozes out of Focus and the cursor moves on", async () => {
    const { fake, jump } = mountNotes();
    await screen.findByText("Book the dentist");
    expect(cursor()).toBe("Book the dentist");
    press("d");
    const step = (key: string) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    };
    step("ArrowDown");
    expect(document.activeElement?.textContent).toBe("Tomorrow Wed, Dec 9");
    // Enter on a button clicks it; the list never hears it.
    step("Enter");
    fireEvent.click(document.activeElement as HTMLElement);
    await waitFor(() => {
      expect(fake.of("actions.set_due")).toEqual([
        { noteId: N1, actionId: "a1", due: "2026-12-09" },
      ]);
    });
    expect(jump).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(
        within(screen.getByRole("region", { name: "Due soon" })).getByText(
          "Book the dentist",
        ),
      ).toBeTruthy();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(list());
    expect(cursor()).toBe("Send Lina the questions");
  });

  it("a snooze that stays in its section keeps the cursor on the row", async () => {
    mountNotes();
    await screen.findByText("Draft the email");
    fireEvent.click(row("Draft the email"));
    press("d");
    fireEvent.click(
      screen.getByRole("button", { name: "In 3 days Fri, Dec 11" }),
    );
    await waitFor(() => {
      expect(chip("Draft the email")?.textContent).toBe("Fri");
    });
    expect(cursor()).toBe("Draft the email");
  });

  it("is keyboard-complete: ↑/↓ walk the choices, a typed date lands on Enter, Remove date clears", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Check the PRs");
    fireEvent.click(row("Check the PRs"));
    press("d");
    const step = (key: string) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key });
    };
    // Due today, so the choices start at Tomorrow.
    expect(document.activeElement?.textContent).toBe("Tomorrow Wed, Dec 9");
    step("ArrowDown");
    expect(document.activeElement?.textContent).toBe("In 3 days Fri, Dec 11");
    step("ArrowUp");
    step("ArrowUp");
    expect(document.activeElement?.textContent).toBe("Remove date");
    const date = screen.getByLabelText("Pick a date");
    date.focus();
    fireEvent.keyDown(date, { key: "2" });
    fireEvent.change(date, { target: { value: "2026-12-24" } });
    expect(fake.of("actions.set_due")).toHaveLength(0);
    fireEvent.keyDown(date, { key: "Enter" });
    await waitFor(() => {
      expect(fake.of("actions.set_due")).toEqual([
        { noteId: N2, actionId: "b1", due: "2026-12-24" },
      ]);
    });
    await waitFor(() => {
      expect(chip("Check the PRs")?.textContent).toBe("Dec 24");
    });
    fireEvent.click(row("Check the PRs"));
    press("d");
    fireEvent.click(screen.getByRole("button", { name: "Remove date" }));
    await waitFor(() => {
      expect(fake.of("actions.set_due")[1]).toEqual({
        noteId: N2,
        actionId: "b1",
        due: null,
      });
    });
    await waitFor(() => {
      expect(chip("Check the PRs")).toBeNull();
    });
  });

  it("a date picked from the calendar lands at once", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Ask about the van");
    fireEvent.click(
      within(row("Ask about the van")).getByRole("button", { name: "Snooze" }),
    );
    fireEvent.change(screen.getByLabelText("Pick a date"), {
      target: { value: "2026-12-10" },
    });
    await waitFor(() => {
      expect(fake.of("actions.set_due")).toEqual([
        { noteId: N2, actionId: "b5", due: "2026-12-10" },
      ]);
    });
  });
});

describe("the completion moment", () => {
  it("Space checks off the cursor row: the tick and sparks, then the row folds away", async () => {
    const { fake, onToggled } = mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    const r = row("Book the dentist");
    expect(within(r).getByRole("checkbox").getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(r.querySelectorAll(".pane-spark")).toHaveLength(8);
    await waitFor(() => {
      expect(onToggled).toHaveBeenCalledWith(
        expect.objectContaining({ id: "a1", text: "Book the dentist" }),
        true,
      );
    });
    expect(fake.of("actions.toggle")).toEqual([
      { noteId: N1, actionId: "a1", done: true },
    ]);
    // Saved, but the row stays to fold away.
    expect(screen.getByText("Book the dentist")).toBeTruthy();
    await waitFor(() => {
      expect(r.className).toContain("is-folding");
    });
    await waitFor(() => {
      expect(screen.queryByText("Book the dentist")).toBeNull();
    });
    // The keys it didn't own came through the save.
    const saved = fake.noteOf(N1).meta?.actions as Record<string, unknown>[];
    expect(saved[0]).toMatchObject({ done: true, source: "manual" });
  });

  it("holding Space checks off one action, not one per key repeat", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    press(" ", { repeat: true });
    press(" ", { repeat: true });
    await waitFor(() => {
      expect(fake.of("actions.toggle")).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.of("actions.toggle")).toHaveLength(1);
  });

  it("in a run, a finished row stays folded until the whole run lands", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    await new Promise((r) => setTimeout(r, 300));
    press(" ");
    // Poll the first row until it is gone: it must never come back open.
    let reopened = false;
    await waitFor(
      () => {
        const a = screen.queryByText("Book the dentist")?.closest("li");
        if (
          a &&
          !a.classList.contains("is-ticked") &&
          !a.classList.contains("is-folding")
        ) {
          reopened = true;
        }
        expect(a ?? null).toBeNull();
      },
      { timeout: 3000, interval: 20 },
    );
    expect(reopened).toBe(false);
    expect(fake.of("actions.toggle")).toHaveLength(2);
  });

  it("under reduced motion it is an instant change: no sparks, no fold", async () => {
    document.documentElement.dataset.motion = "reduced";
    const { onToggled } = mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    expect(document.querySelector(".pane-spark")).toBeNull();
    await waitFor(
      () => {
        expect(screen.queryByText("Book the dentist")).toBeNull();
      },
      { timeout: 200 },
    );
    expect(onToggled).toHaveBeenCalledWith(
      expect.objectContaining({ id: "a1" }),
      true,
    );
  });

  const sounds = () => ({ click: vi.fn(), chime: vi.fn() });

  it("done draws the wave in Mur's colours", async () => {
    mountNotes();
    await screen.findByText("Book the dentist");
    expect(list().style.getPropertyValue("--wave-vivid")).toBe("#e3301c");
    expect(list().style.getPropertyValue("--wave-light")).toBe("#ff8a6b");
    expect(list().style.getPropertyValue("--wave-pale")).toBe("#ffe2d6");
    press(" ");
    expect(row("Book the dentist").querySelector(".pane-wave")).toBeTruthy();
  });

  it("under reduced motion there is no wave", async () => {
    document.documentElement.dataset.motion = "reduced";
    mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    expect(document.querySelector(".pane-wave")).toBeNull();
  });

  it("the cursor moves on at once, so Space Space ticks two", async () => {
    const { fake } = mountNotes();
    await screen.findByText("Book the dentist");
    press(" ");
    expect(cursor()).toBe("Send Lina the questions");
    press(" ");
    expect(cursor()).toBe("Check the PRs");
    await waitFor(() => {
      expect(fake.of("actions.toggle")).toEqual([
        { noteId: N1, actionId: "a1", done: true },
        { noteId: N1, actionId: "a2", done: true },
      ]);
    });
    // Both are still mid-moment, and ↑ skips them.
    expect(row("Book the dentist").className).toContain("is-ticked");
    press("ArrowUp");
    expect(cursor()).toBe("Ask about the van");
    // A click on a row mid-moment does nothing.
    fireEvent.click(row("Send Lina the questions"));
    expect(cursor()).toBe("Ask about the van");
  });

  it("pressing the box clicks, and done chimes; Space does both", async () => {
    const s = sounds();
    mountNotes(NOTES(), { sounds: s });
    await screen.findByText("Book the dentist");
    const box = within(row("Book the dentist")).getByRole("checkbox");
    fireEvent.pointerDown(box);
    fireEvent.click(box);
    expect(s.click).toHaveBeenCalledTimes(1);
    expect(s.chime).toHaveBeenCalledTimes(1);
    press(" ");
    expect(s.click).toHaveBeenCalledTimes(2);
    expect(s.chime).toHaveBeenCalledTimes(2);
  });

  it("reopening on Completed is silent", async () => {
    const s = sounds();
    const { fake } = mountNotes(NOTES(), { sounds: s });
    await screen.findByText("Book the dentist");
    fireEvent.click(tab("Completed"));
    const box = screen.getByRole("checkbox", {
      name: 'Mark "Pick a tagline" not done',
    });
    fireEvent.pointerDown(box);
    fireEvent.click(box);
    await waitFor(() => {
      expect(fake.of("actions.toggle")).toHaveLength(1);
    });
    expect(s.click).not.toHaveBeenCalled();
    expect(s.chime).not.toHaveBeenCalled();
  });

  it("with Sounds off there is no sound, and Space still completes", async () => {
    const { fake } = mountNotes(NOTES(), { sounds: null });
    await screen.findByText("Book the dentist");
    press(" ");
    await waitFor(() => {
      expect(fake.of("actions.toggle")).toHaveLength(1);
    });
  });

  it("a failed done puts the row back and stays quiet", async () => {
    const s = sounds();
    const { fake } = mountNotes(NOTES(), { sounds: s });
    fake.on("actions.toggle", () => {
      throw new Error("locked");
    });
    await screen.findByText("Book the dentist");
    press(" ");
    expect(await screen.findByText("Couldn't read your actions.")).toBeTruthy();
    const r = row("Book the dentist");
    await waitFor(() => {
      expect(within(r).getByRole("checkbox").getAttribute("aria-checked")).toBe(
        "false",
      );
    });
    expect(r.className).not.toContain("is-ticked");
    expect(r.querySelector(".pane-wave")).toBeNull();
    expect(s.chime).toHaveBeenCalledTimes(1);
    expect(cursor()).toBe("Send Lina the questions");
  });

  it("with nothing left open, shows the all-done state", async () => {
    mountNotes([
      note(1, "Only", "", {
        meta: {
          actions: [{ id: "a1", text: "Last one", done: false, order: 0 }],
        },
      }),
    ]);
    await screen.findByText("Last one");
    press(" ");
    expect(await screen.findByText("All done.")).toBeTruthy();
  });
});

describe("Done toast and Undo, through the shell", () => {
  async function mountShell(
    settings = defaultSettings(),
    notes: Note[] = NOTES(),
  ) {
    for (const [prop, value] of [
      ["offsetHeight", 600],
      ["offsetWidth", 400],
    ] as const) {
      Object.defineProperty(HTMLElement.prototype, prop, {
        configurable: true,
        get(this: HTMLElement) {
          return this.classList.contains("shell-list-scroll") ? value : 0;
        },
      });
    }
    const fake = makeShellFake(notes, settings);
    render(<MainRootV2 host={fake.host} />);
    await waitFor(() => {
      expect(screen.getByRole("listbox", { name: "Notes" })).toBeTruthy();
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "g" });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "a" });
    await screen.findByLabelText("Action items");
    await waitFor(() => {
      expect(document.activeElement).toBe(list());
    });
    return fake;
  }
  const mur = () =>
    document
      .querySelector(".shell-companion [data-state]")
      ?.getAttribute("data-state");

  it("a jump to an action's lines is used up: a second click on the same action jumps again", async () => {
    const lines = ["Create deck:", "intro", "body"];
    const deck = note(1, "Deck", "intro\nCreate deck:\nintro\nbody", {
      meta: {
        actions: [
          { id: "a1", text: "Create deck:", done: false, order: 0, lines },
        ],
      },
    });
    await mountShell(defaultSettings(), [deck]);
    const flash = () => document.querySelector(".shell-line-flash");
    const rail = screen.getByRole("navigation", { name: "Main" });
    const open = () => {
      fireEvent.doubleClick(within(list()).getByText("Create deck:"));
    };
    for (let i = 0; i < 2; i++) {
      open();
      await waitFor(() => {
        expect(flash()).not.toBeNull();
      });
      await waitFor(
        () => {
          expect(flash()).toBeNull();
        },
        { timeout: 3000 },
      );
      fireEvent.click(within(rail).getByRole("button", { name: "Actions" }));
      await screen.findByLabelText("Action items");
    }
  });

  it("Done says so with Undo, Mur is happy, and Undo brings the item back", async () => {
    const fake = await mountShell();
    press(" ");
    expect(await screen.findByText("Done: 'Book the dentist'.")).toBeTruthy();
    expect(mur()).toBe("happy");
    await waitFor(() => {
      expect(screen.queryByText("Book the dentist")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo Ctrl Z" }));
    expect(await screen.findByText("Book the dentist")).toBeTruthy();
    expect(screen.getByText("Reopened 'Book the dentist'.")).toBeTruthy();
    expect(fake.of("actions.toggle")).toEqual([
      { noteId: N1, actionId: "a1", done: true },
      { noteId: N1, actionId: "a1", done: false },
    ]);
  });

  it("passes no sounds when Sounds is off, and makes one audio context when on", async () => {
    const made = vi.fn();
    vi.stubGlobal("AudioContext", made);
    try {
      const fake = await mountShell({ ...defaultSettings(), sounds: false });
      press(" ");
      await waitFor(() => {
        expect(fake.of("actions.toggle")).toHaveLength(1);
      });
      expect(made).not.toHaveBeenCalled();
      cleanup();

      const on = await mountShell();
      press(" ");
      await waitFor(() => {
        expect(on.of("actions.toggle")).toHaveLength(1);
      });
      expect(made).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("Mod+Z does the same", async () => {
    const fake = await mountShell();
    press(" ");
    await screen.findByText("Done: 'Book the dentist'.");
    await waitFor(() => {
      expect(screen.queryByText("Book the dentist")).toBeNull();
    });
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "z",
      ctrlKey: true,
    });
    expect(await screen.findByText("Book the dentist")).toBeTruthy();
    expect(screen.getByText("Reopened 'Book the dentist'.")).toBeTruthy();
    expect(fake.of("actions.toggle")).toHaveLength(2);
  });

  it("pressing / in Actions focuses its filter instead of kicking back to Inbox", async () => {
    await mountShell();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "/" });
    const actionsRail = within(
      screen.getByRole("navigation", { name: "Main" }),
    ).getByRole("button", { name: "Actions" });
    expect(actionsRail.getAttribute("aria-current")).toBe("page");
    expect(document.activeElement).toBe(
      screen.getByLabelText("Filter action items"),
    );
    // Even with the filter put away and focus on the body, / brings it back.
    fireEvent.keyDown(screen.getByLabelText("Filter action items"), {
      key: "Escape",
    });
    expect(screen.queryByLabelText("Filter action items")).toBeNull();
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: "/" });
    expect(actionsRail.getAttribute("aria-current")).toBe("page");
    expect(document.activeElement).toBe(
      screen.getByLabelText("Filter action items"),
    );
  });
});

describe("the filter", () => {
  it("/ focuses it from the list; it matches the action or its note", async () => {
    mount();
    await screen.findByText("Buy milk");
    press("/");
    const filter = screen.getByLabelText("Filter action items");
    expect(document.activeElement).toBe(filter);
    fireEvent.change(filter, { target: { value: "ideas" } });
    expect(screen.getByText("Write the blog post")).toBeTruthy();
    expect(screen.queryByText("Buy milk")).toBeNull();
    fireEvent.change(filter, { target: { value: "milk" } });
    expect(screen.getByText("Buy milk")).toBeTruthy();
    expect(screen.queryByText("Call the plumber")).toBeNull();
  });

  it("a space or D typed in the filter does nothing to the list", async () => {
    const { fake } = mount();
    await screen.findByText("Buy milk");
    press("/");
    const filter = screen.getByLabelText("Filter action items");
    filter.focus();
    fireEvent.keyDown(filter, { key: " " });
    fireEvent.keyDown(filter, { key: "d" });
    fireEvent.keyDown(filter, { key: "Enter" });
    expect(fake.of("actions.toggle")).toHaveLength(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("↓ or Enter hands the keyboard to the list; Esc clears it, puts it away and does too", async () => {
    mount();
    await screen.findByText("Buy milk");
    press("/");
    const filter = screen.getByLabelText("Filter action items");
    filter.focus();
    fireEvent.change(filter, { target: { value: "plumber" } });
    fireEvent.keyDown(filter, { key: "ArrowDown" });
    expect(document.activeElement).toBe(list());
    filter.focus();
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(screen.queryByLabelText("Filter action items")).toBeNull();
    expect(document.activeElement).toBe(list());
    expect(screen.getByText("Buy milk")).toBeTruthy();
  });

  it("says when nothing matches, and how to clear it", async () => {
    mount();
    await screen.findByText("Buy milk");
    press("/");
    fireEvent.change(screen.getByLabelText("Filter action items"), {
      target: { value: "zzz" },
    });
    expect(screen.getByText(/No actions match “zzz”/)).toBeTruthy();
    expect(screen.getByText("Esc clears the filter.")).toBeTruthy();
    expect(screen.queryByLabelText("Action items")).toBeNull();
  });
});

describe("states", () => {
  it("while it loads, shows rows where the actions will be", () => {
    const fake = makeShellFake([]);
    fake.on("actions.list", () => new Promise(() => {}));
    render(<ActionsView host={fake.host} onJumpToNote={() => {}} />);
    expect(screen.getByLabelText("Loading").getAttribute("aria-busy")).toBe(
      "true",
    );
  });

  it("with nothing, shows Mur and says what fills it; there is no filter to use", async () => {
    mount(EMPTY);
    expect(
      await screen.findByRole("heading", { level: 2, name: "No actions yet." }),
    ).toBeTruthy();
    expect(screen.getByText(/\+ Action on any line of a note/)).toBeTruthy();
    expect(document.querySelector(".pane-empty svg")).toBeTruthy();
    expect(screen.queryByLabelText("Filter action items")).toBeNull();
  });

  it("with everything done, Open says so and Completed holds them", async () => {
    mountNotes([NOTES()[2] as Note]);
    expect(await screen.findByText("All done.")).toBeTruthy();
    fireEvent.click(tab("Completed"));
    expect(screen.getByText("Ship the fix")).toBeTruthy();
  });

  it("when the host can't answer: the cause, the notes are safe, and Retry works", async () => {
    const fake = makeShellFake([]);
    let fail = true;
    fake.on("actions.list", () => {
      if (fail) throw new Error("store busy");
      return { groups: GROUPS, done: [] };
    });
    render(<ActionsView host={fake.host} onJumpToNote={() => {}} />);
    expect(await screen.findByText("Couldn't read your actions.")).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(
      within(alert).getByText(/They are still in your notes/),
    ).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Buy milk")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a toggle the host refuses says so and keeps the item open", async () => {
    const { fake } = mountNotes();
    fake.on("actions.toggle", () => {
      throw new Error("locked");
    });
    await screen.findByText("Book the dentist");
    press(" ");
    expect(await screen.findByText("Couldn't read your actions.")).toBeTruthy();
    expect(screen.getByText(/may be out of date/)).toBeTruthy();
    await waitFor(() => {
      expect(
        within(row("Book the dentist"))
          .getByRole("checkbox")
          .getAttribute("aria-checked"),
      ).toBe("false");
    });
    expect(row("Book the dentist")).toBeTruthy();
  });
});

describe("AUDIT-31: keys, reorder focus tracking and request guards", () => {
  it("keys rows by noteId:actionId so two notes with 'a0' never collide", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mount({
        ...EMPTY,
        dueSoon: [
          { ...item("a0", "Task from note 1", "First Note"), noteId: "note-1" },
          {
            ...item("a0", "Task from note 2", "Second Note"),
            noteId: "note-2",
          },
        ],
      });
      await screen.findByText("Task from note 1");
      expect(screen.getByText("Task from note 2")).toBeTruthy();
      expect(
        errSpy.mock.calls.some((args) => String(args[0]).includes("same key")),
      ).toBe(false);
      expect(cursor()).toBe("Task from note 1");
      press("ArrowDown");
      expect(cursor()).toBe("Task from note 2");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("tracks cursor by (noteId, actionId) across Alt+ArrowDown/Up reorders", async () => {
    const fake = makeShellFake([]);
    let current: Groups = {
      ...EMPTY,
      undated: [
        { ...item("a0", "First task", "Plan"), noteId: "note-1", order: 0 },
        { ...item("a1", "Second task", "Plan"), noteId: "note-1", order: 1 },
      ],
    };
    fake.on("actions.list", () => ({ groups: current, done: [] }));
    fake.on(
      "actions.reorder",
      (r: { actionId: string; direction: "up" | "down" }) => {
        const listNow = [...current.undated];
        const idx = listNow.findIndex((i) => i.id === r.actionId);
        const swap = r.direction === "down" ? idx + 1 : idx - 1;
        const moved = listNow[idx];
        const other = listNow[swap];
        if (moved && other) {
          listNow[idx] = other;
          listNow[swap] = moved;
        }
        current = { ...current, undated: listNow };
        return {};
      },
    );

    render(<ActionsView host={fake.host} onJumpToNote={() => {}} />);
    await screen.findByText("First task");
    expect(cursor()).toBe("First task");

    press("ArrowDown", { altKey: true });
    await waitFor(() => {
      expect(rowTexts()).toEqual(["Second task", "First task"]);
    });
    expect(cursor()).toBe("First task");

    press("ArrowUp", { altKey: true });
    await waitFor(() => {
      expect(rowTexts()).toEqual(["First task", "Second task"]);
    });
    expect(cursor()).toBe("First task");
  });

  it("drops stale out-of-order actions.list responses and dedupes mount fetch in StrictMode", async () => {
    const fake = makeShellFake([]);
    let resolveFirst!: (v: { groups: Groups; done: ActionItem[] }) => void;
    let calls = 0;
    fake.on("actions.list", () => {
      calls += 1;
      if (calls === 1) {
        return new Promise<{ groups: Groups; done: ActionItem[] }>((res) => {
          resolveFirst = res;
        });
      }
      return {
        groups: {
          ...EMPTY,
          undated: [item("a9", "Fresh action", "Fresh note")],
        },
        done: [],
      };
    });

    const { unmount } = render(
      <StrictMode>
        <ActionsView host={fake.host} onJumpToNote={() => {}} />
      </StrictMode>,
    );

    // StrictMode remount must not fire a duplicate initial actions.list.
    expect(fake.of("actions.list")).toHaveLength(1);
    await waitFor(() => {
      expect(calls).toBe(1);
    });

    // A note change triggers a second, faster fetch.
    act(() => {
      fake.emitNote({ noteId: "n-a9", rev: 2, change: "updated" });
    });
    expect(await screen.findByText("Fresh action")).toBeTruthy();
    expect(calls).toBe(2);

    // Late resolution of request #1 must NOT overwrite fresh data.
    await act(async () => {
      resolveFirst({ groups: GROUPS, done: [] });
      await Promise.resolve();
    });
    expect(screen.getByText("Fresh action")).toBeTruthy();
    expect(screen.queryByText("Buy milk")).toBeNull();

    unmount();
  });

  it("focuses the list on mount without stealing focus from an active filter interaction", async () => {
    mount();
    await screen.findByText("Buy milk");
    // Focus moves in an effect, which can land just after the rows render.
    await waitFor(() => {
      expect(document.activeElement).toBe(list());
    });
    cleanup();

    // If the user focuses the filter before actions.list resolves, keep focus in the filter.
    const fake = makeShellFake([]);
    let resolveLoad:
      ((v: { groups: Groups; done: ActionItem[] }) => void) | undefined;
    fake.on(
      "actions.list",
      () =>
        new Promise<{ groups: Groups; done: ActionItem[] }>((res) => {
          resolveLoad = res;
        }),
    );
    render(<ActionsView host={fake.host} onJumpToNote={() => {}} />);
    fireEvent.keyDown(document.body, { key: "/" });
    const filter = screen.getByLabelText("Filter action items");
    filter.focus();
    expect(document.activeElement).toBe(filter);

    await waitFor(() => {
      expect(resolveLoad).toBeDefined();
    });
    await act(async () => {
      resolveLoad?.({ groups: GROUPS, done: [] });
      await Promise.resolve();
    });
    await screen.findByText("Buy milk");
    expect(document.activeElement).toBe(filter);
  });
});

describe("a new day", () => {
  const lists = (fake: ReturnType<typeof mount>["fake"]) =>
    fake.of("actions.list").length;

  it("lists again once the local day turns, so yesterday's Due soon can become Overdue", async () => {
    // Re-install the clock with intervals faked too (beforeEach fakes Date only).
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(2026, 11, 8, 23, 58));
    const { fake } = mount();
    await act(async () => {});
    const before = lists(fake);
    expect(before).toBeGreaterThan(0);

    // Still the 8th: nothing to do.
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(lists(fake)).toBe(before);

    vi.setSystemTime(new Date(2026, 11, 9, 0, 0, 30));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(lists(fake)).toBe(before + 1);
  });

  it("a new day pulls tomorrow's action into Focus", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date(2026, 11, 8, 23, 58));
    mountNotes();
    await screen.findByText("Draft the email");
    const inFocus = () =>
      within(screen.getByRole("region", { name: "Focus" })).queryByText(
        "Draft the email",
      );
    expect(inFocus()).toBeNull();
    vi.setSystemTime(new Date(2026, 11, 9, 0, 0, 30));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => {
      expect(inFocus()).toBeTruthy();
    });
  });

  it("lists again when Spark comes to the front on a later day, not on the same day", async () => {
    const { fake } = mount();
    await act(async () => {});
    const before = lists(fake);

    fireEvent.focus(window);
    expect(lists(fake)).toBe(before);

    vi.setSystemTime(new Date(2026, 11, 9, 8));
    fireEvent.focus(window);
    expect(lists(fake)).toBe(before + 1);
  });
});
