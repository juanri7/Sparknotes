// @vitest-environment jsdom
/**
 * The Collection tab: every Edition at a glance on the left, the picked
 * Edition's ten rewards on the right, and the step to the next Edition.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { Settings } from "@neutron/contracts";
import { CollectionTab } from "./CollectionTab.js";
import { defaultSettings } from "../shell/testHost.js";

afterEach(() => {
  cleanup();
});

function mount({
  notes = 18,
  actionsDone = 0,
  prestige = 0,
  murLook = { head: "tomatoStem" },
  stats = { notes, actionsDone },
  noSettings = false,
}: {
  notes?: number;
  actionsDone?: number;
  prestige?: number;
  murLook?: Record<string, string>;
  stats?: { notes: number; actionsDone: number } | null;
  /** The settings read failed: the page has none. */
  noSettings?: boolean;
} = {}) {
  const update = vi.fn();
  const onStartEdition = vi.fn();
  const settings: Settings = { ...defaultSettings(), prestige, murLook };
  render(
    <CollectionTab
      stats={stats}
      settings={noSettings ? null : settings}
      update={update}
      onStartEdition={onStartEdition}
    />,
  );
  return { update, onStartEdition };
}

const editions = () =>
  within(screen.getByRole("navigation", { name: "Editions" })).getAllByRole(
    "button",
  );
const edition = (n: string) =>
  editions().find(
    (b) => b.querySelector("b")?.textContent === `Edition ${n}`,
  ) as HTMLElement;
const card = (level: number) =>
  document.querySelectorAll<HTMLElement>(".cp-stk")[level - 1] as HTMLElement;
const status = (level: number) =>
  card(level).querySelector("small")?.textContent;
const kicker = () => document.querySelector(".cp-kick")?.textContent;
const mini = () => document.querySelector(".cp-mini") as HTMLElement;
const foot = () => document.querySelector(".cp-ed-foot") as HTMLElement;
const footText = () => foot().querySelector("p")?.textContent;

describe("CollectionTab", () => {
  it("lists every Edition and opens on the current one", () => {
    mount();
    expect(editions()).toHaveLength(10);
    expect(screen.getByText("0 of 10 done")).toBeTruthy();
    const one = edition("I");
    expect(one.getAttribute("aria-current")).toBe("true");
    expect(edition("II").getAttribute("aria-current")).toBe("false");
    expect(one.querySelector("small")?.textContent).toBe(
      "Fruit Stand · Level 4",
    );
    expect(within(one).getByRole("img").getAttribute("aria-label")).toBe(
      "4 of 10 levels",
    );
    expect(edition("IV").querySelector("small")?.textContent).toBe(
      "Still a surprise",
    );
    expect(kicker()).toBe("Edition I · Now");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "Fruit Stand",
    );
    expect(screen.getByText("18 / 25 pts")).toBeTruthy();
    expect(screen.getByText("Next: Tomato pincushion, 7 to go")).toBeTruthy();
  });

  it("↑↓ moves between Editions", () => {
    mount();
    fireEvent.keyDown(document.body, { key: "ArrowDown" });
    expect(edition("II").getAttribute("aria-current")).toBe("true");
    expect(document.activeElement).toBe(edition("II"));
    expect(kicker()).toBe("Edition II · Ahead");
    expect(
      screen.getByText(
        "Opens after Edition I. 20 points a level, starting at 120 points.",
      ),
    ).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "ArrowUp" });
    expect(edition("I").getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(document.body, { key: "ArrowUp" });
    expect(edition("I").getAttribute("aria-current")).toBe("true");
  });

  it("clicking an Edition picks it", () => {
    mount();
    fireEvent.click(edition("III"));
    expect(kicker()).toBe("Edition III · Ahead");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "Ball Pit",
    );
  });

  it("cards show where each reward stands", () => {
    mount();
    expect(status(1)).toBe("Wearing");
    for (const level of [2, 3, 4]) expect(status(level)).toBe("Yours");
    expect(status(5)).toBe("7 to go");
    expect(card(5).className).toContain("next");
    expect(status(6)).toBe("36 pts");
    expect(card(5).textContent).toContain("Big");
    expect(card(1).textContent).not.toContain("Big");
    fireEvent.click(edition("VI"));
    expect(screen.getByText("Wizard hat")).toBeTruthy();
    expect(status(3)).toBe("960 pts");
    // Star trail is the other known piece; the other eight are surprises.
    expect(screen.getByText("Star trail")).toBeTruthy();
    expect(screen.getAllByText("Surprise")).toHaveLength(8);
  });

  it("clicking a reward that's yours wears it; a locked one doesn't", () => {
    const { update } = mount();
    fireEvent.click(card(2));
    expect(update).toHaveBeenCalledWith({
      murLook: { head: "appleStem" },
    });
    update.mockClear();
    fireEvent.click(card(6));
    expect(update).not.toHaveBeenCalled();
  });

  it("with no settings read yet, clicking a reward writes nothing", () => {
    const { update } = mount({ noSettings: true });
    fireEvent.click(card(2));
    expect(update).not.toHaveBeenCalled();
  });

  it("hovering a reward tries it on the small Mur", () => {
    mount();
    const hint = () => document.querySelector(".cp-hint")?.textContent;
    expect(hint()).toBe(
      "Hover a reward to try it on Mur. Click one that's yours to wear it.",
    );
    fireEvent.mouseEnter(card(6));
    expect(mini().querySelector('[data-item="cherryStem"]')).toBeTruthy();
    expect(mini().querySelector('[data-item="tomatoStem"]')).toBeNull();
    expect(hint()).toBe(
      "Cherry stem unlocks at level 6 (36 pts). 18 to go: about 18 notes, or 4 finished actions.",
    );
    fireEvent.mouseLeave(card(6));
    expect(mini().querySelector('[data-item="tomatoStem"]')).toBeTruthy();
  });

  it("hovering a background tries it on the small Mur too", () => {
    mount();
    const crate = screen.getByRole("button", {
      name: /^Level 10.*Fruit-crate frame/,
    });
    fireEvent.mouseEnter(crate);
    expect(mini().querySelector('[data-item="crate"]')).toBeTruthy();
    fireEvent.mouseLeave(crate);
    expect(mini().querySelector('[data-item="crate"]')).toBeNull();
  });

  it("the foot offers the next Edition when it's ready", () => {
    const { onStartEdition } = mount({ notes: 100 });
    expect(kicker()).toBe("Edition I · Now");
    expect(foot().textContent).toContain(
      "Edition II is ready. Start it for a bronze medal stamped I. Everything you've collected stays yours.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Start Edition II" }));
    expect(onStartEdition).toHaveBeenCalledTimes(1);
    cleanup();
    mount({ notes: 500, prestige: 2 });
    expect(screen.queryByRole("button", { name: /^Start Edition/ })).toBeNull();
    expect(footText()).toBe(
      "Edition IV comes in the next update. Your points keep counting.",
    );
  });

  it("before level 10 the foot says what it takes", () => {
    mount();
    expect(footText()).toBe(
      "Reach Level 10 (100 pts) to start Edition II: a bronze medal stamped I.",
    );
  });

  it("a finished Edition shows its medal", () => {
    mount({ notes: 100, prestige: 1 });
    fireEvent.click(edition("I"));
    expect(kicker()).toBe("Edition I · Done");
    expect(
      screen.getByText("All 10 collected. They stay Mur's for good."),
    ).toBeTruthy();
    expect(footText()).toBe(
      "Bronze medal I. Pinned to Mur when Edition I was done.",
    );
    expect(screen.getByText("1 of 10 done")).toBeTruthy();
    expect(status(1)).toBe("Wearing");
    expect(status(2)).toBe("Yours");
    expect(
      within(edition("I")).getByRole("img").getAttribute("aria-label"),
    ).toBe("10 of 10 levels");
  });

  it("stats that failed still list the Editions and rewards", () => {
    mount({ stats: null });
    expect(editions()).toHaveLength(10);
    expect(edition("I").querySelector("small")?.textContent).toBe(
      "Fruit Stand",
    );
    expect(kicker()).toBe("Edition I · Now");
    expect(document.querySelector(".cp-meter")).toBeNull();
    // What Mur already wears stays Mur's; the rest says what it takes.
    expect(status(1)).toBe("Wearing");
    expect(status(2)).toBe("4 pts");
    expect(foot().textContent).toContain("Reach Level 10 (100 pts)");
    fireEvent.mouseEnter(card(2));
    expect(document.querySelector(".cp-hint")?.textContent).toBe(
      "Apple stem unlocks at level 2 (4 pts).",
    );
  });
});
