// @vitest-environment jsdom
/**
 * S20, Settings -> Companion: where you are in the Collection (Edition, level,
 * points) and the way to the Companion page, where Mur is dressed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CompanionPane } from "./CompanionPane.js";
import { makeShellFake } from "./testHost.js";

afterEach(() => {
  cleanup();
});

function mount(
  stats: { notes: number; actionsDone: number; lifetimeCaptures?: number },
  { prestige = 0 }: { prestige?: number } = {},
) {
  const fake = makeShellFake([]);
  fake.on("capture.stats", () => ({ lifetimeCaptures: 0, ...stats }));
  const onOpen = vi.fn();
  render(
    <CompanionPane host={fake.host} prestige={prestige} onOpen={onOpen} />,
  );
  return { fake, onOpen };
}

describe("CompanionPane", () => {
  it("shows the Edition, level and points", async () => {
    mount({ notes: 18, actionsDone: 0 });
    expect(
      await screen.findByText("EDITION I · LEVEL 4 · 18 POINTS"),
    ).toBeTruthy();
  });

  it("counts actions as points and names the Edition after a finished one", async () => {
    mount({ notes: 100, actionsDone: 4 }, { prestige: 1 });
    // 100 notes + 4 actions x 5 = 120 points: Edition II starts at 100, +20 a level.
    expect(
      await screen.findByText("EDITION II · LEVEL 1 · 120 POINTS"),
    ).toBeTruthy();
  });

  it("points to the Companion page, and the button goes there", () => {
    const { onOpen } = mount({ notes: 3, actionsDone: 0 });
    expect(
      screen.getByText(
        "Dress Mur and see every Edition on the Companion page.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Change companion")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Open the Companion page" }),
    );
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("names a failed count and retries it", async () => {
    const fake = makeShellFake([]);
    let fail = true;
    fake.on("capture.stats", () => {
      if (fail) throw new Error("store busy");
      return { lifetimeCaptures: 3, notes: 3, actionsDone: 0 };
    });
    render(<CompanionPane host={fake.host} prestige={0} onOpen={vi.fn()} />);
    await screen.findByText("Couldn't count your points.");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("EDITION I · LEVEL 1 · 3 POINTS"),
    ).toBeTruthy();
  });
});
