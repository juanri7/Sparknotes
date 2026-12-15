// @vitest-environment jsdom
/**
 * The Mur tab: progress and what's next, Mur only (no companion switch), and the
 * wardrobe (try on by hovering or focusing, wear by clicking).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { Settings } from "@neutron/contracts";
import { MurTab } from "./MurTab.js";
import { CompanionView } from "../CompanionView.js";
import { wear } from "./useTryOn.js";
import { useSettings } from "../shell/appearance.js";
import { defaultSettings, makeShellFake } from "../shell/testHost.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mount({
  notes = 18,
  actionsDone = 0,
  prestige = 0,
  murLook = { head: "tomatoStem" },
  companion,
  noSettings = false,
}: {
  notes?: number;
  actionsDone?: number;
  prestige?: number;
  murLook?: Record<string, string>;
  companion?: "mur" | "tally";
  /** The settings read failed: the page has none. */
  noSettings?: boolean;
} = {}) {
  const update = vi.fn();
  const onCollection = vi.fn();
  const settings: Settings = {
    ...defaultSettings(),
    prestige,
    murLook,
    ...(companion && { companion }),
  };
  render(
    <MurTab
      stats={{ notes, actionsDone }}
      settings={noSettings ? null : settings}
      update={update}
      onCollection={onCollection}
    />,
  );
  return { update, onCollection };
}

const tile = (name: RegExp | string) =>
  screen.getByRole("button", { name: new RegExp(`^${String(name)}`) });
const bigMur = () => document.querySelector(".cp-art") as HTMLElement;
const hint = () => document.querySelector(".cp-hint") as HTMLElement;

describe("MurTab", () => {
  it("shows progress and what's next", () => {
    const { onCollection } = mount();
    expect(screen.getByText("Edition I · Level 4 of 10")).toBeTruthy();
    expect(screen.getByText("18 / 25 pts")).toBeTruthy();
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("18");
    expect(bar.getAttribute("aria-valuemin")).toBe("16");
    expect(bar.getAttribute("aria-valuemax")).toBe("25");
    fireEvent.click(
      screen.getByRole("button", {
        name: "Next: Tomato pincushion, 7 to go →",
      }),
    );
    expect(onCollection).toHaveBeenCalledOnce();
  });

  it("hovering a tile tries it on and leaving puts it back", () => {
    const { update } = mount();
    expect(bigMur().querySelector('[data-item="tomatoStem"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Apple stem"));
    expect(bigMur().querySelector('[data-item="appleStem"]')).toBeTruthy();
    expect(bigMur().querySelector('[data-item="tomatoStem"]')).toBeNull();
    expect(bigMur().classList.contains("trying")).toBe(true);
    fireEvent.mouseLeave(tile("Apple stem"));
    expect(bigMur().querySelector('[data-item="tomatoStem"]')).toBeTruthy();
    expect(bigMur().classList.contains("trying")).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it("focusing a tile tries it on, and blur or the window losing focus puts it back", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.focus(tile("Apple stem"));
    expect(bigMur().querySelector('[data-item="appleStem"]')).toBeTruthy();
    fireEvent.blur(tile("Apple stem"));
    expect(bigMur().classList.contains("trying")).toBe(false);
    fireEvent.focus(tile("Apple stem"));
    expect(bigMur().classList.contains("trying")).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(bigMur().classList.contains("trying")).toBe(false);
  });

  it("clicking a tile you own wears it", () => {
    const { update } = mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.click(tile("Apple stem"));
    expect(update).toHaveBeenCalledWith({ murLook: { head: "appleStem" } });
  });

  it("with no settings read yet, a tile can be tried on but wearing writes nothing", () => {
    const { update } = mount({ noSettings: true });
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Apple stem"));
    expect(bigMur().querySelector('[data-item="appleStem"]')).toBeTruthy();
    fireEvent.click(tile("Apple stem"));
    expect(update).not.toHaveBeenCalled();
  });

  it("wearing is instant: the piece stays on, and two quick picks both land", async () => {
    const fake = makeShellFake([], { ...defaultSettings(), murLook: {} });
    function Page() {
      const { settings, update } = useSettings(fake.host);
      return (
        <MurTab
          stats={{ notes: 18, actionsDone: 0 }}
          settings={settings}
          update={update}
          onCollection={() => {}}
        />
      );
    }
    render(<Page />);
    await waitFor(() => {
      expect(fake.of("settings.get")).toHaveLength(1);
    });
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.click(tile("Apple stem"));
    // Before the host has answered: already on Mur, not blinking off.
    expect(bigMur().querySelector('[data-item="appleStem"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Face" }));
    fireEvent.click(tile("Blush"));
    expect(bigMur().querySelector('[data-item="appleStem"]')).toBeTruthy();
    expect(bigMur().querySelector('[data-item="blush"]')).toBeTruthy();
    await waitFor(() => {
      expect(fake.of("settings.update")).toHaveLength(2);
    });
    expect(fake.of("settings.update").at(-1)).toMatchObject({
      patch: { murLook: { head: "appleStem", face: "blush" } },
    });
    await act(() => Promise.resolve());
    expect(fake.settings.murLook).toEqual({ head: "appleStem", face: "blush" });
  });

  it("a colour clears the finish; a finish keeps the colour", () => {
    expect(
      wear({ color: "ocean", finish: "watermelon" }, "color", "forest"),
    ).toEqual({ color: "forest" });
    expect(wear({ color: "ocean" }, "finish", "watermelon")).toEqual({
      color: "ocean",
      finish: "watermelon",
    });
    expect(wear({ head: "appleStem" }, "head", null)).toEqual({});
  });

  it("a locked tile explains itself and saves nothing", () => {
    const { update } = mount({ murLook: {} });
    fireEvent.click(tile("Watermelon finish"));
    expect(hint().textContent).toBe(
      "Watermelon finish unlocks at level 7 (49 pts). 31 to go: about 31 notes, or 7 finished actions.",
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("a tile from a later Edition says when it comes", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Wizard hat"));
    expect(hint().textContent).toBe(
      "Wizard hat comes in Edition VI, at level 3.",
    );
    expect(tile("Wizard hat").textContent).toContain("Edition VI · Level 3");
  });

  it("your own tile says so, and the worn one is marked", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Apple stem"));
    expect(hint().textContent).toBe("Apple stem. Yours. Click to wear it.");
    expect(tile("Tomato stem").getAttribute("aria-pressed")).toBe("true");
    expect(tile("Tomato stem").textContent).toContain("Wearing");
    expect(tile("None").getAttribute("aria-pressed")).toBe("false");
  });

  it("the Color slot lists Colors, then Finishes, and counts what's yours", () => {
    mount({ murLook: { color: "ocean" } });
    expect(screen.getByText("Colors")).toBeTruthy();
    expect(screen.getByText("Finishes")).toBeTruthy();
    // red, ocean, forest, purple, bubblegum (level 4) + the finishes' None.
    expect(screen.getByText("6 of 10 yours")).toBeTruthy();
    expect(tile("Red").textContent).toContain("Default");
    expect(tile("Forest").textContent).toContain("Free");
    expect(tile("Ocean").textContent).toContain("Wearing");
  });

  it("← and → move between slots", () => {
    mount();
    const slot = (n: string) => screen.getByRole("tab", { name: n });
    expect(slot("Color").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document.body, { key: "ArrowRight" });
    expect(slot("Mood").getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    expect(slot("Effects").getAttribute("aria-selected")).toBe("true");
  });

  it("← and → from a focused tile keep focus in the wardrobe, on the new slot's tab", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    const apple = tile("Apple stem");
    act(() => {
      apple.focus();
    });
    expect(document.activeElement).toBe(apple);
    fireEvent.keyDown(apple, { key: "ArrowRight" });
    const eyes = screen.getByRole("tab", { name: "Eyes" });
    expect(eyes.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(eyes);
  });

  it("wearing a tile hops Mur once, then rests", () => {
    vi.useFakeTimers();
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.click(tile("Apple stem"));
    expect(bigMur().querySelector(".mur")?.getAttribute("data-state")).toBe(
      "happy",
    );
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(bigMur().querySelector(".mur")?.getAttribute("data-state")).toBe(
      "idle",
    );
  });

  it("stable is Mur only: no companion switch, at any Edition", () => {
    mount({ prestige: 1 });
    expect(screen.queryByRole("button", { name: /Tally/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Mur" })).toBeNull();
    expect(document.body.textContent).not.toMatch(/tally/i);
  });

  it("a piece this build doesn't know stays on Mur and off the tiles", () => {
    const { update } = mount({ murLook: { head: "unknownHat" } });
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    for (const t of screen
      .getAllByRole("button")
      .filter(
        (b) => b.hasAttribute("aria-pressed") && b.closest(".cp-tiles"),
      )) {
      expect(t.getAttribute("aria-pressed")).toBe("false");
    }
    expect(screen.queryByText("unknownHat")).toBeNull();
    fireEvent.click(tile("Apple stem"));
    expect(update).toHaveBeenCalledWith({ murLook: { head: "appleStem" } });
  });

  it("a piece you haven't unlocked yet still draws on Mur, and isn't worn by any tile", () => {
    mount({ murLook: { head: "wizardHat" } });
    expect(bigMur().querySelector('[data-item="wizardHat"]')).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    expect(tile("Wizard hat").getAttribute("aria-pressed")).toBe("false");
  });

  it("hovering a locked tile shows a Trying on chip with when it unlocks", () => {
    mount();
    const chip = () => document.querySelector(".cp-chip.try");
    expect(chip()).toBeNull();
    fireEvent.mouseEnter(tile("Watermelon finish"));
    expect(chip()?.textContent).toBe("Trying on · Level 7 · 49 pts");
    fireEvent.mouseLeave(tile("Watermelon finish"));
    expect(chip()).toBeNull();
    fireEvent.mouseEnter(tile("Bubblegum"));
    expect(chip()?.textContent).toBe("Trying on");
  });

  it("trying on the piece Mur already wears shows no chip", () => {
    mount();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Tomato stem"));
    expect(document.querySelector(".cp-chip.try")).toBeNull();
    fireEvent.mouseEnter(tile("Apple stem"));
    expect(document.querySelector(".cp-chip.try")?.textContent).toBe(
      "Trying on",
    );
  });

  it("shows Share only when sharing is possible", () => {
    const props = {
      stats: { notes: 1, actionsDone: 0 },
      settings: defaultSettings(),
      update: vi.fn(),
      onCollection: vi.fn(),
    };
    render(<MurTab {...props} />);
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
    cleanup();
    const onShare = vi.fn();
    render(<MurTab {...props} onShare={onShare} />);
    fireEvent.click(screen.getByRole("button", { name: /^Share/ }));
    expect(onShare).toHaveBeenCalledOnce();
  });

  it("hides Share while you're trying something on: the card is the saved look", () => {
    render(
      <MurTab
        stats={{ notes: 1, actionsDone: 0 }}
        settings={{ ...defaultSettings(), murLook: { head: "tomatoStem" } }}
        update={vi.fn()}
        onCollection={vi.fn()}
        onShare={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: /^Share/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    fireEvent.mouseEnter(tile("Apple stem"));
    expect(document.querySelector(".cp-chip.try")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Share/ })).toBeNull();
    fireEvent.mouseLeave(tile("Apple stem"));
    expect(screen.getByRole("button", { name: /^Share/ })).toBeTruthy();
  });

  it("gets the card ready when Share is hovered or focused, before the press", () => {
    const onSharePrepare = vi.fn();
    render(
      <MurTab
        stats={{ notes: 1, actionsDone: 0 }}
        settings={defaultSettings()}
        update={vi.fn()}
        onCollection={vi.fn()}
        onShare={vi.fn()}
        onSharePrepare={onSharePrepare}
      />,
    );
    const share = screen.getByRole("button", { name: /^Share/ });
    fireEvent.pointerEnter(share);
    expect(onSharePrepare).toHaveBeenCalledTimes(1);
    fireEvent.focus(share);
    expect(onSharePrepare).toHaveBeenCalledTimes(2);
  });

  it("disables Share until the stats land", () => {
    render(
      <MurTab
        stats={null}
        settings={defaultSettings()}
        update={vi.fn()}
        onCollection={vi.fn()}
        onShare={vi.fn()}
      />,
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: /^Share/ })
        .disabled,
    ).toBe(true);
  });

  it("stats that fail still show Mur and the free wardrobe", () => {
    const update = vi.fn();
    const retry = vi.fn();
    render(
      <CompanionView
        host={makeShellFake([]).host}
        settings={{ ...defaultSettings(), murLook: { head: "tomatoStem" } }}
        update={update}
        tab="mur"
        onTab={vi.fn()}
        onStartEdition={vi.fn()}
        counts={{ stats: null, error: "disk is busy", retry }}
      />,
    );
    expect(screen.getByText("Couldn't count your points.")).toBeTruthy();
    expect(bigMur().querySelector('[data-item="tomatoStem"]')).toBeTruthy();
    for (const label of ["Points", "Notes all time", "Actions done"]) {
      expect(screen.getByText(label).previousSibling?.textContent).toBe("–");
    }
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Next:/ })).toBeNull();
    // Locked tiles say what they need, with no "to go" sum.
    fireEvent.click(tile("Watermelon finish"));
    expect(hint().textContent).toBe(
      "Watermelon finish unlocks at level 7 (49 pts).",
    );
    expect(update).not.toHaveBeenCalled();
    fireEvent.click(tile("Forest"));
    expect(update).toHaveBeenCalledWith({
      murLook: { head: "tomatoStem", color: "forest" },
    });
    // The saved piece stays worn.
    fireEvent.click(screen.getByRole("tab", { name: "Head" }));
    expect(tile("Tomato stem").getAttribute("aria-pressed")).toBe("true");
  });

  it("the stats read points, notes and actions", () => {
    mount({ notes: 18, actionsDone: 3 });
    expect(screen.getByText("Points").previousSibling?.textContent).toBe("33");
    expect(
      screen.getByText("Notes all time").previousSibling?.textContent,
    ).toBe("18");
    expect(screen.getByText("Actions done").previousSibling?.textContent).toBe(
      "3",
    );
  });
});
