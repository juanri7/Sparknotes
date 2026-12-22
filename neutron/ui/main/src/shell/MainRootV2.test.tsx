// @vitest-environment jsdom
/**
 * The rebuilt shell, driven with the keyboard through a fake `ShellHost`:
 * rail, list, search, reader, settings frame and Esc; then Settings →
 * Appearance end to end (the patch it writes, the attributes it applies, the
 * stale-rev retry). The full keyboard-only walk is `Walkthrough.test.tsx`.
 */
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
import { CommandError, type Note } from "@neutron/contracts";
import { COLORS } from "@neutron/ui-companion";
import { editorOf, markdownOf, typeMarkdown } from "../editor/testing.js";
import { dateSlot, dayHeader } from "./format.js";
import { TOAST_ACTION_MS } from "./chrome.js";
import { MainRootV2 } from "./MainRootV2.js";
import {
  defaultSettings,
  makeShellFake,
  note,
  type ShellFake,
} from "./testHost.js";

const FIRST = note(1, "First", "alpha body", { tags: ["a"] });
const SECOND = note(2, "Second", "beta body");
const THIRD = note(3, "Third", "gamma body");

beforeEach(() => {
  // jsdom has no layout: nothing can scroll into view.
  Element.prototype.scrollIntoView = () => {};
  // jsdom has no layout: the virtualizer measures its scroll element through
  // offsetHeight/offsetWidth. Rows report 0, so it falls back to the estimates.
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
});

afterEach(() => {
  cleanup();
  for (const attr of [
    "data-text-step",
    "data-density",
    "data-theme",
    "data-skin",
    "data-motion",
  ]) {
    document.documentElement.removeAttribute(attr);
  }
  document.documentElement.style.removeProperty("--accent");
  document.documentElement.style.removeProperty("--accent-ink");
});

const press = (
  key: string,
  init: KeyboardEventInit = {},
  target: Element = document.activeElement ?? document.body,
) => fireEvent.keyDown(target, { key, ...init });
const mod = { ctrlKey: true };
const html = () => document.documentElement.dataset;
const rail = (name: string) =>
  within(screen.getByRole("navigation", { name: "Main" })).getByRole("button", {
    name,
  });

async function mount(fake: ShellFake = makeShellFake([FIRST, SECOND, THIRD])) {
  render(<MainRootV2 host={fake.host} />);
  await waitFor(() => {
    expect(
      screen.queryByRole("listbox") ?? screen.queryByText("Nothing here yet."),
    ).toBeTruthy();
  });
  return fake;
}

const listbox = () => screen.getByRole("listbox", { name: "Notes" });
const selected = () =>
  screen
    .getAllByRole("option")
    .find((o) => o.getAttribute("aria-selected") === "true");
const footer = () => document.querySelector(".shell-footer")?.textContent ?? "";

describe("the frame", () => {
  it("shows the rail, the live count and the position, which agree", async () => {
    await mount();
    for (const name of ["Inbox", "Actions", "Settings"]) {
      expect(rail(name)).toBeTruthy();
    }
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
    expect(rail("Settings").getAttribute("aria-current")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 1, name: "Inbox" }),
    ).toBeTruthy();
    expect(screen.getByRole("status", { name: "3 notes" }).textContent).toBe(
      "3",
    );
    expect(footer()).toContain("1 / 3");
    expect(footer()).toContain("Stored on this computer");
    // Newest first, the first one selected, and the keyboard is on the list.
    expect(selected()?.textContent).toContain("Third");
    expect(document.activeElement).toBe(listbox());
  });

  it("a dot on Settings says an update is waiting, until Later", async () => {
    const fake = makeShellFake([FIRST]);
    const available = {
      state: "available",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      busyLeaseCount: 0,
      enrichBusy: false,
      rollbackAvailable: false,
    };
    fake.on("update.status", () => available);
    fake.on("update.defer", () => available);
    await mount(fake);
    const dotted = await waitFor(() => rail("Settings update available"));
    fireEvent.click(dotted);
    fireEvent.click(await screen.findByRole("button", { name: "Later" }));
    await waitFor(() => {
      expect(rail("Settings")).toBeTruthy();
    });
  });

  it("a downloaded update keeps the dot until Spark restarts", async () => {
    const fake = makeShellFake([FIRST]);
    fake.on("update.status", () => ({
      state: "staged",
      currentVersion: "0.1.0",
      stagedVersion: "0.2.0",
      busyLeaseCount: 0,
      enrichBusy: false,
      rollbackAvailable: false,
    }));
    await mount(fake);
    await waitFor(() => rail("Settings update available"));
  });

  it("Open Spark brings the shell back to the Inbox", async () => {
    const fake = await mount();
    fireEvent.click(rail("Actions"));
    await waitFor(() => {
      expect(rail("Actions").getAttribute("aria-current")).toBe("page");
    });
    act(() => {
      fake.emitMainToggled(false);
    });
    expect(rail("Actions").getAttribute("aria-current")).toBe("page");
    act(() => {
      fake.emitMainToggled(true);
    });
    await waitFor(() => {
      expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
      expect(document.activeElement).toBe(listbox());
    });
  });

  it("New capture asks the host, and says so when it cannot", async () => {
    const fake = await mount();
    fireEvent.click(screen.getByRole("button", { name: /New capture/ }));
    await waitFor(() => {
      expect(fake.of("capture.summon")).toHaveLength(1);
    });
    expect(screen.queryByText(/Couldn't open the capture window/)).toBeNull();

    fake.failCapture();
    fireEvent.click(screen.getByRole("button", { name: /New capture/ }));
    await screen.findByText("Couldn't open the capture window.");
  });

  it("shows the bound hotkey on the button", async () => {
    const settings = defaultSettings();
    settings.hotkeys = [
      { id: "capture", action: "capture.quick", keys: "Ctrl+Shift+K" },
    ];
    await mount(makeShellFake([FIRST], settings));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /New capture/ }).textContent,
      ).toContain("Ctrl Shift K");
    });
  });

  it("the rail's Mur wears the saved look", async () => {
    const settings = defaultSettings();
    settings.murLook = { head: "tomatoStem" };
    settings.prestige = 1;
    await mount(makeShellFake([FIRST], settings));
    await waitFor(() => {
      const rail = document.querySelector(".shell-companion");
      expect(rail?.querySelector('[data-item="tomatoStem"]')).toBeTruthy();
      expect(rail?.querySelector("[data-pip]")).toBeTruthy();
    });
  });

  it("the empty Inbox's Mur wears the saved look too", async () => {
    const settings = defaultSettings();
    settings.murLook = { head: "tomatoStem" };
    settings.prestige = 1;
    await mount(makeShellFake([], settings));
    await waitFor(() => {
      const empty = document.querySelector(".shell-empty");
      expect(empty?.querySelector('[data-item="tomatoStem"]')).toBeTruthy();
      expect(empty?.querySelector("[data-medal]")).toBeTruthy();
    });
  });

  it("the accent follows Mur's colour", async () => {
    const accent = () =>
      document.documentElement.style.getPropertyValue("--accent");
    const settings = defaultSettings();
    settings.murLook = { color: "ocean" };
    const fake = await mount(makeShellFake([FIRST], settings));
    await waitFor(() => {
      expect(accent()).toBe(COLORS["ocean"]?.body);
    });
    // A finish never changes it; red hands the accent back to gallery.css.
    fake.settings = {
      ...fake.settings,
      rev: 8,
      murLook: { color: "red", finish: "watermelon" },
    };
    fake.emitSettings(8);
    await waitFor(() => {
      expect(accent()).toBe("");
    });
  });

  it("a stored Tally still draws Mur, so the accent is Mur's colour", async () => {
    const settings = defaultSettings();
    settings.companion = "tally";
    settings.murLook = { color: "ocean" };
    await mount(makeShellFake([FIRST], settings));
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
        COLORS["ocean"]?.body,
      );
    });
  });

  it("the rail's Mur opens the Companion", async () => {
    await mount();
    fireEvent.click(rail("Companion"));
    expect(
      screen.getByRole("heading", { level: 1, name: "Companion" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Mur" }).getAttribute("aria-selected"),
    ).toBe("true");
    expect(rail("Companion").getAttribute("aria-current")).toBe("page");
    expect(footer()).toContain("2Collection");
  });

  it("G then M opens the Companion", async () => {
    await mount();
    press("g");
    press("m");
    expect(
      screen.getByRole("heading", { level: 1, name: "Companion" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Mur" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("a Mac offers Share too: the button and its C hint", async () => {
    const fake = makeShellFake([FIRST]);
    fake.host = {
      ...fake.host,
      platform: {
        ...fake.host.platform,
        os: "macos",
        modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
      },
    };
    await mount(fake);
    fireEvent.click(rail("Companion"));
    await waitFor(() => {
      expect(footer()).toContain("CShare");
    });
    expect(screen.getByRole("button", { name: /Share/ })).toBeTruthy();
  });

  it("the Companion's footer follows its tab, and it reopens on Mur", async () => {
    const fake = makeShellFake([FIRST]);
    fake.on("capture.stats", () => ({
      lifetimeCaptures: 0,
      notes: 18,
      actionsDone: 0,
    }));
    await mount(fake);
    fireEvent.click(rail("Companion"));
    await waitFor(() => {
      expect(footer()).toContain("Level 4 / 10");
    });
    expect(footer()).toContain("CShare");
    press("2");
    expect(footer()).toContain("1Mur");
    expect(footer()).toContain("Editions");
    fireEvent.click(rail("Inbox"));
    fireEvent.click(rail("Companion"));
    expect(
      screen.getByRole("tab", { name: "Mur" }).getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("what a save unlocks", () => {
  /** A host whose point count the test moves: one point a note. */
  function withPoints(notes: number, prestige = 0) {
    const settings = defaultSettings();
    settings.prestige = prestige;
    const fake = makeShellFake([FIRST], settings);
    const count = { notes };
    fake.on("capture.stats", () => ({
      lifetimeCaptures: 0,
      notes: count.notes,
      actionsDone: 0,
    }));
    const save = async (notes: number) => {
      count.notes = notes;
      await act(() => {
        fake.emitNote({ noteId: FIRST.id, rev: 2, change: "updated" });
        return Promise.resolve();
      });
    };
    return { fake, save };
  }
  const cards = () => document.querySelectorAll(".cp-unlock");

  it("a save that unlocks a reward shows the card", async () => {
    const { fake, save } = withPoints(23);
    await mount(fake);
    // Points earned before this window opened get no card.
    expect(cards()).toHaveLength(0);
    await save(28);
    const card = await screen.findByText("Level 5 unlocked");
    expect(card.closest("[role=status]")?.textContent).toContain(
      "Tomato pincushion",
    );
    fireEvent.click(screen.getByRole("button", { name: "Wear it" }));
    await waitFor(() => {
      expect(fake.of("settings.update")).toContainEqual({
        rev: 3,
        patch: { murLook: { head: "pincushion" } },
      });
    });
    expect(cards()).toHaveLength(0);
  });

  it("Wear it writes nothing while settings haven't been read", async () => {
    const { fake, save } = withPoints(23);
    // The read never lands: the page has no settings.
    fake.holdSettings();
    await mount(fake);
    await save(28);
    await screen.findByText("Level 5 unlocked");
    fireEvent.click(screen.getByRole("button", { name: "Wear it" }));
    await act(() => Promise.resolve());
    expect(fake.of("settings.update")).toEqual([]);
    expect(cards()).toHaveLength(0);
  });

  it("the card's buttons leave focus somewhere, never on <body>", async () => {
    const { fake, save } = withPoints(23);
    await mount(fake);
    await save(28);
    await screen.findByText("Level 5 unlocked");
    screen.getByRole("button", { name: "Wear it" }).focus();
    fireEvent.click(screen.getByRole("button", { name: "Wear it" }));
    expect(cards()).toHaveLength(0);
    expect(document.activeElement).toBe(rail("Companion"));
  });

  it("a save that crosses two levels shows one card, for the higher, and offers the next Edition", async () => {
    const { fake, save } = withPoints(80);
    await mount(fake);
    await save(100);
    await screen.findByText("Level 10 unlocked");
    expect(cards()).toHaveLength(1);
    expect(screen.queryByText("Level 9 unlocked")).toBeNull();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edition II…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(cards()).toHaveLength(0);
  });

  it("95 to 100 shows Level 10 with Edition II…", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    await screen.findByText("Level 10 unlocked");
    expect(screen.getByRole("button", { name: "Edition II…" })).toBeTruthy();
  });

  it("the first count, and a count after a failed one, only set the baseline", async () => {
    const fake = makeShellFake([FIRST]);
    let fail = true;
    fake.on("capture.stats", () => {
      if (fail) throw new Error("no stats");
      return { lifetimeCaptures: 0, notes: 28, actionsDone: 0 };
    });
    await mount(fake);
    fireEvent.click(rail("Companion"));
    fail = false;
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(footer()).toContain("Level 5 / 10");
    });
    expect(cards()).toHaveLength(0);
  });

  it("Start saves one Edition, once, then closes with a toast", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    fireEvent.click(await screen.findByRole("button", { name: "Edition II…" }));
    const go = screen.getByRole("button", { name: "Start Edition II" });
    fireEvent.click(go);
    fireEvent.click(go);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(
      fake
        .of("settings.update")
        .filter((r) => "prestige" in (r as { patch: object }).patch),
    ).toEqual([{ rev: 3, patch: { prestige: 1 } }]);
    expect(screen.getByText("Edition II. Focus Mode starts now.")).toBeTruthy();
  });

  it("Esc on a dialog opened from the card puts focus back in the app", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    const edition = await screen.findByRole("button", { name: "Edition II…" });
    edition.focus();
    fireEvent.click(edition);
    const go = screen.getByRole("button", { name: "Start Edition II" });
    expect(document.activeElement).toBe(go);
    fireEvent.keyDown(go, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(rail("Companion"));
  });

  it("a Start from the Collection foot leaves focus on the page", async () => {
    const { fake } = withPoints(100);
    await mount(fake);
    fireEvent.click(rail("Companion"));
    fireEvent.click(await screen.findByRole("tab", { name: /Collection/ }));
    const foot = document.querySelector(".cp-ed-foot") as HTMLElement;
    const opener = await within(foot).findByRole("button", {
      name: "Start Edition II",
    });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Start Edition II",
      }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(document.querySelector(".cp"));
  });

  it("the dialog doesn't come back by itself after points drop and rise again", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    fireEvent.click(await screen.findByRole("button", { name: "Edition II…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    // Ready goes away (the host moved on, or notes were deleted)...
    await save(50);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    // ...and comes back: the card may show, the modal must not.
    await save(100);
    await screen.findByText("Level 10 unlocked");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a refused Start says it in plain words, with the host's reason behind Details", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    fireEvent.click(await screen.findByRole("button", { name: "Edition II…" }));
    fake.failNextUpdate(
      new CommandError({
        class: "io_failed",
        op: "settings.io",
        message: "prestige never goes down (2 saved, 1 asked)",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Edition II" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Couldn't start Edition II.");
    expect(alert.textContent).not.toContain("[io_failed]");
    expect(alert.textContent.toLowerCase()).not.toContain("prestige");
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("a refused Start shows the host's message in the dialog and nothing crashes", async () => {
    const { fake, save } = withPoints(95);
    await mount(fake);
    await save(100);
    fireEvent.click(await screen.findByRole("button", { name: "Edition II…" }));
    fake.failNextUpdate(new Error("A newer build is already on Edition III."));
    fireEvent.click(screen.getByRole("button", { name: "Start Edition II" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "A newer build is already on Edition III.",
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    // The dialog says so; no second message behind it.
    expect(screen.queryByText("Couldn't save that setting.")).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "Start Edition II",
      }).disabled,
    ).toBe(false);
  });
});

describe("the list", () => {
  it("↑/↓ move the selection at once; Home and End jump", async () => {
    await mount();
    press("ArrowDown");
    expect(selected()?.textContent).toContain("Second");
    expect(footer()).toContain("2 / 3");
    press("ArrowDown");
    press("ArrowDown"); // stops at the last note
    expect(selected()?.textContent).toContain("First");
    expect(footer()).toContain("3 / 3");
    press("Home");
    expect(selected()?.textContent).toContain("Third");
    press("End");
    expect(selected()?.textContent).toContain("First");
    press("ArrowUp");
    expect(selected()?.textContent).toContain("Second");
  });

  it("↑/↓ step from row to row over the day headers (F1)", async () => {
    const now = new Date().toISOString();
    const third = note(3, "Third", "gamma body", {
      createdAt: now,
      updatedAt: now,
    });
    const second = note(2, "Second", "beta body", {
      createdAt: "2020-01-02T12:00:00.000Z",
    });
    const first = note(1, "First", "alpha body", {
      createdAt: "2020-01-01T12:00:00.000Z",
    });
    await mount(makeShellFake([first, second, third]));
    const heads = [...document.querySelectorAll(".shell-day")];
    expect(
      heads.map((h) => h.querySelector(".shell-day-label")?.textContent),
    ).toEqual([
      "Today",
      dayHeader(second.createdAt),
      dayHeader(first.createdAt),
    ]);
    press("ArrowDown");
    expect(listbox().getAttribute("aria-activedescendant")).toBe(
      `shell-note-${second.id}`,
    );
    expect(footer()).toContain("2 / 3");
    press("ArrowDown");
    expect(selected()?.textContent).toContain("First");
    press("ArrowUp");
    press("ArrowUp");
    expect(selected()?.textContent).toContain("Third");
  });

  describe("collapsible day groups", () => {
    // Third today, Second and First each on a day of their own.
    const now = new Date().toISOString();
    const third = note(3, "Third", "gamma body", {
      createdAt: now,
      updatedAt: now,
    });
    const second = note(2, "Second", "beta body", {
      createdAt: "2020-01-02T12:00:00.000Z",
    });
    const first = note(1, "First", "alpha body", {
      createdAt: "2020-01-01T12:00:00.000Z",
    });
    const mountDays = () =>
      mount(makeShellFake([first, second, third], defaultSettings()));
    const head = (n: Note) =>
      [...document.querySelectorAll<HTMLElement>(".shell-day")].find((d) =>
        d.textContent.includes(dayHeader(n.createdAt)),
      ) as HTMLElement;
    const titles = () =>
      screen.getAllByRole("option").map((o) => o.textContent);

    it("clicking a day header hides that day's notes, and a second click shows them again", async () => {
      await mountDays();
      fireEvent.click(head(second));
      expect(titles()).toHaveLength(2);
      expect(screen.queryByRole("option", { name: /Second/ })).toBeNull();
      // The header stays, with its full count; the selection stays put.
      expect(head(second).querySelector(".shell-day-count")?.textContent).toBe(
        "1",
      );
      expect(selected()?.textContent).toContain("Third");
      fireEvent.click(head(second));
      expect(titles()).toHaveLength(3);
    });

    it("← collapses the selected note's day and selects the next visible note", async () => {
      await mountDays();
      press("ArrowDown");
      expect(selected()?.textContent).toContain("Second");
      press("ArrowLeft");
      expect(screen.queryByRole("option", { name: /Second/ })).toBeNull();
      expect(selected()?.textContent).toContain("First");
      // The last day has nothing after it: the previous visible note takes the selection.
      press("ArrowLeft");
      expect(titles()).toHaveLength(1);
      expect(selected()?.textContent).toContain("Third");
      // Folding the only visible day leaves nothing selected, and nothing re-opens.
      press("ArrowLeft");
      expect(screen.queryAllByRole("option")).toHaveLength(0);
      expect(head(third)).toBeTruthy();
    });

    it("↑/↓ and Home/End skip the hidden rows", async () => {
      await mountDays();
      fireEvent.click(head(second));
      press("ArrowDown");
      expect(selected()?.textContent).toContain("First");
      press("ArrowUp");
      expect(selected()?.textContent).toContain("Third");
      press("End");
      expect(selected()?.textContent).toContain("First");
      fireEvent.click(head(first));
      expect(selected()?.textContent).toContain("Third");
      press("End");
      expect(selected()?.textContent).toContain("Third");
    });

    it("→ on the note after a collapsed day expands it; anywhere else it does nothing", async () => {
      await mountDays();
      press("ArrowRight");
      expect(titles()).toHaveLength(3);
      press("ArrowDown");
      press("ArrowLeft"); // folds Second's day; First is selected
      expect(titles()).toHaveLength(2);
      press("ArrowRight");
      expect(titles()).toHaveLength(3);
      expect(selected()?.textContent).toContain("First");
    });

    it("a capture into a folded Today opens that day", async () => {
      const fake = await mountDays();
      fireEvent.click(head(third));
      expect(titles()).toHaveLength(2);
      let made = "";
      await act(async () => {
        made = (await fake.host.invoke("note.create", { body: "fresh" })).id;
      });
      await waitFor(() => {
        expect(titles()).toHaveLength(4);
      });
      expect(document.getElementById(`shell-note-${made}`)).toBeTruthy();
      expect(screen.getByRole("option", { name: /Third/ })).toBeTruthy();
    });

    it("selecting a note in a collapsed day expands it", async () => {
      const fake = makeShellFake([first, second, third], defaultSettings());
      fake.on("actions.list", () => ({
        groups: {
          overdue: [],
          dueSoon: [],
          later: [],
          undated: [
            {
              id: "a-first",
              noteId: first.id,
              noteTitle: "First",
              text: "Do the first thing",
              done: false,
              order: 0,
              createdAt: "2026-12-01",
            },
          ],
        },
        done: [],
      }));
      await mount(fake);
      fireEvent.click(head(first));
      expect(titles()).toHaveLength(2);
      press("g");
      press("a");
      fireEvent.doubleClick(await screen.findByTitle("From First"));
      await waitFor(() => {
        expect(titles()).toHaveLength(3);
      });
      expect(selected()?.textContent).toContain("First");
    });

    it("search results ignore collapse, and ←/→ leave them be", async () => {
      await mountDays();
      fireEvent.click(head(first));
      expect(titles()).toHaveLength(2);
      const field = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Search notes",
      });
      fireEvent.change(field, { target: { value: "alpha" } });
      await waitFor(() => {
        expect(titles()).toHaveLength(1);
        expect(selected()?.textContent).toContain("First");
      });
      expect(document.querySelectorAll(".shell-day")).toHaveLength(0);
      press("ArrowLeft", {}, listbox());
      press("ArrowRight", {}, listbox());
      expect(titles()).toHaveLength(1);
      expect(selected()?.textContent).toContain("First");
    });
    describe("a search and a folded day", () => {
      // First and Second both match "alpha"; the results open on First.
      const twin = note(2, "Second", "alpha beta", {
        createdAt: second.createdAt,
      });
      const searchAlpha = async () => {
        await mount(makeShellFake([first, twin, third], defaultSettings()));
        fireEvent.click(head(first));
        expect(titles()).toHaveLength(2);
        fireEvent.change(
          screen.getByRole<HTMLInputElement>("textbox", {
            name: "Search notes",
          }),
          { target: { value: "alpha" } },
        );
        await waitFor(() => {
          expect(titles()).toHaveLength(2);
          expect(selected()?.textContent).toContain("First");
        });
      };
      const clearSearch = async () => {
        fireEvent.change(
          screen.getByRole<HTMLInputElement>("textbox", {
            name: "Search notes",
          }),
          { target: { value: "" } },
        );
        await waitFor(() => {
          expect(document.querySelectorAll(".shell-day").length).toBe(3);
        });
      };

      it("clearing the search leaves the day folded when the selection is outside it", async () => {
        await searchAlpha();
        press("ArrowDown", {}, listbox()); // on Second, no pick of First
        expect(selected()?.textContent).toContain("Second");
        await clearSearch();
        expect(selected()?.textContent).toContain("Second");
        expect(titles()).toHaveLength(2);
        expect(screen.queryByRole("option", { name: /First/ })).toBeNull();
      });

      it("a note you leave the search on opens its day", async () => {
        await searchAlpha();
        await clearSearch();
        await waitFor(() => {
          expect(titles()).toHaveLength(3);
        });
        expect(selected()?.textContent).toContain("First");
      });
    });
  });

  it("the reader follows the selection", async () => {
    await mount();
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Third",
      );
    });
    press("ArrowDown");
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Second",
      );
    });
  });

  it("only the selected row shows its tags", async () => {
    await mount();
    expect(screen.queryByText("#a")).toBeNull();
    press("End");
    // The tag shows in the row and in the reader.
    expect(within(selected() as HTMLElement).getByText("#a")).toBeTruthy();
  });

  it("Enter opens the note in the editor; Esc goes back to the list", async () => {
    await mount();
    await waitFor(() => {
      expect(screen.getByLabelText("Note title")).toBeTruthy();
    });
    press("Enter");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    press("Escape");
    await waitFor(() => {
      expect(document.activeElement).toBe(listbox());
    });
  });

  it("Mod+1 and Mod+2 move between the list and the editor", async () => {
    await mount();
    await waitFor(() => {
      expect(screen.getByLabelText("Note title")).toBeTruthy();
    });
    press("2", mod);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    press("1", mod);
    await waitFor(() => {
      expect(document.activeElement).toBe(listbox());
    });
  });
});

describe("search", () => {
  it("/ focuses the field; typing filters; Esc clears and returns to the list", async () => {
    await mount();
    press("/");
    const field = screen.getByRole("textbox", { name: "Search notes" });
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: "beta" } });
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });
    expect(screen.getByRole("status", { name: "1 note" }).textContent).toBe(
      "1",
    );

    press("Escape");
    expect((field as HTMLInputElement).value).toBe("");
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
    expect(document.activeElement).toBe(listbox());
  });

  it("results keep their relevance order and show no day headers", async () => {
    const now = new Date().toISOString();
    const third = note(3, "Third", "gamma body", {
      createdAt: now,
      updatedAt: now,
    });
    await mount(makeShellFake([FIRST, SECOND, third]));
    expect(document.querySelectorAll(".shell-day")).not.toHaveLength(0);
    fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), {
      target: { value: "body" },
    });
    // The fake ranks hits in store order: First, Second, Third.
    await waitFor(() => {
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        expect.stringContaining("First"),
        expect.stringContaining("Second"),
        expect.stringContaining("Third"),
      ]);
    });
    expect(document.querySelectorAll(".shell-day")).toHaveLength(0);
    // Each row still shows its date.
    expect(
      screen
        .getAllByRole("option")
        .map((o) => o.querySelector(".shell-row-date")?.textContent),
    ).toEqual([dateSlot(FIRST.createdAt), dateSlot(SECOND.createdAt), "now"]);
  });

  it("typing a slash inside the field types it", async () => {
    await mount();
    const field = screen.getByRole("textbox", { name: "Search notes" });
    field.focus();
    press("/");
    expect(document.activeElement).toBe(field);
  });

  it("↓ in the field goes to the results", async () => {
    await mount();
    press("f", mod);
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "Search notes" }),
    );
    press("ArrowDown");
    expect(document.activeElement).toBe(listbox());
  });

  it("an empty result says so", async () => {
    await mount();
    fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), {
      target: { value: "zzz" },
    });
    await screen.findByText(/No notes match/);
    expect(screen.queryByRole("option")).toBeNull();
  });
});

describe("destinations and Esc", () => {
  it("G A goes to Actions; a lone A does nothing", async () => {
    await mount();
    press("a");
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");

    press("g");
    press("a");
    expect(rail("Actions").getAttribute("aria-current")).toBe("page");
    expect(
      screen.getByRole("heading", { level: 1, name: "Actions" }),
    ).toBeTruthy();
  });

  it("the rail reaches every destination by click and the active one is current", async () => {
    await mount();
    for (const name of ["Actions", "Inbox"]) {
      fireEvent.click(rail(name));
      expect(rail(name).getAttribute("aria-current")).toBe("page");
      expect(screen.getByRole("heading", { level: 1, name })).toBeTruthy();
    }
  });

  it("Mod+, opens Settings and Esc returns to where you were", async () => {
    await mount();
    press("g");
    press("a");
    press(",", mod);
    expect(rail("Settings").getAttribute("aria-current")).toBe("page");
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeTruthy();
    // The nav row has the keyboard.
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("tab", { name: "General" }),
      );
    });

    press("Escape");
    expect(rail("Actions").getAttribute("aria-current")).toBe("page");
    expect(rail("Settings").getAttribute("aria-current")).toBeNull();
  });

  it("Esc from Settings with focus on a field leaves the field first", async () => {
    await mount();
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "Colors" }));
    const field = document.createElement("input");
    screen.getByRole("tabpanel").append(field);
    field.focus();
    press("Escape");
    expect(document.activeElement).not.toBe(field);
    expect(rail("Settings").getAttribute("aria-current")).toBe("page");
    press("Escape");
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
  });

  it("Mod+2 from Settings goes back to the inbox and focuses the editor", async () => {
    await mount();
    press(",", mod);
    press("2", mod);
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
  });

  it("the settings nav: ↑/↓ move, Enter opens, one pane at a time", async () => {
    await mount();
    press(",", mod);
    const tab = (name: string) => screen.getByRole("tab", { name });
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
      "General",
      "Appearance",
      "Colors",
      "Companion",
      "Shortcuts",
      "Data and storage",
    ]);
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => {
      expect(document.activeElement).toBe(tab("General"));
    });

    press("ArrowDown");
    expect(document.activeElement).toBe(tab("Appearance"));
    // Moving does not open: General is still the pane.
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    fireEvent.click(tab("Appearance")); // Enter on a button is a click
    expect(tab("Appearance").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      "settings-tab-appearance",
    );
    expect(screen.getByRole("radiogroup", { name: "Text size" })).toBeTruthy();
    press("ArrowUp");
    press("ArrowUp"); // clamps at the first row
    expect(document.activeElement).toBe(tab("General"));
  });

  it("the existing views mount in the frame as they are", async () => {
    const fake = await mount();
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "Shortcuts" }));
    await waitFor(() => {
      expect(fake.of("autostart.status").length).toBeGreaterThan(0);
    });
  });
});

describe("the empty store", () => {
  it("shows Mur, the real hotkey and the loop, and no carry-over link", async () => {
    const fake = makeShellFake([]);
    await mount(fake);
    expect(
      screen.getByRole("heading", { level: 2, name: "Nothing here yet." }),
    ).toBeTruthy();
    expect(
      screen.getByText(/anywhere\. Your first thought lands here/),
    ).toBeTruthy();
    expect(footer()).toContain("0 notes");
    expect(footer()).toContain("Capture");
    expect(screen.queryByRole("listbox")).toBeNull();

    expect(screen.queryByRole("button", { name: /old app/ })).toBeNull();
    expect(fake.of("settings.update")).toHaveLength(0);
  });

  it("Settings > General replays onboarding from the welcome, with no companion pick", async () => {
    const fake = makeShellFake([FIRST]);
    await mount(fake);
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Show onboarding again" }),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: /Welcome/ }),
    ).toBeTruthy();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(
      (fake.of("settings.update") as { patch: object }[]).some(
        (r) => "companion" in r.patch,
      ),
    ).toBe(false);
  });
});

describe("Settings → Appearance", () => {
  async function openAppearance(fake?: ShellFake) {
    const f = await mount(fake);
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    await waitFor(() => {
      expect(html().textStep).toBe("m");
    });
    return f;
  }
  const textSize = () => screen.getByRole("radiogroup", { name: "Text size" });
  const checked = (group: HTMLElement) =>
    within(group)
      .getAllByRole("radio")
      .find((r) => r.getAttribute("aria-checked") === "true");
  const patches = (fake: ShellFake) =>
    (fake.of("settings.update") as { rev: number; patch: unknown }[]).map(
      (u) => u.patch,
    );

  it("applies the saved appearance to <html>", async () => {
    const settings = defaultSettings();
    settings.appearance = {
      textStep: 5,
      density: "compact",
      theme: "dark",
      skin: "gallery",
    };
    settings.motion = "reduced";
    await mount(makeShellFake([FIRST], settings));
    await waitFor(() => {
      expect(html().textStep).toBe("xl");
      expect(html().density).toBe("compact");
      expect(html().theme).toBe("dark");
      expect(html().skin).toBe("gallery");
      expect(html().motion).toBe("reduced");
    });
  });

  it("leaves <html> as the host painted it until settings arrive", async () => {
    html().theme = "dark";
    html().textStep = "xl";
    const fake = makeShellFake([FIRST]);
    fake.holdSettings();
    await mount(fake);
    expect(html().theme).toBe("dark");
    expect(html().textStep).toBe("xl");
  });

  it("reads STEP 3 OF 5 · M and ←/→ move one step, applying and saving each", async () => {
    const fake = await openAppearance();
    expect(screen.getByText("STEP 3 OF 5 · M")).toBeTruthy();
    expect(footer()).toContain("3 / 5");
    expect(screen.getByText("Saved automatically")).toBeTruthy();

    // Focus the control, then press ← twice, as in DF-2.
    (checked(textSize()) as HTMLElement).focus();
    press("ArrowLeft");
    expect(html().textStep).toBe("s"); // before the host has answered
    expect(screen.getByText("STEP 2 OF 5 · S")).toBeTruthy();
    press("ArrowLeft");
    expect(html().textStep).toBe("xs");
    expect(screen.getByText("STEP 1 OF 5 · XS")).toBeTruthy();
    expect(footer()).toContain("1 / 5");
    press("ArrowLeft"); // clamps at XS
    expect(html().textStep).toBe("xs");

    await waitFor(() => {
      expect(patches(fake)).toEqual([
        { appearance: { textStep: 2 } },
        { appearance: { textStep: 1 } },
      ]);
    });
    // Each write carried the rev the last one returned.
    expect(
      (fake.of("settings.update") as { rev: number }[]).map((u) => u.rev),
    ).toEqual([3, 4]);
    expect(fake.settings.appearance?.textStep).toBe(1);
  });

  it("→ goes up to XL, and a click on a stop selects it", async () => {
    const fake = await openAppearance();
    (checked(textSize()) as HTMLElement).focus();
    press("ArrowRight");
    press("ArrowRight");
    press("ArrowRight"); // clamps at XL
    expect(html().textStep).toBe("xl");
    fireEvent.click(
      within(textSize()).getByRole("radio", { name: /^S, 16 px/ }),
    );
    expect(html().textStep).toBe("s");
    await waitFor(() => {
      expect(fake.settings.appearance?.textStep).toBe(2);
    });
  });

  it("Mod+0 puts the text size back to M", async () => {
    const settings = defaultSettings();
    settings.appearance = { ...settings.appearance, textStep: 5 };
    const fake = await mount(makeShellFake([FIRST], settings));
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "Appearance" }));
    await waitFor(() => {
      expect(html().textStep).toBe("xl");
    });
    press("0", mod);
    expect(html().textStep).toBe("m");
    await waitFor(() => {
      expect(patches(fake)).toEqual([{ appearance: { textStep: 3 } }]);
    });
  });

  it("density and theme apply at once and save; System stays System", async () => {
    const fake = await openAppearance();
    const density = screen.getByRole("radiogroup", { name: "Density" });
    expect(checked(density)?.getAttribute("aria-label")).toMatch(
      /^Comfortable/,
    );
    fireEvent.click(within(density).getByRole("radio", { name: /^Compact/ }));
    expect(html().density).toBe("compact");

    const theme = screen.getByRole("radiogroup", { name: "Theme" });
    expect(checked(theme)?.getAttribute("aria-label")).toBe("Light");
    (checked(theme) as HTMLElement).focus();
    press("ArrowRight");
    expect(html().theme).toBe("dark");
    press("ArrowRight");
    expect(html().theme).toBe("system");
    expect(checked(theme)?.getAttribute("aria-label")).toBe("System");

    await waitFor(() => {
      expect(fake.settings.appearance).toMatchObject({
        density: "compact",
        theme: "system",
        textStep: 3,
      });
    });
  });

  it("retries a stale rev: re-reads, writes again, and the change still shows", async () => {
    const fake = await openAppearance();
    fake.bumpRev(); // another writer moved the rev while the page was open
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Theme" })).getByRole(
        "radio",
        {
          name: "Dark",
        },
      ),
    );
    expect(html().theme).toBe("dark");
    await waitFor(() => {
      expect(fake.settings.appearance?.theme).toBe("dark");
    });
    const revs = (fake.of("settings.update") as { rev: number }[]).map(
      (u) => u.rev,
    );
    expect(revs).toEqual([3, 4]); // refused at 3, accepted at the real 4
    expect(html().theme).toBe("dark");
    expect(screen.queryByText(/Couldn't save/)).toBeNull();
  });

  it("goes back and says so when the host refuses the write", async () => {
    const fake = await openAppearance();
    fake.failNextUpdate(new Error("disk full"));
    fireEvent.click(
      within(screen.getByRole("radiogroup", { name: "Theme" })).getByRole(
        "radio",
        {
          name: "Dark",
        },
      ),
    );
    await screen.findByText("Couldn't save that setting.");
    await waitFor(() => {
      expect(html().theme).toBe("light");
    });
  });

  it("follows another writer: a settings.changed re-read applies", async () => {
    const fake = await openAppearance();
    fake.settings = {
      ...fake.settings,
      rev: 8,
      appearance: { ...fake.settings.appearance, theme: "dark" },
    };
    fake.emitSettings(8);
    await waitFor(() => {
      expect(html().theme).toBe("dark");
    });
  });

  it("the preview shows the inbox, a reader and the save moment", async () => {
    await openAppearance();
    const preview = screen.getByRole("region", { name: "Preview" });
    expect(within(preview).getByText("Saved")).toBeTruthy();
    expect(within(preview).getByText("N° 0143 · filed to Inbox")).toBeTruthy();
    expect(
      within(preview).getByText("Q4 pricing thoughts", {
        selector: ".shell-row-title",
      }),
    ).toBeTruthy();
  });
});

describe("the other destinations and panes, through the shell", () => {
  it("the footer follows Actions: only keys that work there", async () => {
    const fake = makeShellFake([FIRST]);
    fake.on("actions.list", () => ({
      groups: { overdue: [], dueSoon: [], later: [], undated: [] },
      done: [],
    }));
    await mount(fake);
    press("g");
    press("a");
    await screen.findByText("No actions yet.");
    for (const label of ["Move", "Done", "Reorder", "Open note", "Filter"]) {
      expect(footer()).toContain(label);
    }
  });

  it("an Action opens its note in the inbox", async () => {
    const fake = makeShellFake([FIRST, SECOND]);
    fake.on("actions.list", () => ({
      groups: {
        overdue: [],
        dueSoon: [],
        later: [],
        undated: [
          {
            id: "a1",
            noteId: SECOND.id,
            noteTitle: "Second",
            text: "Call back",
            done: false,
            order: 0,
            createdAt: "2026-12-01",
          },
        ],
      },
      done: [],
    }));
    await mount(fake);
    press("g");
    press("a");
    fireEvent.doubleClick(await screen.findByTitle("From Second"));
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
    await waitFor(() => {
      expect(selected()?.textContent).toContain("Second");
    });
  });

  it("an update restart saves what you were typing first, from Settings", async () => {
    const fake = makeShellFake([FIRST]);
    fake.on("update.status", () => ({
      state: "staged",
      currentVersion: "1.0.0",
      stagedVersion: "1.1.0",
      busyLeaseCount: 0,
      enrichBusy: false,
      rollbackAvailable: false,
    }));
    fake.on("update.apply", () => ({ applied: true }));
    fake.on("autostart.status", () => ({ enabled: false }));
    await mount(fake);
    // Typed, not yet saved (the autosave waits 800 ms)...
    typeMarkdown(await screen.findByLabelText("Note body"), "typed just now");
    // ...and the restart is chosen from Settings, in the same breath.
    press(",", mod);
    fireEvent.click(await screen.findByRole("button", { name: "Restart now" }));
    await waitFor(() => {
      expect(fake.of("update.apply")).toHaveLength(1);
    });
    const order = fake.calls.map((c) => c.command);
    expect(order.indexOf("note.update")).toBeGreaterThan(-1);
    expect(order.indexOf("note.update")).toBeLessThan(
      order.indexOf("update.apply"),
    );
    expect(fake.noteOf(FIRST.id).body).toBe("typed just now");
  });

  it("Settings → Shortcuts reads the shell's settings", async () => {
    const fake = makeShellFake([FIRST]);
    fake.settings = {
      ...defaultSettings(),
      hotkeys: [
        { id: "capture", action: "capture.quick", keys: "Ctrl+Shift+K" },
      ],
    };
    await mount(fake);
    press(",", mod);
    fireEvent.click(screen.getByRole("tab", { name: "Shortcuts" }));
    const recorder = await screen.findByRole("button", {
      name: /Rebind quick capture hotkey \(currently Ctrl Shift K\)/,
    });
    expect(
      [...recorder.querySelectorAll("kbd")].map((k) => k.textContent),
    ).toEqual(["Ctrl", "Shift", "K"]);
  });
});

describe("AUDIT-22: navigation under active search and off-page deletion", () => {
  it("jumpToNote from Actions clears an active search filter and selects the target note", async () => {
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    fake.on("actions.list", () => ({
      groups: {
        overdue: [],
        dueSoon: [],
        later: [],
        undated: [
          {
            id: "a1",
            noteId: FIRST.id,
            noteTitle: "First",
            text: "Follow up on alpha",
            done: false,
            order: 0,
            createdAt: "2026-12-01",
          },
        ],
      },
      done: [],
    }));
    await mount(fake);

    // Filter the inbox to only match SECOND ("beta"), hiding FIRST.
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Search notes",
    });
    fireEvent.change(field, { target: { value: "beta" } });
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
      expect(selected()?.textContent).toContain("Second");
    });

    // Go to Actions and jump to FIRST (filtered out by "beta").
    press("g");
    press("a");
    fireEvent.doubleClick(await screen.findByTitle("From First"));

    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Search notes" })
        .value,
    ).toBe("");
    // Reader opens FIRST immediately and selection does NOT snap back to SECOND.
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "First",
      );
    });
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
    expect(selected()?.textContent).toContain("First");
  });

  it("clears arriving selection if the off-page target note is deleted before landing", async () => {
    const offPage = note(0, "Off-page", "old note");
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    fake.on("actions.list", () => ({
      groups: {
        overdue: [],
        dueSoon: [],
        later: [],
        undated: [
          {
            id: "a-off",
            noteId: offPage.id,
            noteTitle: "Off-page",
            text: "Deleted elsewhere",
            done: false,
            order: 0,
            createdAt: "2026-12-01",
          },
        ],
      },
      done: [],
    }));
    await mount(fake);

    press("g");
    press("a");
    fireEvent.doubleClick(await screen.findByTitle("From Off-page"));
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");

    // Off-page note is deleted before it ever appears in notes.notes.
    fake.emitNote({ noteId: offPage.id, rev: 1, change: "deleted" });

    // Selection recovers to the top visible note instead of staying stuck.
    await waitFor(() => {
      expect(selected()?.textContent).toContain("Third");
    });
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Third",
      );
    });
  });
});

describe("AUDIT-24: shell render performance and listener stability", () => {
  it("attaches the window keydown listener once on mount and does not re-register across search, selection, and palette renders", async () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const keydownAdds = () =>
      addSpy.mock.calls.filter(([type]) => type === "keydown").length;
    const keydownRemoves = () =>
      removeSpy.mock.calls.filter(([type]) => type === "keydown").length;

    try {
      await mount();
      expect(keydownAdds()).toBe(1);
      expect(keydownRemoves()).toBe(0);

      // Selection moves
      press("ArrowDown");
      press("ArrowUp");

      // Search input changes
      const field = screen.getByRole<HTMLInputElement>("textbox", {
        name: "Search notes",
      });
      fireEvent.change(field, { target: { value: "a" } });
      fireEvent.change(field, { target: { value: "al" } });
      fireEvent.change(field, { target: { value: "" } });

      // Command palette open, arrow navigation (palettePos updates), and close
      press("k", mod);
      await screen.findByRole("dialog", { name: "Command palette" });
      press("ArrowDown");
      press("ArrowDown");
      press("Escape");
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "Command palette" }),
        ).toBeNull();
      });

      expect(keydownAdds()).toBe(1);
      expect(keydownRemoves()).toBe(0);

      // dateSlot produces exact cached formatted output.
      const now = new Date(2026, 9, 5, 15, 30).getTime();
      expect(dateSlot(new Date(now).toISOString(), now)).toBe("now");
      expect(dateSlot(new Date(2026, 9, 4, 9, 0).toISOString(), now)).toBe(
        "Yesterday",
      );
      expect(dateSlot(new Date(2026, 9, 2, 9, 0).toISOString(), now)).toBe(
        "Oct 2",
      );
      expect(dateSlot(new Date(2025, 11, 31, 9, 0).toISOString(), now)).toBe(
        "Dec 31 2025",
      );
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });
});

describe("AUDIT-25: lifted hotkey/update events and scoped delete undo", () => {
  it("captures startup hotkey.status conflicts before Settings -> Shortcuts mounts and preserves rebinds across tab switches", async () => {
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    fake.on("autostart.status", () => ({ enabled: false }));
    fake.on("update.status", () => ({
      state: "idle",
      currentVersion: "1.0.0",
      busyLeaseCount: 0,
      enrichBusy: false,
      rollbackAvailable: false,
    }));
    fake.on(
      "hotkey.rebind",
      (req: { bindings: { id: string; action: string; keys: string }[] }) => ({
        bindings: req.bindings,
      }),
    );
    await mount(fake);

    // Emit startup conflict while on Inbox (Settings -> Shortcuts is NOT mounted).
    act(() => {
      fake.emitHotkeyStatus({
        bindings: [{ id: "capture", action: "capture.quick", keys: "F2" }],
        conflicts: [{ binding: "F2", reason: "taken at startup" }],
      });
    });

    // Open Settings -> Shortcuts: conflict is immediately shown.
    press(",", mod);
    fireEvent.click(await screen.findByRole("tab", { name: "Shortcuts" }));
    expect(
      await screen.findByText(/F2 is taken by another app or by Windows\./),
    ).toBeTruthy();
    expect(screen.getByText("Not registered")).toBeTruthy();

    // Rebind F2 -> F9 (note: fake does NOT emit settings.changed).
    const recorder = screen.getByRole("button", {
      name: /Rebind quick capture hotkey/,
    });
    fireEvent.keyDown(recorder, { key: "Enter" });
    fireEvent.keyDown(recorder, { key: "F9" });
    await screen.findByRole("button", {
      name: /Rebind quick capture hotkey \(currently F9\)/,
    });

    // Switch to General tab (sees F9) and back to Shortcuts (never reverts to F2 or stale conflict).
    fireEvent.click(screen.getByRole("tab", { name: "General" }));
    await waitFor(() => {
      expect(
        document.querySelector(".pane-desc .shell-keycap")?.textContent,
      ).toBe("F9");
    });

    fireEvent.click(screen.getByRole("tab", { name: "Shortcuts" }));
    expect(
      await screen.findByRole("button", {
        name: /Rebind quick capture hotkey \(currently F9\)/,
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/F2 is taken by another app/)).toBeNull();
  });

  it("captures startup unhealthy update.applied before Settings -> General opens without duplicating onUpdateEvent listeners", async () => {
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    const idleUpdate = {
      state: "idle",
      currentVersion: "1.0.0",
      busyLeaseCount: 0,
      enrichBusy: false,
      rollbackAvailable: false,
    };
    fake.on("autostart.status", () => ({ enabled: false }));
    fake.on("update.status", () => idleUpdate);
    fake.on("update.rollback", () => idleUpdate);
    const onUpdateSpy = vi.spyOn(fake.host, "onUpdateEvent");

    await mount(fake);
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);

    // Emit unhealthy update event while on Inbox (Settings -> General is NOT mounted).
    act(() => {
      fake.emitUpdate({
        name: "update.applied",
        payload: { version: "1.2.0", healthy: false },
      });
    });

    // Open Settings -> General: Roll back button is already available, with no second listener.
    press(",", mod);
    fireEvent.click(await screen.findByRole("tab", { name: "General" }));
    const rollback = await screen.findByRole("button", { name: "Roll back" });
    expect(onUpdateSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(rollback);
    await waitFor(() => {
      expect(fake.of("update.rollback")).toHaveLength(1);
    });
  });

  it("typing in Reader keeps an unrelated delete undo intact", async () => {
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    await mount(fake);

    // Delete THIRD -> selection moves to SECOND, Undo toast is up.
    press("Backspace", mod);
    await screen.findByText("Deleted 'Third'.");
    const body = await screen.findByLabelText("Note body");
    await waitFor(() => {
      expect(markdownOf(body)).toBe("beta body");
    });

    // Edit SECOND inside .shell-reader: must NOT clear THIRD's delete undo.
    body.focus();
    typeMarkdown(body, "beta body edited");
    fireEvent.input(body);

    // Return focus to list and press Mod+Z -> restores THIRD.
    press("1", mod);
    press("z", mod);
    await waitFor(() => {
      expect(fake.of("note.restore")).toEqual([{ id: THIRD.id }]);
    });
    await waitFor(() => {
      expect(selected()?.textContent).toContain("Third");
    });

    // Also verify clicking the Undo toast button works after editing another note.
    press("Backspace", mod);
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(markdownOf(body)).toContain("beta body");
    });
    body.focus();
    typeMarkdown(body, "beta edited again");
    fireEvent.input(body);
    fireEvent.click(screen.getByRole("button", { name: /Undo/ }));
    await waitFor(() => {
      expect(fake.of("note.restore")).toHaveLength(2);
    });
    await waitFor(() => {
      expect(selected()?.textContent).toContain("Third");
    });
  });
});

describe("Wave 4A: a chip opens its relation view in the list pane", () => {
  it("click a #tag chip, Enter on a bullet opens that note at its line, Esc returns to the inbox", async () => {
    // Newest first: TAGGED is selected on mount; PLAN holds the bullet.
    const PLAN = note(4, "Plan", "intro\n- ask @lina #finance");
    const TAGGED = note(5, "Tagged", "see #finance");
    const fake = makeShellFake([PLAN, TAGGED]);
    fake.on("relations.query", () => ({
      notes: [
        { noteId: TAGGED.id, noteTitle: "Tagged", updatedAt: TAGGED.updatedAt },
        { noteId: PLAN.id, noteTitle: "Plan", updatedAt: PLAN.updatedAt },
      ],
      blocks: [
        {
          noteId: PLAN.id,
          noteTitle: "Plan",
          blockIndex: 1,
          blockSnippet: "ask @lina #finance",
        },
      ],
    }));
    await mount(fake);
    const body = await screen.findByLabelText("Note body");
    await waitFor(() => {
      expect(markdownOf(body)).toBe("see #finance");
    });

    // Click the chip (jsdom has no layout, so call the editor's click prop).
    const { view } = editorOf(body);
    let chipAt = -1;
    view.state.doc.descendants((n, at) => {
      if (n.type.name === "mention") chipAt = at;
    });
    const chip = view.state.doc.nodeAt(chipAt);
    if (!chip) throw new Error("no chip");
    act(() => {
      view.someProp("handleClickOn", (f) =>
        f(view, chipAt, chip, chipAt, new MouseEvent("click"), true),
      );
    });
    const relation = await screen.findByRole("region", {
      name: "Notes for #finance",
    });
    expect(screen.queryByRole("listbox", { name: "Notes" })).toBeNull();
    await within(relation).findByText("ask @lina #finance");
    expect(fake.of("relations.query")).toEqual([
      { targetKind: "project", targetKey: "finance" },
    ]);

    // Enter on the bullet: PLAN opens with the caret on body line 1.
    press("Enter", {}, within(relation).getByRole("listbox"));
    await waitFor(() => {
      expect(markdownOf(screen.getByLabelText("Note body"))).toBe(
        "intro\n- ask @lina #finance",
      );
    });
    await waitFor(() => {
      const { state } = editorOf(screen.getByLabelText("Note body"));
      expect(state.selection.$from.parent.textContent).toBe("ask  ");
    });

    // Esc in the relation view returns to the inbox list.
    press("Escape", {}, within(relation).getByRole("listbox"));
    expect(await screen.findByRole("listbox", { name: "Notes" })).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Notes for #finance" }),
    ).toBeNull();
    expect(fake.of("note.update")).toHaveLength(0);
  });

  it("the Inbox rail item leaves a relation view for the full list", async () => {
    const fake = makeShellFake([note(5, "Tagged", "see #finance")]);
    fake.on("relations.query", () => ({ blocks: [], notes: [] }));
    await mount(fake);
    const body = await screen.findByLabelText("Note body");
    await waitFor(() => {
      expect(markdownOf(body)).toBe("see #finance");
    });
    const { view } = editorOf(body);
    let chipAt = -1;
    view.state.doc.descendants((n, at) => {
      if (n.type.name === "mention") chipAt = at;
    });
    const chip = view.state.doc.nodeAt(chipAt);
    if (!chip) throw new Error("no chip");
    act(() => {
      view.someProp("handleClickOn", (f) =>
        f(view, chipAt, chip, chipAt, new MouseEvent("click"), true),
      );
    });
    await screen.findByRole("region", { name: "Notes for #finance" });
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Main" })).getByRole(
        "button",
        { name: "Inbox" },
      ),
    );
    expect(await screen.findByRole("listbox", { name: "Notes" })).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Notes for #finance" }),
    ).toBeNull();
  });
});

describe("note colors through the shell (F4–F7)", () => {
  const STANDUP = note(3, "Standup", "standup body", {
    meta: { color: "orange" },
  });
  const TRIP = note(2, "Trip", "trip body", { meta: { color: "green" } });
  const GROCERY = note(1, "Grocery", "grocery body");
  const colored = () => makeShellFake([GROCERY, TRIP, STANDUP]);
  const chips = () => screen.getByRole("group", { name: "Filter by color" });
  const chip = (name: string) => within(chips()).getByRole("button", { name });
  const colorButton = (name: string) =>
    screen.findByRole("button", { name: `Color: ${name}` });
  const colorMenu = () => screen.findByRole("menu", { name: "Color" });

  it("F4: chips above the list name the colors in use; one filters the list, All clears it", async () => {
    await mount(colored());
    expect(
      within(chips())
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["All", "Orange", "Green"]);
    expect(chip("All").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(chip("Green"));
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });
    expect(chip("Green").getAttribute("aria-pressed")).toBe("true");
    expect(chip("All").getAttribute("aria-pressed")).toBe("false");
    expect(selected()?.textContent).toContain("Trip");
    expect(screen.getByRole("status", { name: "1 note" })).toBeTruthy();
    expect(footer()).toContain("1 / 1");

    fireEvent.click(chip("All"));
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
  });

  it("F4: opening a note the filter hides clears the filter, not the search", async () => {
    const fake = colored();
    fake.on("actions.list", () => ({
      groups: {
        overdue: [],
        dueSoon: [],
        later: [],
        undated: [
          {
            id: "a1",
            noteId: STANDUP.id,
            noteTitle: "Standup",
            text: "Ship it",
            done: false,
            order: 0,
            createdAt: "2026-12-01",
          },
        ],
      },
      done: [],
    }));
    await mount(fake);
    const field = screen.getByRole<HTMLInputElement>("textbox", {
      name: "Search notes",
    });
    fireEvent.change(field, { target: { value: "body" } });
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
    fireEvent.click(chip("Green"));
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });

    press("g");
    press("a");
    fireEvent.doubleClick(await screen.findByTitle("From Standup"));
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
    expect(selected()?.textContent).toContain("Standup");
    expect(chip("All").getAttribute("aria-pressed")).toBe("true");
    expect(field.value).toBe("body");
  });

  it("F4: no chips while no note has a color", async () => {
    await mount();
    expect(screen.queryByRole("group", { name: "Filter by color" })).toBeNull();
  });

  it("F5: the header's color button names the color; C opens its menu from the list, and a digit picks", async () => {
    const fake = await mount(colored());
    const button = await colorButton("Orange");
    expect(button.textContent).toContain("Orange");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(document.activeElement).toBe(listbox());

    press("c");
    const menu = await colorMenu();
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const radios = within(menu).getAllByRole("menuitemradio");
    const names = [
      "Orange",
      "Yellow",
      "Green",
      "Teal",
      "Blue",
      "Violet",
      "Pink",
      "Gray",
      "No color",
    ];
    expect(radios).toHaveLength(names.length);
    names.forEach((name, i) => {
      expect(within(menu).getByRole("menuitemradio", { name })).toBe(radios[i]);
      expect(radios[i]?.getAttribute("aria-keyshortcuts")).toBe(
        String(i === 8 ? 0 : i + 1),
      );
    });
    const orange = within(menu).getByRole("menuitemradio", { name: "Orange" });
    expect(orange.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(orange);
    expect(
      within(menu).getByRole("menuitem", { name: "Rename colors…" }),
    ).toBeTruthy();

    press("6");
    await waitFor(() => {
      expect(fake.of("note.set_color")).toEqual([
        { id: STANDUP.id, color: "violet" },
      ]);
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(listbox());
    await colorButton("Violet");
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Standup ?, Violet/ }),
      ).toBeTruthy();
    });
    // A color is not an edit: the note keeps its date and its place.
    expect(fake.noteOf(STANDUP.id).updatedAt).toBe(STANDUP.updatedAt);
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("Standup");
  });

  it("F5: Esc closes the menu and focus goes back to the button; 0 clears the color", async () => {
    const fake = await mount(colored());
    const button = await colorButton("Orange");
    fireEvent.click(button);
    const menu = await colorMenu();
    press("ArrowDown");
    expect(document.activeElement).toBe(
      within(menu).getByRole("menuitemradio", { name: "Yellow" }),
    );
    press("Escape");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(rail("Inbox").getAttribute("aria-current")).toBe("page");

    fireEvent.click(button);
    await colorMenu();
    press("0");
    await waitFor(() => {
      expect(fake.of("note.set_color")).toEqual([
        { id: STANDUP.id, color: null },
      ]);
    });
    const unset = await screen.findByRole("button", { name: "Color" });
    expect(unset.textContent).toContain("Color");
  });

  it("F5: C does nothing while typing", async () => {
    await mount(colored());
    const title = await screen.findByLabelText("Note title");
    title.focus();
    press("c");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("F6: the row menu colors the right-clicked note, which keeps its place", async () => {
    const fake = await mount(colored());
    fireEvent.contextMenu(screen.getByRole("option", { name: /Grocery/ }), {
      clientX: 100,
      clientY: 100,
    });
    const menu = screen.getByRole("menu", { name: "Actions for Grocery" });
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Teal" }));
    await waitFor(() => {
      expect(fake.of("note.set_color")).toEqual([
        { id: GROCERY.id, color: "teal" },
      ]);
    });
    await waitFor(() => {
      expect(
        screen.getByRole("option", { name: /Grocery ?, Teal/ }),
      ).toBeTruthy();
    });
    expect(chip("Teal")).toBeTruthy();
    expect(screen.getAllByRole("option").map((o) => o.id)).toEqual(
      [STANDUP, TRIP, GROCERY].map((n) => `shell-note-${n.id}`),
    );
  });

  it("F7: Rename colors… opens Settings → Colors; a name is saved and shows everywhere at once, an empty one falls back", async () => {
    const fake = await mount(colored());
    press("c");
    fireEvent.click(
      within(await colorMenu()).getByRole("menuitem", {
        name: "Rename colors…",
      }),
    );
    await waitFor(() => {
      expect(
        screen
          .getByRole("tab", { name: "Colors" })
          .getAttribute("aria-selected"),
      ).toBe("true");
    });
    const fields = screen.getAllByRole("textbox", { name: / name$/ });
    expect(fields.map((f) => f.getAttribute("aria-label"))).toEqual([
      "Orange name",
      "Yellow name",
      "Green name",
      "Teal name",
      "Blue name",
      "Violet name",
      "Pink name",
      "Gray name",
    ]);
    expect(fields.map((f) => (f as HTMLInputElement).placeholder)).toEqual([
      "Orange",
      "Yellow",
      "Green",
      "Teal",
      "Blue",
      "Violet",
      "Pink",
      "Gray",
    ]);
    expect(document.querySelectorAll(".shell-colors-swatch")).toHaveLength(8);

    fireEvent.change(screen.getByRole("textbox", { name: "Orange name" }), {
      target: { value: "Q1 launch" },
    });
    await waitFor(() => {
      expect(fake.settings.colorNames).toEqual({ orange: "Q1 launch" });
    });
    press("1", mod);
    await colorButton("Q1 launch");
    expect(chip("Q1 launch")).toBeTruthy();
    expect(
      screen.getByRole("option", { name: /Standup ?, Q1 launch/ }),
    ).toBeTruthy();

    press(",", mod);
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Orange name" }),
      { target: { value: "" } },
    );
    await waitFor(() => {
      expect(fake.settings.colorNames).toEqual({ orange: "" });
    });
    press("1", mod);
    await colorButton("Orange");
  });
});

describe("Clear, Find and Remove undo with Ctrl+Z after their message leaves", () => {
  const ACT = note(4, "Acts", "Call Bob\nplain line", {
    meta: { actions: [{ id: "a1", text: "Call Bob", done: false, order: 0 }] },
  });

  it("Ctrl+Z takes back Clear once its message is gone, and leaves an older Delete alone", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fake = makeShellFake([FIRST, SECOND, THIRD, ACT]);
      fake.on("actions.reset", () => ({ snapshot: "SNAP" }));
      await mount(fake);
      // An older Delete: THIRD, from the second row; then back up onto ACT.
      press("ArrowDown");
      press("Backspace", mod);
      await screen.findByText("Deleted 'Third'.");
      press("ArrowUp");
      await waitFor(() => {
        expect(selected()?.textContent).toContain("Acts");
      });
      fireEvent.click(
        await screen.findByRole("button", { name: "Clear actions" }),
      );
      await screen.findByText("Actions cleared");
      act(() => {
        vi.advanceTimersByTime(TOAST_ACTION_MS * 2);
      });
      expect(screen.queryByText("Actions cleared")).toBeNull();

      press("1", mod);
      press("z", mod);
      await waitFor(() => {
        expect(fake.of("actions.reset")).toEqual([
          { noteId: ACT.id, clear: true },
          { noteId: ACT.id, restore: "SNAP" },
        ]);
      });
      expect(fake.of("note.restore")).toHaveLength(0);

      // One entry, one undo: the next Ctrl+Z reaches the Delete.
      press("z", mod);
      await waitFor(() => {
        expect(fake.of("note.restore")).toEqual([{ id: THIRD.id }]);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the message's Undo and Ctrl+Z don't both run one change", async () => {
    const fake = makeShellFake([FIRST, SECOND, THIRD, ACT]);
    fake.on("actions.reset", () => ({ snapshot: "SNAP" }));
    await mount(fake);
    fireEvent.click(
      await screen.findByRole("button", { name: "Clear actions" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(fake.of("actions.reset")).toHaveLength(2);
    });
    press("1", mod);
    press("z", mod);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fake.of("actions.reset")).toHaveLength(2);
  });
});
