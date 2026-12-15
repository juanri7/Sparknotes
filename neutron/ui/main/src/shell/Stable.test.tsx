// @vitest-environment jsdom
/**
 * The stable tier is Inbox, Actions and Settings (docs/RELEASES.md, "What
 * stable contains"): the rail, the Settings panes, Data and storage, the
 * companion, the palette and its keys, and first run offer nothing that
 * stable leaves out (Enrich and AI, Chat, Connect, Tally, Import).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MainRootV2 } from "./MainRootV2.js";
import {
  defaultSettings,
  freshSettings,
  makeShellFake,
  note,
  type ShellFake,
} from "./testHost.js";

const NOTES = [note(1, "First", "alpha body"), note(2, "Second", "beta body")];

/** What stable leaves out, by any name a control could carry. */
const REMOVED = /enrich|chat|connect|provider|tally|import|old app/i;
/** The host commands of what stable leaves out. */
const REMOVED_COMMAND =
  /^(chat|enrich|proposal|provider|secret|github|integrations|carryover)\.|^export\.import$/;

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  for (const attr of [
    "data-text-step",
    "data-density",
    "data-theme",
    "data-skin",
    "data-motion",
  ]) {
    document.documentElement.removeAttribute(attr);
  }
});

async function mount(fake: ShellFake = makeShellFake(NOTES)) {
  render(<MainRootV2 host={fake.host} />);
  await screen.findByRole("listbox", { name: "Notes" });
  return fake;
}

const press = (key: string, init: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
};
const mod = { ctrlKey: true };
const nav = () => screen.getByRole("navigation", { name: "Main" });
const title = () => screen.getByRole("heading", { level: 1 }).textContent;

async function openSettings(pane: string) {
  fireEvent.click(within(nav()).getByRole("button", { name: "Settings" }));
  const tab = await screen.findByRole("tab", { name: pane });
  fireEvent.click(tab);
  await waitFor(() => {
    expect(tab.getAttribute("aria-selected")).toBe("true");
  });
}

describe("stable: the left rail", () => {
  it("offers exactly Mur's Companion, Inbox, Actions and Settings", async () => {
    await mount();
    const buttons = within(nav()).getAllByRole("button");
    expect(buttons).toHaveLength(4);
    expect(within(nav()).getByRole("button", { name: "Companion" })).toBe(
      buttons[0],
    );
    expect(within(nav()).getByRole("button", { name: "Inbox" })).toBe(
      buttons[1],
    );
    expect(within(nav()).getByRole("button", { name: "Actions" })).toBe(
      buttons[2],
    );
    expect(within(nav()).getByRole("button", { name: "Settings" })).toBe(
      buttons[3],
    );
  });
});

describe("stable: Actions", () => {
  it("its empty state points at + Action, never at a feature stable leaves out", async () => {
    await mount();
    fireEvent.click(within(nav()).getByRole("button", { name: "Actions" }));
    const heading = await screen.findByRole("heading", {
      level: 2,
      name: "No actions yet.",
    });
    const text = heading.parentElement?.textContent ?? "";
    expect(text).not.toMatch(REMOVED);
    expect(text).toMatch(/\+ Action/);
  });
});

describe("stable: Settings", () => {
  it("lists exactly General, Appearance, Colors, Companion, Shortcuts, Data and storage, in that order", async () => {
    await mount();
    await openSettings("General");
    const tabs = within(
      screen.getByRole("tablist", { name: "Settings" }),
    ).getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual([
      "General",
      "Appearance",
      "Colors",
      "Companion",
      "Shortcuts",
      "Data and storage",
    ]);
  });

  it("Data and storage shows Export, with no Import and no Bring old notes", async () => {
    await mount();
    await openSettings("Data and storage");
    const panel = screen.getByRole("tabpanel");
    expect(
      within(panel).getByRole("heading", { level: 2, name: "Export" }),
    ).toBeTruthy();
    expect(within(panel).getByRole("form", { name: "Export" })).toBeTruthy();
    expect(within(panel).queryByRole("form", { name: "Import" })).toBeNull();
    expect(
      within(panel).queryByRole("heading", { level: 2, name: "Import" }),
    ).toBeNull();
    expect(panel.textContent).not.toMatch(/import|old app|bring/i);
  });

  it("the Companion pane has no picker, and Mur shows even when stored settings name Tally", async () => {
    const fake = makeShellFake(NOTES, {
      ...defaultSettings(),
      companion: "tally",
      appearance: { ...defaultSettings().appearance, skin: "instrument" },
    });
    await mount(fake);
    await openSettings("Companion");
    const panel = screen.getByRole("tabpanel");
    await within(panel).findByText(/POINTS/);
    expect(within(panel).queryByRole("radiogroup")).toBeNull();
    expect(within(panel).queryByRole("radio")).toBeNull();
    expect(
      within(panel)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Open the Companion page"]);
    expect(panel.textContent).not.toMatch(/tally|change companion|switch/i);
    expect(document.querySelector(".mur")).toBeTruthy();
    expect(document.querySelector(".tally")).toBeNull();
    // A companion and its skin go together: Mur wears Gallery.
    expect(document.documentElement.dataset.skin).toBe("gallery");

    // The Companion page has no switch and never names Tally either.
    fireEvent.click(
      within(panel).getByRole("button", { name: "Open the Companion page" }),
    );
    await screen.findByRole("heading", { level: 1, name: "Companion" });
    expect(document.body.textContent).not.toMatch(/tally/i);
    fireEvent.click(screen.getByRole("tab", { name: /Collection/ }));
    expect(document.body.textContent).not.toMatch(/tally/i);
  });
});

describe("stable: the palette and the keys", () => {
  it("lists no command for a removed feature", async () => {
    await mount();
    press("k", mod);
    const results = await screen.findByRole("listbox", { name: "Results" });
    const label = (o: HTMLElement) =>
      o.querySelector(".shell-palette-label")?.textContent ?? "";
    const labels = within(results).getAllByRole("option").map(label);
    expect(labels).toContain("Delete note");
    expect(labels.filter((l) => REMOVED.test(l))).toEqual([]);
    for (const query of ["enrich", "chat", "connect", "provider"]) {
      fireEvent.change(
        screen.getByRole("combobox", { name: "Command palette" }),
        { target: { value: query } },
      );
      await waitFor(() => {
        expect(
          within(results)
            .queryAllByRole("option")
            .map(label)
            .filter((l) => REMOVED.test(l)),
        ).toEqual([]);
      });
    }
  });

  it("the old chord and key for Chat do nothing; G A opens Actions", async () => {
    const fake = await mount();
    const before = fake.calls.length;
    press("g");
    press("c");
    press("Escape");
    expect(title()).toBe("Inbox");
    press("j", mod);
    expect(title()).toBe("Inbox");
    press("g");
    press("a");
    expect(title()).toBe("Actions");
    expect(
      fake.calls.slice(before).filter((c) => REMOVED_COMMAND.test(c.command)),
    ).toEqual([]);
  });
});

describe("stable: first run", () => {
  it("has no AI-provider step and no companion choice", async () => {
    const settings = freshSettings();
    delete settings.companion;
    const fake = makeShellFake([], settings);
    fake.on("autostart.status", () => ({ enabled: false }));
    render(<MainRootV2 host={fake.host} />);
    const button = (name: string) =>
      screen.getByRole("button", { name: new RegExp(`^${name}( ↵)?$`) });

    await screen.findByRole("heading", { level: 1, name: "Welcome to Spark." });
    fireEvent.click(button("Continue"));
    await screen.findByRole("heading", {
      level: 1,
      name: "Start Spark at login?",
    });
    fireEvent.click(button("Continue"));
    await screen.findByRole("heading", { level: 1, name: /to try it\./ });
    fireEvent.click(button("Skip for now"));
    await screen.findByRole("heading", {
      level: 1,
      name: "Want a key that opens Spark?",
    });
    fireEvent.click(button("Skip"));
    await screen.findByRole("heading", { level: 1, name: "You're all set!" });
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(
      fake
        .of("settings.update")
        .filter((r) => "companion" in (r as { patch: object }).patch),
    ).toEqual([]);
    fireEvent.click(button("Enjoy Spark!"));
    await screen.findByText("Nothing here yet.");
    expect(
      fake.calls
        .filter((c) => REMOVED_COMMAND.test(c.command))
        .map((c) => c.command),
    ).toEqual([]);
  });
});
