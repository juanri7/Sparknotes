// @vitest-environment jsdom
/**
 * The unlock card: what you just earned, wear it or move on. It never takes
 * focus, and it leaves after 8 s unless you're on it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { REWARDS, rewardFor, type Reward } from "@neutron/ui-companion";
import { UnlockCard } from "./UnlockCard.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const pincushion = rewardFor("head", "pincushion") as Reward;
const crate = REWARDS.find((r) => r.id === "crate") as Reward;

function mount(reward = pincushion, ready = false) {
  const onWear = vi.fn();
  const onLater = vi.fn();
  render(
    <UnlockCard
      reward={reward}
      ready={ready}
      onWear={onWear}
      onLater={onLater}
    />,
  );
  return { onWear, onLater };
}

describe("UnlockCard", () => {
  it("says what unlocked, and Wear it wears it", () => {
    const { onWear, onLater } = mount();
    const card = screen.getByRole("status");
    expect(card.textContent).toContain("Level 5 unlocked");
    expect(card.textContent).toContain("Tomato pincushion");
    fireEvent.click(screen.getByRole("button", { name: "Wear it" }));
    expect(onWear).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it("offers the next Edition when that level makes it ready", () => {
    const { onLater } = mount(crate, true);
    expect(screen.getByRole("status").textContent).toContain(
      "Level 10 unlocked",
    );
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edition II…" }));
    expect(onLater).toHaveBeenCalledTimes(1);
  });

  it("never takes focus, and keeps Mur's art out of the tree", () => {
    mount();
    expect(screen.getByRole("status").contains(document.activeElement)).toBe(
      false,
    );
    expect(
      document.querySelector(".cp-unlock-art")?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("leaves after 8 s", () => {
    vi.useFakeTimers();
    mount();
    act(() => {
      vi.advanceTimersByTime(7900);
    });
    expect(screen.queryByRole("status")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("stays while hovered or focused, then goes 8 s after you leave", () => {
    vi.useFakeTimers();
    mount();
    const card = screen.getByRole("status");
    fireEvent.mouseEnter(card);
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    expect(screen.queryByRole("status")).toBeTruthy();
    fireEvent.mouseLeave(card);
    act(() => {
      vi.advanceTimersByTime(8100);
    });
    expect(screen.queryByRole("status")).toBeNull();

    cleanup();
    mount();
    const again = screen.getByRole("status");
    fireEvent.focus(screen.getByRole("button", { name: "Wear it" }));
    act(() => {
      vi.advanceTimersByTime(20000);
    });
    expect(screen.queryByRole("status")).toBeTruthy();
    fireEvent.blur(screen.getByRole("button", { name: "Wear it" }));
    act(() => {
      vi.advanceTimersByTime(8100);
    });
    expect(again.isConnected).toBe(false);
  });
});
