/**
 * The share card's facts: the chips Mur's stage shows, and the numbers.
 */
import { describe, expect, it } from "vitest";
import type { Settings } from "@neutron/contracts";
import { FINISHES, MOODS, onFill } from "@neutron/ui-companion";
import { cardFor, lookChips } from "./shareData.js";

describe("lookChips", () => {
  it("is Idle and Red with nothing worn", () => {
    expect(lookChips({})).toEqual({
      mood: "Idle",
      color: { name: "Red", body: "#E12B0E" },
    });
  });

  it("names the worn colour, or none for an unknown id", () => {
    expect(lookChips({ color: "purple" }).color).toEqual({
      name: "Purple",
      body: "#9333EA",
    });
    expect(lookChips({ color: "nope" }).color).toBeNull();
  });

  it("names the worn mood", () => {
    const key = Object.keys(MOODS)[0] ?? "";
    expect(lookChips({ mood: key }).mood).toBe(MOODS[key]?.name);
  });

  it("shows a worn finish as the colour, by its base", () => {
    const key = Object.keys(FINISHES)[0] ?? "";
    expect(lookChips({ finish: key }).color).toEqual({
      name: FINISHES[key]?.name,
      body: FINISHES[key]?.base,
    });
  });
});

describe("cardFor", () => {
  it("counts points and places Edition and level", () => {
    const settings = {
      prestige: 0,
      murLook: { color: "purple" },
    } as unknown as Settings;
    // 51 notes + 6 actions × 5 = 81 points: level 9 of Edition I.
    expect(cardFor(settings, { notes: 51, actionsDone: 6 })).toMatchObject({
      points: 81,
      notes: 51,
      actions: 6,
      edition: 1,
      level: 9,
      mood: "Idle",
      color: { name: "Purple" },
    });
  });

  it("falls back to Red for an unknown colour", () => {
    const settings = { murLook: { color: "nope" } } as unknown as Settings;
    expect(cardFor(settings, { notes: 0, actionsDone: 0 }).color).toEqual({
      name: "Red",
      body: "#E12B0E",
    });
  });
});

describe("onFill", () => {
  it("picks white on a dark fill and ink on a light one", () => {
    expect(onFill("#9333EA")).toBe("#ffffff");
    expect(onFill("#FDE047")).toBe("#0a0a0a");
  });
});
