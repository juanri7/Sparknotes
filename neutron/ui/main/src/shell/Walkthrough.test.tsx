// @vitest-environment jsdom
/**
 * The keyboard-only UJ-1-style walkthrough of the main window (CAP-8; replaces
 * the old shell's `App.test.tsx`, deleted with it): search, select, open, palette,
 * delete, undo, with no pointer anywhere. Then what the list does when
 * the host changes under it (a capture lands, a note goes, an edit moves a
 * search result), which the old test also pinned.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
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
const type = (el: Element, value: string) => {
  fireEvent.change(el, { target: { value } });
};
const listbox = () => screen.getByRole("listbox", { name: "Notes" });
const search = () => screen.getByRole("textbox", { name: "Search notes" });
const rows = () => screen.queryAllByRole("option");
const titles = () =>
  rows().map((r) => r.querySelector(".shell-row-title")?.textContent);
const selected = () =>
  rows().find((r) => r.getAttribute("aria-selected") === "true")?.textContent;
const footer = () => document.querySelector(".shell-footer")?.textContent ?? "";
const toast = () => document.querySelector(".shell-toast")?.textContent;
const count = () => screen.getByRole("status", { name: /notes?$/ }).textContent;

async function mount(fake: ShellFake) {
  render(<MainRootV2 host={fake.host} />);
  await waitFor(() => {
    expect(document.activeElement).toBe(listbox());
  });
  return fake;
}

describe("keyboard-only walkthrough", () => {
  it("search → select → open → palette → delete → undo", async () => {
    const fake = await mount(
      makeShellFake([FIRST, SECOND, THIRD], defaultSettings()),
    );
    expect(footer()).toContain("1 / 3");

    // `/` finds a note: only "beta" is in Second.
    press("/");
    expect(document.activeElement).toBe(search());
    type(search(), "beta");
    await waitFor(() => {
      expect(titles()).toEqual(["Second"]);
    });
    expect(count()).toBe("1");

    // ↓ goes to the results, Enter opens the note in the editor.
    press("ArrowDown");
    expect(document.activeElement).toBe(listbox());
    expect(selected()).toContain("Second");
    press("Enter");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Note title"));
    });
    expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
      "Second",
    );

    // Mod+K from the editor; run Focus list from the palette.
    press("k", mod);
    const box = await screen.findByRole("combobox", {
      name: "Command palette",
    });
    expect(document.activeElement).toBe(box);
    type(box, "focus list");
    const results = screen.getByRole("listbox", { name: "Results" });
    expect(
      results
        .querySelector('[role="option"][aria-selected="true"]')
        ?.textContent.startsWith("Focus list"),
    ).toBe(true);
    press("Enter");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(listbox());
    });

    // Delete the note: the search is empty, and the toast offers the way back.
    press("Backspace", mod);
    await screen.findByText("Deleted 'Second'.");
    expect(toast()).toBe("Deleted 'Second'.Undo Ctrl Z");
    expect(fake.of("note.delete")).toEqual([{ id: SECOND.id }]);
    await screen.findByText(/No notes match/);

    // Mod+Z: the note is back, in the search that is still on, and selected.
    press("z", mod);
    await screen.findByText("Restored 'Second'.");
    await waitFor(() => {
      expect(titles()).toEqual(["Second"]);
    });
    expect(selected()).toContain("Second");
    expect(screen.getByLabelText<HTMLInputElement>("Note title").value).toBe(
      "Second",
    );
    // Esc clears the toast, then the search; the whole list returns.
    press("Escape");
    press("/");
    press("Escape");
    expect((search() as HTMLInputElement).value).toBe("");
    await waitFor(() => {
      expect(titles()).toEqual(["Third", "Second", "First"]);
    });
    expect(count()).toBe("3");
    expect(document.activeElement).toBe(listbox());
  });
});

describe("the list follows the host", () => {
  it("a note created elsewhere appears at the top; one deleted elsewhere drops out", async () => {
    const fake = await mount(makeShellFake([FIRST, SECOND], defaultSettings()));
    // The capture window saves a note: it lands at the top, named by its first line.
    await fake.host.invoke("note.create", { body: "new note" });
    await waitFor(() => {
      expect(titles()).toHaveLength(3);
    });
    expect(titles()[0]).toBe("new note");
    expect(count()).toBe("3");

    fake.emitNote({ noteId: FIRST.id, rev: 1, change: "deleted" });
    await waitFor(() => {
      expect(titles()).not.toContain("First");
    });
    expect(count()).toBe("2");
  });

  it("an active search recomputes its members when a note changes under it", async () => {
    const fake = await mount(makeShellFake([FIRST, SECOND], defaultSettings()));
    press("f", mod);
    type(search(), "alpha");
    await waitFor(() => {
      expect(titles()).toEqual(["First"]);
    });

    // An out-of-band edit removes the match: the result set is re-run, not patched.
    const edited = await fake.host.invoke("note.update", {
      id: FIRST.id,
      rev: fake.noteOf(FIRST.id).rev,
      title: "First",
      body: "nothing relevant",
    });
    fake.emitNote({ noteId: FIRST.id, rev: edited.rev, change: "updated" });
    await waitFor(() => {
      expect(titles()).toEqual([]);
    });
    await screen.findByText(/No notes match/);
    expect(count()).toBe("0");
  });

  it("the empty store shows the empty state, and New capture asks the host", async () => {
    const fake = makeShellFake([], defaultSettings());
    render(<MainRootV2 host={fake.host} />);
    await screen.findByText("Nothing here yet.");
    // The palette is there with nothing to open.
    press("k", mod);
    await screen.findByRole("dialog", { name: "Command palette" });
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "new capture" },
    });
    press("Enter");
    await waitFor(() => {
      expect(fake.of("capture.summon")).toHaveLength(1);
    });
  });
});
