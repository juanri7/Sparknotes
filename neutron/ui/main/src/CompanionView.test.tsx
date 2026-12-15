// @vitest-environment jsdom
/**
 * The Companion destination: header (level and Edition), the Mur | Collection
 * tab bar with its keys, and the stats that feed them (`useCompanionStats`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { CompanionView } from "./CompanionView.js";
import { makeShareGif } from "./companion/shareCard.js";
import { useCompanionStats } from "./companion/useCompanionStats.js";
import type { ShellHost } from "./host.js";
import { defaultSettings, makeShellFake } from "./shell/testHost.js";

afterEach(() => {
  cleanup();
});

/** MainRootV2 owns the stats; this harness does the same for the view. */
// jsdom has no canvas: the card painter is a stand-in.
vi.mock("./companion/shareCard.js", () => ({
  makeShareGif: vi.fn(() =>
    Promise.resolve({ gif: Uint8Array.of(1), png: Uint8Array.of(9) }),
  ),
}));

function Harness({
  host,
  prestige,
  tab,
  onTab,
  share,
}: {
  host: ShellHost;
  prestige: number;
  share?: { onCopied: () => void } | undefined;
  tab: "mur" | "collection";
  onTab: (t: "mur" | "collection") => void;
}) {
  const counts = useCompanionStats(host);
  return (
    <CompanionView
      host={host}
      settings={{ ...defaultSettings(), prestige }}
      update={vi.fn()}
      tab={tab}
      onTab={onTab}
      onStartEdition={vi.fn()}
      counts={counts}
      share={share}
    />
  );
}

function mount(
  stats: { notes: number; actionsDone: number },
  {
    prestige = 0,
    tab = "mur",
  }: { prestige?: number; tab?: "mur" | "collection" } = {},
) {
  const fake = makeShellFake([]);
  fake.on("capture.stats", () => ({ lifetimeCaptures: 0, ...stats }));
  const onTab = vi.fn();
  render(
    <Harness host={fake.host} prestige={prestige} tab={tab} onTab={onTab} />,
  );
  return { fake, onTab };
}

describe("CompanionView", () => {
  it("the header shows level and Edition", async () => {
    mount({ notes: 18, actionsDone: 0 });
    expect(
      screen.getByRole("heading", { level: 1, name: "Companion" }),
    ).toBeTruthy();
    expect(await screen.findByText("Level 4")).toBeTruthy();
    expect(screen.getByText("Edition I")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: /Collection/ }).textContent,
    ).toContain("4/10");
  });

  it("a finished Edition shows its medal and the next Edition's name", async () => {
    mount({ notes: 100, actionsDone: 0 }, { prestige: 1 });
    expect(await screen.findByText("Edition II")).toBeTruthy();
    expect(document.querySelector(".cp-edition svg")).toBeTruthy();
  });

  it("the tabs are Mur and Collection, with the points rule beside them", async () => {
    mount({ notes: 0, actionsDone: 0 }, { tab: "collection" });
    expect(screen.getByRole("tablist")).toBeTruthy();
    expect(
      screen.getByRole("tab", { name: "Mur" }).getAttribute("aria-selected"),
    ).toBe("false");
    expect(
      screen
        .getByRole("tab", { name: /Collection/ })
        .getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByRole("tabpanel")).toBeTruthy();
    expect(
      screen.getByText("1 note = 1 pt · 1 finished action = 5 pts"),
    ).toBeTruthy();
    await screen.findByText("Level 0");
  });

  it("clicking a tab asks for it", () => {
    const { onTab } = mount({ notes: 0, actionsDone: 0 });
    fireEvent.click(screen.getByRole("tab", { name: /Collection/ }));
    expect(onTab).toHaveBeenCalledWith("collection");
  });

  it("2 and 1 switch tabs", () => {
    const { onTab } = mount({ notes: 0, actionsDone: 0 });
    fireEvent.keyDown(document.body, { key: "2" });
    expect(onTab).toHaveBeenLastCalledWith("collection");
    fireEvent.keyDown(document.body, { key: "1" });
    expect(onTab).toHaveBeenLastCalledWith("mur");
  });

  it("1 and 2 stay out of text fields and off modifier chords", () => {
    const { onTab } = mount({ notes: 0, actionsDone: 0 });
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "2" });
    input.remove();
    fireEvent.keyDown(document.body, { key: "2", ctrlKey: true });
    expect(onTab).not.toHaveBeenCalled();
  });

  it("points follow new notes", async () => {
    const fake = makeShellFake([]);
    let notes = 18;
    fake.on("capture.stats", () => ({
      lifetimeCaptures: 0,
      notes,
      actionsDone: 0,
    }));
    render(<Harness host={fake.host} prestige={0} tab="mur" onTab={vi.fn()} />);
    await screen.findByText("Level 4");
    notes = 25;
    fake.emitNote({ noteId: "n-1", rev: 1, change: "created" });
    expect(await screen.findByText("Level 5")).toBeTruthy();
    expect(fake.of("capture.stats")).toHaveLength(2);
  });

  it("a count that hasn't changed leaves the stats object alone (no re-render on every autosave)", async () => {
    const fake = makeShellFake([]);
    fake.on("capture.stats", () => ({
      lifetimeCaptures: 0,
      notes: 18,
      actionsDone: 2,
    }));
    const { result } = renderHook(() => useCompanionStats(fake.host));
    await waitFor(() => {
      expect(result.current.stats).not.toBeNull();
    });
    const first = result.current.stats;
    fake.emitNote({ noteId: "n-1", rev: 1, change: "updated" });
    await waitFor(() => {
      expect(fake.of("capture.stats")).toHaveLength(2);
    });
    await act(() => Promise.resolve());
    expect(result.current.stats).toBe(first);
  });

  it("stats that fail still open the page", async () => {
    const fake = makeShellFake([]);
    let fail = true;
    fake.on("capture.stats", () => {
      if (fail) throw new Error("disk is busy");
      return { lifetimeCaptures: 0, notes: 18, actionsDone: 0 };
    });
    render(<Harness host={fake.host} prestige={0} tab="mur" onTab={vi.fn()} />);
    expect(
      screen.getByRole("heading", { level: 1, name: "Companion" }),
    ).toBeTruthy();
    expect(await screen.findByText("Couldn't count your points.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Level 4")).toBeTruthy();
    expect(screen.queryByText("Couldn't count your points.")).toBeNull();
    expect(fake.of("capture.stats")).toHaveLength(2);
  });

  describe("Share", () => {
    const share = { onCopied: vi.fn() };
    const shareButton = () =>
      screen.getByRole<HTMLButtonElement>("button", { name: /^Share/ });
    const dialog = () => screen.queryByRole("dialog", { name: "Share Mur" });

    function mountShare(
      withShare: boolean,
      stats?: { notes: number; actionsDone: number },
    ) {
      const fake = makeShellFake([]);
      if (stats) {
        fake.on("capture.stats", () => ({ lifetimeCaptures: 0, ...stats }));
      }
      render(
        <Harness
          host={fake.host}
          prestige={0}
          tab="mur"
          onTab={vi.fn()}
          share={withShare ? share : undefined}
        />,
      );
    }

    it("starts the card on hover, and the preview shows that card", async () => {
      vi.mocked(makeShareGif).mockClear();
      mountShare(true, { notes: 3, actionsDone: 1 });
      await waitFor(() => {
        expect(shareButton().disabled).toBe(false);
      });
      fireEvent.pointerEnter(shareButton());
      await waitFor(() => {
        expect(makeShareGif).toHaveBeenCalledTimes(1);
      });
      fireEvent.click(shareButton());
      expect(
        await screen.findByRole("img", { name: "Your share card" }),
      ).toHaveProperty("src", `data:image/gif;base64,${btoa("\x01")}`);
      expect(makeShareGif).toHaveBeenCalledTimes(1);
    });

    it("opens the Share preview from the button and from C", async () => {
      mountShare(true, { notes: 3, actionsDone: 1 });
      await waitFor(() => {
        expect(shareButton().disabled).toBe(false);
      });
      fireEvent.click(shareButton());
      const open = dialog();
      expect(open).toBeTruthy();
      fireEvent.keyDown(open as HTMLElement, { key: "Escape" });
      expect(dialog()).toBeNull();
      fireEvent.keyDown(window, { key: "c" });
      expect(dialog()).toBeTruthy();
    });

    it("does not open Share before the stats land", () => {
      mountShare(true);
      expect(shareButton().disabled).toBe(true);
      fireEvent.keyDown(window, { key: "c" });
      expect(dialog()).toBeNull();
    });

    it("C does nothing while typing", async () => {
      mountShare(true, { notes: 3, actionsDone: 1 });
      await waitFor(() => {
        expect(shareButton().disabled).toBe(false);
      });
      const input = document.createElement("input");
      document.body.append(input);
      fireEvent.keyDown(input, { key: "c" });
      input.remove();
      expect(dialog()).toBeNull();
    });

    it("has no header Copy GIF button", () => {
      mountShare(true, { notes: 3, actionsDone: 1 });
      expect(screen.queryByRole("button", { name: /Copy GIF/ })).toBeNull();
    });

    it("has no Share without a clipboard path", async () => {
      mountShare(false, { notes: 3, actionsDone: 1 });
      expect(await screen.findByText("Level 2")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
      fireEvent.keyDown(window, { key: "c" });
      expect(dialog()).toBeNull();
    });
  });
});
