// @vitest-environment jsdom
/**
 * S5, the command palette, driven by keyboard through the rebuilt shell on a
 * fake host: what it lists, how it finds, where `Tab` goes, what `Enter` runs,
 * and where focus lands when it closes. Plus the one thing a stylesheet can
 * break: the veil is flat, never a blur.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { editorOf } from "../editor/testing.js";
import { MainRootV2 } from "./MainRootV2.js";
import {
  makeShellFake,
  note,
  defaultSettings,
  type ShellFake,
} from "./testHost.js";

configure({ asyncUtilTimeout: 4000 });

const FIRST = note(1, "First", "alpha body");
const SECOND = note(2, "Second", "beta body");
const THIRD = note(3, "Third", "gamma body", { tags: ["x"] });

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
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
  for (const attr of ["data-text-step", "data-density", "data-theme"]) {
    document.documentElement.removeAttribute(attr);
  }
});

const mod = { ctrlKey: true };
const press = (key: string, init: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
};
const listbox = () => screen.getByRole("listbox", { name: "Notes" });
const footer = () => document.querySelector(".shell-footer")?.textContent ?? "";

async function mount(
  fake: ShellFake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings()),
) {
  render(<MainRootV2 host={fake.host} />);
  await waitFor(() => {
    expect(document.activeElement).toBe(listbox());
  });
  return fake;
}

/** An empty store has no list: wait for the empty state instead. */
async function mountEmpty() {
  const fake = makeShellFake([], defaultSettings());
  render(<MainRootV2 host={fake.host} />);
  await screen.findByText("Nothing here yet.");
  return fake;
}

const box = () => screen.getByRole("combobox", { name: "Command palette" });
const dialog = () => screen.queryByRole("dialog", { name: "Command palette" });
const results = () => screen.getByRole("listbox", { name: "Results" });
const rows = () => within(results()).queryAllByRole("option");
const labels = () =>
  rows().map((r) => r.querySelector(".shell-palette-label")?.textContent);
const active = () =>
  rows().find((r) => r.getAttribute("aria-selected") === "true");
const groupsShown = () =>
  [...results().querySelectorAll(".shell-palette-group")].map(
    (g) => g.textContent,
  );
const type = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
};
async function open(init: KeyboardEventInit = mod) {
  press("k", init);
  await screen.findByRole("dialog", { name: "Command palette" });
}

describe("opening and closing", () => {
  it("Mod+K opens it from the list, the editor and the search field, with the caret in the box", async () => {
    await mount();
    await open();
    expect(document.activeElement).toBe(box());
    press("Escape");
    expect(dialog()).toBeNull();

    // From the editor...
    press("2", mod);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    await open();
    expect(document.activeElement).toBe(box());
    press("Escape");
    // ...focus is back where it was.
    expect(document.activeElement).toBe(screen.getByLabelText("Note title"));

    // ...and from the search field.
    press("f", mod);
    await open();
    press("Escape");
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "Search notes" }),
    );
  });

  it("opens from every destination, including Settings", async () => {
    await mount();
    for (const go of [
      () => {
        press("g");
        press("a");
      },
      () => {
        press("g");
        press("c");
      },
      () => {
        press(",", mod);
      },
    ]) {
      go();
      await open();
      expect(dialog()).not.toBeNull();
      press("Escape");
      expect(dialog()).toBeNull();
    }
  });

  it("Mod+K again, Esc and a click on the veil close it", async () => {
    await mount();
    await open();
    press("k", mod);
    expect(dialog()).toBeNull();

    await open();
    fireEvent.mouseDown(
      document.querySelector(".shell-palette-veil") as Element,
    );
    expect(dialog()).toBeNull();

    await open();
    fireEvent.mouseDown(dialog() as Element); // the panel itself is not the veil
    expect(dialog()).not.toBeNull();
    press("Escape");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(listbox());
  });

  it("is modal: focus stays in the box, and the keys behind it are silent", async () => {
    const fake = await mount();
    await open();
    press("Tab");
    expect(document.activeElement).toBe(box());
    press("Backspace", mod); // Delete is behind the palette
    expect(fake.of("note.delete")).toHaveLength(0);
    expect(dialog()).not.toBeNull();
    expect(box().getAttribute("aria-expanded")).toBe("true");
    expect(dialog()?.getAttribute("aria-modal")).toBe("true");
  });

  it("the veil is flat: no blur anywhere in the palette's styles", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "palette.css"),
      "utf8",
    );
    expect(css).not.toMatch(/backdrop-filter|blur\(|box-shadow|drop-shadow/);
    expect(css).toMatch(/background:\s*var\(--veil\)/);
  });
});

describe("what it lists", () => {
  it("opens scoped to the open note: its commands first, each with its keycap", async () => {
    await mount();
    // "Turn line into action" is listed once the editor is up; on a busy
    // machine that can be after the list takes focus.
    await screen.findByLabelText("Note body");
    await open();
    expect(groupsShown()).toEqual(["Commands", "Settings"]);
    const names = labels();
    expect(names.slice(0, 3)).toEqual([
      "Delete note",
      "Focus editor",
      "Turn line into action",
    ]);
    expect(names).toContain("New capture");
    // Every command has its keycap; chords show two.
    const keys = (name: string) =>
      [
        ...(rows()
          .find((r) => r.textContent.startsWith(name))
          ?.querySelectorAll(".shell-keycap") ?? []),
      ].map((k) => k.textContent);
    expect(keys("Delete note")).toEqual(["Ctrl ⌫"]);
    expect(keys("Go to Actions")).toEqual(["G", "A"]);
    expect(keys("Open Settings")).toEqual(["Ctrl ,"]);
    expect(keys("New capture")).toEqual(["F2"]);
    expect(keys("Search notes")).toEqual(["/"]);
    expect(
      rows()
        .find((r) => r.textContent.startsWith("Delete note"))
        ?.getAttribute("aria-keyshortcuts"),
    ).toBe("Control+Backspace");
    expect(keys("Turn line into action")).toEqual(["Ctrl ↵"]);
  });

  it("leaves a note's commands out when no note is open", async () => {
    await mountEmpty();
    await open();
    const names = labels();
    expect(names).not.toContain("Delete note");
    expect(names).toContain("New capture");
  });

  it("from Settings the note's commands stay out, since they would do nothing there", async () => {
    await mount();
    press(",", mod);
    await open();
    expect(labels()).not.toContain("Delete note");
    expect(labels()).toContain("Open Settings");
  });

  it("the footer follows the palette: position, its keys, and a hint", async () => {
    await mount();
    await open();
    const n = rows().length;
    expect(footer()).toContain(`1 of ${String(n)}`);
    for (const word of [
      "Navigate",
      "Run",
      "Close",
      "Type to filter commands",
    ]) {
      expect(footer()).toContain(word);
    }
    press("ArrowDown");
    expect(footer()).toContain(`2 of ${String(n)}`);
    press("Escape");
    expect(footer()).toContain("1 / 3");
    expect(footer()).toContain("Search");
  });
});

describe("finding", () => {
  it("highlights only the contiguous match", async () => {
    await mount();
    await open();
    type("del");
    const first = rows()[0] as HTMLElement;
    expect(first.querySelector(".shell-palette-label")?.textContent).toBe(
      "Delete note",
    );
    expect(first.querySelector(".shell-palette-hit")?.textContent).toBe("Del");
    for (const hit of results().querySelectorAll(".shell-palette-hit")) {
      expect(hit.textContent.toLowerCase()).toBe("del");
    }
    // Letters that are only in order match, and nothing scattered is bold.
    type("oset");
    const row = rows().find((r) => r.textContent.startsWith("Open Settings"));
    expect(row).toBeTruthy();
    expect(row?.querySelector(".shell-palette-hit")?.textContent).toBe("Set");
  });

  it("says so when nothing matches, and the footer counts 0 of 0", async () => {
    await mount();
    await open();
    type("zzzq");
    await waitFor(() => {
      expect(screen.getByText("Nothing matches 'zzzq'.")).toBeTruthy();
    });
    expect(rows()).toHaveLength(0);
    expect(footer()).toContain("0 of 0");
    press("Enter"); // nothing to run: it stays open
    expect(dialog()).not.toBeNull();
  });

  it("↑ and ↓ move and wrap, with the active row announced", async () => {
    await mount();
    await open();
    const n = rows().length;
    expect(active()).toBe(rows()[0]);
    expect(box().getAttribute("aria-activedescendant")).toBe(rows()[0]?.id);
    press("ArrowUp"); // wraps to the last
    expect(active()).toBe(rows()[n - 1]);
    expect(box().getAttribute("aria-activedescendant")).toBe(rows()[n - 1]?.id);
    press("ArrowDown"); // and back to the first
    expect(active()).toBe(rows()[0]);
  });

  it("finds notes through note.search, and Enter opens the one it found", async () => {
    const fake = await mount();
    await open();
    type("beta");
    await waitFor(() => {
      expect(groupsShown()).toContain("Notes");
    });
    expect(fake.of("note.search")).toContainEqual({ query: "beta", limit: 6 });
    const hit = rows().find((r) => r.textContent.startsWith("Second"));
    expect(hit).toBeTruthy();
    // The note row carries its age, not a keycap.
    expect(hit?.querySelector(".shell-palette-aside")).toBeTruthy();
    expect(hit?.querySelector(".shell-keycap")).toBeNull();
    // Arrow to it, run it.
    while (active() !== hit) press("ArrowDown");
    press("Enter");
    expect(dialog()).toBeNull();
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Second",
      );
    });
    expect(
      screen
        .getAllByRole("option")
        .find((o) => o.getAttribute("aria-selected") === "true")?.textContent,
    ).toContain("Second");
    expect(document.activeElement).toBe(listbox());
  });

  it("a title-less capture is found by its first line", async () => {
    const fake = makeShellFake(
      [FIRST, note(9, "", "call the vet about Rosa\nmore text")],
      defaultSettings(),
    );
    await mount(fake);
    await open();
    type("vet");
    await waitFor(() => {
      expect(groupsShown()).toContain("Notes");
    });
    const hit = rows().find((r) => r.id.includes("note-"));
    expect(hit?.querySelector(".shell-palette-label")?.textContent).toContain(
      "call the vet about Rosa",
    );
  });

  it("Settings rows open their pane", async () => {
    await mount();
    await open();
    type("appear");
    await waitFor(() => {
      expect(groupsShown()).toContain("Settings");
    });
    const row = rows().find((r) => r.textContent.startsWith("Appearance"));
    while (active() !== row) press("ArrowDown");
    press("Enter");
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("tab", { name: "Appearance" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("tab", { name: "Appearance" }),
      );
    });
  });
});

describe("Tab moves between groups", () => {
  it("Tab to the next group's first row, Shift+Tab back, both wrap", async () => {
    await mount();
    await open();
    type("o"); // matches commands and settings ("Data and storage")
    await waitFor(() => {
      expect(groupsShown()).toEqual(["Commands", "Settings"]);
    });
    const settingsFirst = rows().find((r) =>
      r.id.startsWith("shell-palette-set-"),
    );
    press("ArrowDown"); // inside the first group
    press("Tab");
    expect(active()).toBe(settingsFirst);
    press("Tab"); // wraps to the first group
    expect(active()).toBe(rows()[0]);
    press("Tab", { shiftKey: true }); // and backwards, to the last group
    expect(active()).toBe(settingsFirst);
    expect(document.activeElement).toBe(box());
  });
});

describe("Actions", () => {
  const ACTIONS = {
    groups: {
      overdue: [],
      dueSoon: [
        {
          id: "a1",
          noteId: SECOND.id,
          noteTitle: "Second",
          text: "Call the plumber",
          done: false,
          order: 0,
          createdAt: "2026-12-01",
        },
      ],
      later: [
        {
          id: "a3",
          noteId: THIRD.id,
          noteTitle: "Third",
          text: "Book the call with Lina",
          done: false,
          order: 0,
          createdAt: "2026-12-01",
        },
      ],
      undated: [],
    },
    done: [
      {
        id: "a2",
        noteId: FIRST.id,
        noteTitle: "First",
        text: "Pay the invoice",
        done: true,
        order: 0,
        createdAt: "2026-12-01",
      },
    ],
  };

  async function withActions() {
    const fake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings());
    fake.on("actions.list", () => ACTIONS);
    await mount(fake);
    return fake;
  }

  it("Action: filters to the open action items, and Enter jumps to the source note", async () => {
    await withActions();
    await open();
    type("Action: ");
    await waitFor(() => {
      expect(groupsShown()).toEqual(["Actions"]);
    });
    // Open items only: the done one is not offered.
    expect(labels()).toEqual(["Call the plumber", "Book the call with Lina"]);
    expect(rows()[0]?.querySelector(".shell-palette-aside")?.textContent).toBe(
      "Second",
    );

    type("action: lina");
    expect(labels()).toEqual(["Book the call with Lina"]);
    press("Enter");
    expect(dialog()).toBeNull();
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Third",
      );
    });
  });

  it("items also show among the results of an ordinary query", async () => {
    await withActions();
    await open();
    type("plumber");
    await waitFor(() => {
      expect(groupsShown()).toContain("Actions");
    });
    expect(labels()).toContain("Call the plumber");
  });

  it("says when there are no open Actions", async () => {
    const fake = makeShellFake([FIRST], defaultSettings());
    fake.on("actions.list", () => ({
      groups: { overdue: [], dueSoon: [], later: [], undated: [] },
      done: [],
    }));
    await mount(fake);
    await open();
    type("Action: ");
    await screen.findByText("No open Actions.");
  });

  it("Mod+. opens it already filtered to Actions", async () => {
    await withActions();
    press(".", mod);
    await screen.findByRole("dialog", { name: "Command palette" });
    expect((box() as HTMLInputElement).value).toBe("Action: ");
    await waitFor(() => {
      expect(groupsShown()).toEqual(["Actions"]);
    });
  });
});

describe("running a row", () => {
  it("Enter runs the active row, and focus is back on the list", async () => {
    const fake = await mount();
    await open();
    type("delete note");
    expect(active()?.textContent).toContain("Delete note");
    press("Enter");
    expect(dialog()).toBeNull();
    await waitFor(() => {
      expect(fake.of("note.delete")).toHaveLength(1);
    });
    expect(document.activeElement).toBe(listbox());
  });

  it("a click runs a row too; a row that moves focus has the last word", async () => {
    await mount();
    await open();
    type("focus editor");
    fireEvent.click(
      rows().find((r) => r.textContent.startsWith("Focus editor")) as Element,
    );
    expect(dialog()).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
  });

  it("New capture asks the host; Open Settings goes to Settings", async () => {
    const fake = await mount();
    await open();
    type("new capture");
    press("Enter");
    await waitFor(() => {
      expect(fake.of("capture.summon")).toHaveLength(1);
    });

    await open();
    type("open settings");
    press("Enter");
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeTruthy();
  });

  it("Delete note from the palette deletes with Undo, like the key", async () => {
    const fake = await mount();
    await open();
    type("delete");
    press("Enter");
    await screen.findByText("Deleted 'Third'.");
    expect(fake.trash.has(THIRD.id)).toBe(true);
  });

  it("Turn line into action works on the caret's line; the toast's View opens Actions", async () => {
    const fake = await mount();
    fake.on("actions.list", () => ({
      groups: { overdue: [], dueSoon: [], later: [], undated: [] },
      done: [],
    }));
    const body = await screen.findByLabelText("Note body");
    act(() => {
      editorOf(body).commands.setTextSelection(3);
    });
    await open();
    type("turn line");
    press("Enter");
    await screen.findByText("Added to Actions.");
    expect(fake.of("actions.create")).toEqual([
      { noteId: THIRD.id, text: "gamma body" },
    ]);
    expect(fake.noteOf(THIRD.id).body).toBe("gamma body");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Actions" }),
    ).toBeTruthy();
  });

  it("lists Remove action on an action's line, Clear actions while one is open, Find actions once only removed ones are left", async () => {
    const acts = note(4, "Fourth", "Call Bob\nplain line", {
      meta: {
        actions: [{ id: "a1", text: "Call Bob", done: false, order: 0 }],
      },
    });
    const fake = await mount(makeShellFake([acts], defaultSettings()));
    const body = await screen.findByLabelText("Note body");
    const at = (text: number) => {
      act(() => {
        editorOf(body).commands.setTextSelection(text);
      });
    };
    at(3);
    await open();
    expect(labels()).toContain("Remove action");
    expect(labels()).toContain("Clear actions");
    expect(labels()).not.toContain("Find actions");
    type("remove action");
    press("Enter");
    await waitFor(() => {
      expect(fake.of("actions.remove")).toEqual([
        { noteId: acts.id, actionId: "a1", removed: true },
      ]);
    });
    await screen.findByText("Removed");
    // On a plain line, with the only action removed, only Find is left.
    at(12);
    await open();
    expect(labels()).not.toContain("Remove action");
    expect(labels()).not.toContain("Clear actions");
    expect(labels()).toContain("Find actions");
  });

  it("Close window asks the entry to close it", async () => {
    const fake = await mount();
    await open();
    type("close window");
    press("Enter");
    expect(fake.closed()).toBe(1);
  });
});

describe("AUDIT-31: dialog focus retention and container-level keyboard handling", () => {
  it("mouseDown on non-input chrome inside the palette prevents blur and keeps focus on the input", async () => {
    await mount();
    await open();
    expect(document.activeElement).toBe(box());

    const panel = dialog() as HTMLElement;
    const status = panel.querySelector(".shell-palette-status") as HTMLElement;
    const groupHeader = panel.querySelector(
      ".shell-palette-group",
    ) as HTMLElement;
    const inputWrap = panel.querySelector(
      ".shell-palette-input",
    ) as HTMLElement;

    for (const el of [panel, status, groupHeader, inputWrap]) {
      // fireEvent.mouseDown returns false when defaultPrevented is true.
      expect(fireEvent.mouseDown(el)).toBe(false);
      expect(document.activeElement).toBe(box());
    }

    // Input itself remains normally clickable for caret placement / selection.
    expect(fireEvent.mouseDown(box())).toBe(true);

    press("Escape");
    expect(dialog()).toBeNull();
  });

  it("handles ArrowDown, ArrowUp, Enter, Esc and Mod+K on the .shell-palette container even if input lost focus", async () => {
    const fake = await mount();
    await open();
    const panel = dialog() as HTMLElement;
    panel.focus();
    expect(document.activeElement).toBe(panel);

    const initial = active();
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    expect(active()).not.toBe(initial);
    fireEvent.keyDown(panel, { key: "ArrowUp" });
    expect(active()).toBe(initial);

    // Mod+K closes even from the container.
    fireEvent.keyDown(panel, { key: "k", ...mod });
    expect(dialog()).toBeNull();

    // Esc closes from the container.
    await open();
    const panel2 = dialog() as HTMLElement;
    panel2.focus();
    fireEvent.keyDown(panel2, { key: "Escape" });
    expect(dialog()).toBeNull();

    // Enter runs the active command from the container.
    await open();
    type("new capture");
    const panel3 = dialog() as HTMLElement;
    panel3.focus();
    fireEvent.keyDown(panel3, { key: "Enter" });
    expect(dialog()).toBeNull();
    await waitFor(() => {
      expect(fake.of("capture.summon")).toHaveLength(1);
    });
  });
});
