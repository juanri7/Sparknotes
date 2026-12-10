// @vitest-environment jsdom
/**
 * S20, Settings -> Companion (Wave 3A): Mur's stage from the lifetime count.
 * Stable is Mur only, so there is nothing to pick.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CompanionPane } from "./CompanionPane.js";
import { makeShellFake } from "./testHost.js";

afterEach(() => {
  cleanup();
});

function mount(lifetime: number) {
  const fake = makeShellFake([]);
  fake.on("capture.stats", () => ({ lifetimeCaptures: lifetime }));
  render(<CompanionPane host={fake.host} />);
  return fake;
}

describe("CompanionPane", () => {
  it("shows Mur's stage for the lifetime count and when the next one comes", async () => {
    mount(37);
    expect(
      await screen.findByText("37 CAPTURES · STAGE II · FOIL EDGE"),
    ).toBeTruthy();
    expect(
      screen.getByText("The next stage comes at 100 captures."),
    ).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("names a failed count and retries it", async () => {
    const fake = makeShellFake([]);
    let fail = true;
    fake.on("capture.stats", () => {
      if (fail) throw new Error("store busy");
      return { lifetimeCaptures: 3 };
    });
    render(<CompanionPane host={fake.host} />);
    await screen.findByText("Couldn't count your captures.");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("3 CAPTURES · STAGE I · STICKER"),
    ).toBeTruthy();
  });
});
