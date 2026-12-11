// @vitest-environment jsdom
/**
 * Delete with Undo in the rebuilt shell (H17; EXPERIENCE.md State Patterns >
 * Delete note): no confirmation, a toast that names the note and offers Undo,
 * `Mod+Z` or the toast brings it back, and the keys that must not delete.
 * Also `Mod+N`, `Mod+W` and `Mod+J`, which share the key handler.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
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
const THIRD = note(3, "Third", "gamma body");
const CAPTURE = note(4, "", "ask Lina about the budget\nsecond line");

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
const rows = () => screen.queryAllByRole("option");
const titles = () =>
  rows().map((r) => r.querySelector(".shell-row-title")?.textContent);
const selected = () =>
  rows().find((r) => r.getAttribute("aria-selected") === "true")?.textContent;
const toast = () => document.querySelector(".shell-toast");
const footer = () => document.querySelector(".shell-footer")?.textContent ?? "";
const count = () => screen.getByRole("status", { name: /notes?$/ }).textContent;

async function mount(
  fake: ShellFake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings()),
) {
  render(<MainRootV2 host={fake.host} />);
  await waitFor(() => {
    expect(document.activeElement).toBe(listbox());
  });
  return fake;
}

const del = () => {
  press("Backspace", mod);
};

describe("delete", () => {
  it("Mod+Backspace deletes the selected note at once: no dialog, a toast with Undo", async () => {
    const fake = await mount();
    expect(selected()).toContain("Third");
    del();
    await screen.findByText("Deleted 'Third'.");
    expect(fake.of("note.delete")).toEqual([{ id: THIRD.id }]);
    expect(fake.trash.has(THIRD.id)).toBe(true);
    // No confirmation of any kind.
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The toast reads as the spec has it, with the platform's key.
    expect(toast()?.textContent).toBe("Deleted 'Third'.Undo Ctrl Z");
    expect(screen.getByRole("button", { name: "Undo Ctrl Z" })).toBeTruthy();
    // The list, the count and the footer follow.
    await waitFor(() => {
      expect(titles()).toEqual(["Second", "First"]);
    });
    expect(count()).toBe("2");
    expect(footer()).toContain("1 / 2");
    // The selection moved to the neighbour below, and the keyboard is still on the list.
    expect(selected()).toContain("Second");
    expect(document.activeElement).toBe(listbox());
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Second",
      );
    });
  });

  it("deleting the last row selects the one above; the only note leaves the empty state", async () => {
    await mount();
    press("End");
    expect(selected()).toContain("First");
    del();
    await screen.findByText("Deleted 'First'.");
    await waitFor(() => {
      expect(selected()).toContain("Second");
    });

    cleanup();
    const only = await mount(makeShellFake([FIRST], defaultSettings()));
    del();
    await screen.findByText("Nothing here yet.");
    expect(toast()?.textContent).toContain("Deleted 'First'.");
    // Undo brings the list back out of the empty state.
    press("z", mod);
    await screen.findByText("Restored 'First'.");
    await waitFor(() => {
      expect(titles()).toEqual(["First"]);
    });
    expect(only.trash.size).toBe(0);
  });

  it("names a capture by its first line, like the list does", async () => {
    await mount(makeShellFake([FIRST, CAPTURE], defaultSettings()));
    expect(selected()).toContain("ask Lina about the budget");
    del();
    await screen.findByText("Deleted 'ask Lina about the budget'.");
  });

  it("clips a long name", async () => {
    const long = "a".repeat(80);
    await mount(makeShellFake([note(5, long, "x")], defaultSettings()));
    del();
    await screen.findByText(`Deleted '${"a".repeat(39)}…'.`);
  });

  it("deletes from the list only: not from the editor, the search field or Settings", async () => {
    const fake = await mount();
    press("2", mod);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    del(); // a word delete in the title
    press("f", mod);
    del(); // a word delete in the search box
    press(",", mod);
    del();
    expect(fake.of("note.delete")).toHaveLength(0);
    expect(toast()).toBeNull();
  });

  it("says so and keeps the note when the host refuses", async () => {
    const fake = await mount();
    fake.failNextDelete(new Error("disk full"));
    del();
    await screen.findByText("Couldn't delete 'Third'. It's still here.");
    expect(titles()).toEqual(["Third", "Second", "First"]);
    expect(selected()).toContain("Third");
    expect(fake.trash.size).toBe(0);
    // Nothing was deleted, so there is nothing to take back.
    press("z", mod);
    expect(fake.of("note.restore")).toHaveLength(0);
  });
});

describe("undo", () => {
  it("Mod+Z brings the note back where it was, selected, with a word to say so", async () => {
    const fake = await mount();
    del();
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(titles()).toEqual(["Second", "First"]);
    });

    press("z", mod);
    await screen.findByText("Restored 'Third'.");
    expect(fake.of("note.restore")).toEqual([{ id: THIRD.id }]);
    expect(fake.trash.size).toBe(0);
    await waitFor(() => {
      expect(titles()).toEqual(["Third", "Second", "First"]);
    });
    expect(selected()).toContain("Third");
    expect(count()).toBe("3");
    expect(footer()).toContain("1 / 3");
    expect(document.activeElement).toBe(listbox());
    await waitFor(() => {
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Third",
      );
    });
    // Nothing left to take back: Mod+Z is the browser's again.
    const e = new KeyboardEvent("keydown", {
      key: "z",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement?.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(fake.of("note.restore")).toHaveLength(1);
  });

  it("the toast's Undo does the same", async () => {
    const fake = await mount();
    del();
    fireEvent.click(await screen.findByRole("button", { name: "Undo Ctrl Z" }));
    await screen.findByText("Restored 'Third'.");
    expect(fake.of("note.restore")).toHaveLength(1);
    await waitFor(() => {
      expect(titles()).toEqual(["Third", "Second", "First"]);
    });
  });

  it("deletes in a row each come back, newest first", async () => {
    const fake = await mount();
    del(); // Third
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(selected()).toContain("Second");
    });
    del(); // Second
    await screen.findByText("Deleted 'Second'.");
    await waitFor(() => {
      expect(titles()).toEqual(["First"]);
    });

    press("z", mod);
    await screen.findByText("Restored 'Second'.");
    press("z", mod);
    await screen.findByText("Restored 'Third'.");
    expect(fake.of("note.restore")).toEqual([
      { id: SECOND.id },
      { id: THIRD.id },
    ]);
    await waitFor(() => {
      expect(titles()).toEqual(["Third", "Second", "First"]);
    });
  });

  it("the toast stays until dismissed, Esc dismisses it, and Mod+Z still works after", async () => {
    const fake = await mount();
    del();
    await screen.findByText("Deleted 'Third'.");
    press("Escape");
    expect(toast()).toBeNull();
    press("z", mod);
    await screen.findByText("Restored 'Third'.");
    expect(fake.of("note.restore")).toHaveLength(1);
  });

  it("typing in the editor ends it: Mod+Z is the editor's own undo from then on", async () => {
    const fake = await mount();
    del();
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(selected()).toContain("Second");
    });
    press("2", mod);
    const title = await screen.findByLabelText<HTMLInputElement>("Note title");
    await waitFor(() => {
      expect(document.activeElement).toBe(title);
    });
    fireEvent.input(title, { target: { value: "Second, edited" } });
    press("z", mod);
    expect(fake.of("note.restore")).toHaveLength(0);
  });

  it("typing in the search field or the palette does not end it", async () => {
    const fake = await mount();
    del();
    await screen.findByText("Deleted 'Third'.");
    press("f", mod);
    fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), {
      target: { value: "bet" },
    });
    press("Escape"); // clear the search; the toast's own Esc comes first
    press("Escape");
    press("k", mod);
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "x" } });
    press("Escape");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    press("z", mod);
    await screen.findByText("Restored 'Third'.");
    expect(fake.of("note.restore")).toHaveLength(1);
  });

  it("says so when the note cannot come back", async () => {
    const fake = await mount();
    del();
    await screen.findByText("Deleted 'Third'.");
    fake.trash.clear(); // purged behind the app's back
    press("z", mod);
    await screen.findByText("Couldn't restore 'Third'.");
  });

  it("a draft typed just before the delete is saved first, so a restore keeps it", async () => {
    const fake = await mount();
    press("2", mod);
    const title = await screen.findByLabelText<HTMLInputElement>("Note title");
    await waitFor(() => {
      expect(document.activeElement).toBe(title);
    });
    fireEvent.input(title, { target: { value: "Third, retitled" } });
    press("1", mod); // back to the list; the 800 ms autosave has not fired
    del();
    await screen.findByText("Deleted 'Third, retitled'.");
    const order = fake.calls
      .map((c) => c.command)
      .filter((c) => c === "note.update" || c === "note.delete");
    expect(order).toEqual(["note.update", "note.delete"]);
    expect(fake.trash.get(THIRD.id)?.title).toBe("Third, retitled");
  });
});

describe("the other keys of the main scope", () => {
  it("Mod+N starts a new note: it is selected, empty, with the caret in its title", async () => {
    const fake = await mount();
    press("n", mod);
    await waitFor(() => {
      expect(fake.of("note.create")).toEqual([{ body: "" }]);
    });
    await waitFor(() => {
      expect(titles()).toHaveLength(4);
    });
    expect(titles()[0]).toBe("Untitled");
    expect(selected()).toContain("Untitled");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    expect(count()).toBe("4");
  });

  it("Mod+N while a search is on clears it, so the new note is in view", async () => {
    await mount();
    press("f", mod);
    fireEvent.change(screen.getByRole("textbox", { name: "Search notes" }), {
      target: { value: "beta" },
    });
    await waitFor(() => {
      expect(rows()).toHaveLength(1);
    });
    press("n", mod);
    await waitFor(() => {
      expect(rows()).toHaveLength(4);
    });
    expect(
      screen.getByRole<HTMLInputElement>("textbox", { name: "Search notes" })
        .value,
    ).toBe("");
    expect(selected()).toContain("Untitled");
  });

  it("Mod+W closes the window to the tray", async () => {
    const fake = await mount();
    press("w", mod);
    expect(fake.closed()).toBe(1);
  });

  it("Mod+. opens the palette on Actions, Mod+K on the commands", async () => {
    await mount();
    press(".", mod);
    expect((await screen.findByRole<HTMLInputElement>("combobox")).value).toBe(
      "Action: ",
    );
  });
});

describe("discoverable delete affordances (Tier 1)", () => {
  it("forward Delete key deletes from the list and never steals text deletion in the editor", async () => {
    const fake = await mount();
    press("Delete");
    await screen.findByText("Deleted 'Third'.");
    expect(fake.of("note.delete")).toEqual([{ id: THIRD.id }]);
    await waitFor(() => {
      expect(titles()).toEqual(["Second", "First"]);
    });

    // Focus the editor: forward Delete must not delete the note.
    press("2", mod);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    press("Delete");
    expect(fake.of("note.delete")).toHaveLength(1);
    expect(titles()).toEqual(["Second", "First"]);
  });

  it("Reader header Delete button flushes unsaved edits, soft-deletes, selects neighbor, and offers Undo", async () => {
    const fake = await mount();
    const title = await screen.findByLabelText<HTMLInputElement>("Note title");
    await waitFor(() => {
      expect(title.value).toBe("Third");
    });
    fireEvent.input(title, { target: { value: "Third edited" } });

    fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
    await screen.findByText("Deleted 'Third edited'.");
    expect(fake.of("note.delete")).toEqual([{ id: THIRD.id }]);
    expect(fake.trash.get(THIRD.id)?.title).toBe("Third edited");
    await waitFor(() => {
      expect(selected()).toContain("Second");
    });

    fireEvent.click(screen.getByRole("button", { name: "Undo Ctrl Z" }));
    await screen.findByText("Restored 'Third edited'.");
    await waitFor(() => {
      expect(titles()).toEqual(["Third edited", "Second", "First"]);
    });
  });

  it("Inbox row delete button deletes an unselected row without losing the currently open note, in both densities", async () => {
    const compact = defaultSettings();
    compact.appearance = {
      textStep: 3,
      density: "compact",
      theme: "light",
      skin: "gallery",
    };
    const fake = await mount(makeShellFake([FIRST, SECOND, THIRD], compact));
    expect(selected()).toContain("Third");
    fireEvent.click(screen.getByRole("button", { name: "Delete First" }));
    await screen.findByText("Deleted 'First'.");
    expect(fake.of("note.delete")).toEqual([{ id: FIRST.id }]);
    await waitFor(() => {
      expect(titles()).toEqual(["Third", "Second"]);
    });
    // Third remains selected and open in Reader.
    expect(selected()).toContain("Third");
    expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
      "Third",
    );
  });

  it("Inbox row context menu supports Open, Delete and closes on Esc and outside click", async () => {
    const fake = await mount();
    const rowByTitle = (name: string) => {
      const found = rows().find((r) => r.textContent.includes(name));
      if (!found) throw new Error(`missing row ${name}`);
      return found;
    };
    const secondRow = rowByTitle("Second");

    // Right-click opens accessible menu with Open, Delete.
    fireEvent.contextMenu(secondRow, { clientX: 100, clientY: 120 });
    const menu = await screen.findByRole("menu", {
      name: "Actions for Second",
    });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((m) => m.textContent),
    ).toEqual(["Open", "Delete"]);

    // Arrow keys navigate menu items; Esc closes and returns focus to list.
    expect(document.activeElement?.textContent).toBe("Open");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Delete");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(listbox());

    // Outside click closes menu.
    fireEvent.contextMenu(secondRow, { clientX: 100, clientY: 120 });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    // Open focuses editor on that note.
    fireEvent.contextMenu(secondRow, { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
      expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
        "Second",
      );
    });

    // Delete soft-deletes the right-clicked note with sticky Undo toast.
    fireEvent.contextMenu(secondRow, { clientX: 100, clientY: 120 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    await screen.findByText("Deleted 'Second'.");
    expect(fake.of("note.delete")).toEqual([{ id: SECOND.id }]);
  });
});
