// @vitest-environment jsdom
/**
 * Settings → Data and storage: 30-day Recently Deleted section (Tier 2).
 * Covers listing deleted notes newest-deleted first, Restore (refreshing Inbox
 * and deleted list), inline-confirmed per-note permanent delete, inline-confirmed
 * Empty trash, Escape cancellation without closing Settings, and never using
 * `window.confirm`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { RecentlyDeleted } from "./RecentlyDeleted.js";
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
  vi.restoreAllMocks();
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

const mod = { ctrlKey: true };
const press = (key: string, init: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
};

async function mountShell(
  fake: ShellFake = makeShellFake([FIRST, SECOND, THIRD], defaultSettings()),
) {
  render(<MainRootV2 host={fake.host} />);
  await waitFor(() => {
    expect(
      screen.queryByRole("listbox") ?? screen.queryByText("Nothing here yet."),
    ).toBeTruthy();
  });
  return fake;
}

async function openDataAndStorage() {
  press(",", mod);
  fireEvent.click(await screen.findByRole("tab", { name: "Data and storage" }));
  await screen.findByRole("heading", { level: 2, name: "Recently Deleted" });
}

describe("RecentlyDeleted section", () => {
  it("shows empty state when no notes are in trash", async () => {
    const fake = makeShellFake([FIRST]);
    render(<RecentlyDeleted host={fake.host} />);
    expect(await screen.findByText("No recently deleted notes.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Empty trash" })).toBeNull();
  });

  it("renders deleted notes newest-deleted first with days remaining and recovers from load errors", async () => {
    const fake = makeShellFake([]);
    const baseInvoke = fake.host.invoke.bind(fake.host);
    let fail = true;
    const wrapped: typeof fake.host.invoke = (command, request) => {
      if (command === "note.list_deleted") {
        if (fail) {
          fail = false;
          return Promise.reject(new Error("disk busy"));
        }
        return Promise.resolve({
          notes: [
            {
              id: SECOND.id,
              title: "Recent note",
              snippet: "just trashed",
              deletedAt: new Date(Date.now() - 60_000).toISOString(),
              daysRemaining: 30,
            },
            {
              id: FIRST.id,
              title: "Expiring note",
              snippet: "almost gone",
              deletedAt: new Date(Date.now() - 29 * 86_400_000).toISOString(),
              daysRemaining: 1,
            },
            {
              id: THIRD.id,
              title: "",
              snippet: "untitled capture text",
              deletedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
              daysRemaining: 0,
            },
          ],
        });
      }
      return baseInvoke(command, request);
    };
    vi.spyOn(fake.host, "invoke").mockImplementation(wrapped);

    render(<RecentlyDeleted host={fake.host} />);
    expect(
      await screen.findByText("Couldn't load recently deleted notes."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    const list = await screen.findByRole("list", {
      name: "Recently deleted notes",
    });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]?.textContent).toContain("Recent note");
    expect(items[0]?.textContent).toContain("30 days left");
    expect(items[1]?.textContent).toContain("Expiring note");
    expect(items[1]?.textContent).toContain("1 day left");
    expect(items[2]?.textContent).toContain("untitled capture text");
    expect(items[2]?.textContent).toContain("Expires today");
  });
});

describe("Settings -> Data and storage Recently Deleted flows", () => {
  it("restores a deleted note, refreshes Inbox, and removes it from Recently Deleted", async () => {
    const fake = await mountShell();
    // Delete Third from the Inbox list.
    press("Delete");
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(2);
    });

    await openDataAndStorage();
    const list = await screen.findByRole("list", {
      name: "Recently deleted notes",
    });
    expect(within(list).getByText("Third")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restore Third" }));
    await screen.findByText("Restored 'Third'.");
    await screen.findByText("No recently deleted notes.");
    expect(fake.of("note.restore")).toEqual([{ id: THIRD.id }]);

    // Return to Inbox: Third is back in the list and count is 3.
    press("Escape");
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(3);
    });
    expect(screen.getByRole("status", { name: "3 notes" }).textContent).toBe(
      "3",
    );
  });

  it("permanently deletes a single note with inline confirmation and never calls window.confirm", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const fake = await mountShell();
    // Delete Third and Second.
    press("Delete");
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(2);
    });
    press("Delete");
    await screen.findByText("Deleted 'Second'.");

    await openDataAndStorage();
    await screen.findByRole("list", { name: "Recently deleted notes" });

    // Click Delete permanently on Third -> inline confirmation appears; focus lands on Cancel.
    fireEvent.click(
      screen.getByRole("button", { name: "Delete Third permanently" }),
    );
    expect(confirmSpy).not.toHaveBeenCalled();
    const confirmGroup = screen.getByRole("group", {
      name: "Delete permanently?",
    });
    expect(document.activeElement).toBe(
      within(confirmGroup).getByRole("button", { name: "Cancel" }),
    );

    // Pressing Esc cancels confirmation without leaving Settings.
    const active = document.activeElement;
    if (!active) throw new Error("expected Cancel button to be focused");
    fireEvent.keyDown(active, { key: "Escape" });
    expect(
      screen.queryByRole("group", { name: "Delete permanently?" }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", { level: 2, name: "Recently Deleted" }),
    ).toBeTruthy();
    expect(fake.of("note.purge")).toHaveLength(0);

    // Confirm permanent delete of Third.
    fireEvent.click(
      screen.getByRole("button", { name: "Delete Third permanently" }),
    );
    const group2 = screen.getByRole("group", { name: "Delete permanently?" });
    fireEvent.click(
      within(group2).getByRole("button", { name: "Delete permanently" }),
    );

    await screen.findByText("Permanently deleted 'Third'.");
    expect(fake.of("note.purge")).toEqual([{ id: THIRD.id }]);
    expect(fake.trash.has(THIRD.id)).toBe(false);
    expect(fake.trash.has(SECOND.id)).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("empties trash with inline confirmation while keeping active notes intact", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const fake = await mountShell();
    // Delete Third and Second; keep First active.
    press("Delete");
    await screen.findByText("Deleted 'Third'.");
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(2);
    });
    press("Delete");
    await screen.findByText("Deleted 'Second'.");

    await openDataAndStorage();
    await screen.findByText("2 deleted notes");

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    expect(confirmSpy).not.toHaveBeenCalled();
    const confirmGroup = screen.getByRole("group", {
      name: "Permanently delete all 2 deleted notes?",
    });
    // Cancel leaves trash intact.
    fireEvent.click(
      within(confirmGroup).getByRole("button", { name: "Cancel" }),
    );
    expect(fake.of("note.purge")).toHaveLength(0);

    // Confirm Empty trash.
    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    const confirmGroup2 = screen.getByRole("group", {
      name: "Permanently delete all 2 deleted notes?",
    });
    fireEvent.click(
      within(confirmGroup2).getByRole("button", { name: "Empty trash" }),
    );

    await screen.findByText("Emptied trash (2 notes permanently deleted).");
    await screen.findByText("No recently deleted notes.");
    expect(fake.of("note.purge")).toEqual([{ all: true }]);
    expect(fake.trash.size).toBe(0);
    // Active note First is still untouched.
    expect(fake.noteOf(FIRST.id).title).toBe("First");
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});
