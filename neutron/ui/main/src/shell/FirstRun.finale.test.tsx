// @vitest-environment jsdom
/**
 * The finale's safety net: a sweep that starts but never turns the page
 * (it never calls `change`) still ends onboarding, once.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MainRootV2 } from "./MainRootV2.js";
import { freshSettings, makeShellFake } from "./testHost.js";

vi.mock("./vendor/liquid-glass/glass-sweep", () => ({
  // Plays, but never calls `change`.
  sweepPage: () => true,
  sweepFrom: () => ({ at: { x: 0, y: 0 } }),
  warmSweep: () => () => undefined,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const button = (name: RegExp) => screen.getByRole("button", { name });
const heading = (name: string | RegExp) =>
  screen.findByRole("heading", { level: 1, name });

it("a sweep that never turns the page still finishes onboarding, once", async () => {
  const fake = makeShellFake([], freshSettings());
  fake.on("autostart.status", () => ({ enabled: false }));
  render(<MainRootV2 host={fake.host} />);
  await heading("Welcome to Spark.");
  fireEvent.click(button(/^Continue/));
  await heading("Start Spark at login?");
  fireEvent.click(button(/^Continue/));
  await heading(/to try it\./);
  fireEvent.click(button(/^Skip for now/));
  await heading("Want a key that opens Spark?");
  fireEvent.click(button(/^Skip$/));
  await heading("You're all set!");

  vi.useFakeTimers({ shouldAdvanceTime: true });
  fireEvent.click(button(/^Enjoy Spark!/));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(4100);
  });
  expect(await screen.findByText("Nothing here yet.")).toBeTruthy();
  const stamps = fake
    .of("settings.update")
    .filter((r) => "onboardingCompletedAt" in (r as { patch: object }).patch);
  expect(stamps).toHaveLength(1);
});
