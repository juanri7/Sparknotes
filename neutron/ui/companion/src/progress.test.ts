import { describe, expect, it } from "vitest";
import {
  COLLECTIONS,
  REWARDS,
  levelOf,
  need,
  newlyOwned,
  owns,
  points,
  progress,
} from "./progress.js";

describe("companion progress", () => {
  it("counts a note as 1 point and a finished action as 5", () => {
    expect(points({ notes: 3, actionsDone: 2 })).toBe(13);
  });
  it("Edition I squares the level; later Editions cost 20 a level", () => {
    expect([
      need(1, 1),
      need(1, 10),
      need(2, 0),
      need(2, 1),
      need(2, 10),
      need(3, 1),
      need(10, 10),
    ]).toEqual([1, 100, 100, 120, 300, 320, 1900]);
  });
  it("the first point unlocks the first reward", () => {
    expect([
      levelOf(1, 0),
      levelOf(1, 1),
      levelOf(1, 24),
      levelOf(1, 25),
      levelOf(2, 119),
      levelOf(2, 120),
    ]).toEqual([0, 1, 4, 5, 0, 1]);
  });
  it("reports the band, the bar and the next reward", () => {
    expect(progress(18, 0)).toMatchObject({
      edition: 1,
      level: 4,
      lo: 16,
      hi: 25,
      ready: false,
    });
    expect(progress(18, 0).frac).toBeCloseTo(2 / 9);
    expect(progress(18, 0).next?.id).toBe("pincushion");
    expect(progress(130, 1)).toMatchObject({
      edition: 2,
      level: 1,
      lo: 120,
      hi: 140,
    });
    expect(progress(130, 1).next?.id).toBe("mug");
    expect(progress(110, 1)).toMatchObject({ level: 0, lo: 100, hi: 120 });
  });
  it("stops at level 10 however many points there are", () => {
    expect(progress(250, 0)).toMatchObject({
      edition: 1,
      level: 10,
      frac: 1,
      ready: true,
      next: undefined,
    });
  });
  it("is not ready when the next Edition isn't drawn yet", () => {
    expect(progress(500, 2)).toMatchObject({
      edition: 3,
      level: 10,
      ready: false,
    });
  });
  it("survives a saved Edition this build hasn't drawn", () => {
    expect(progress(900, 4)).toMatchObject({
      edition: 5,
      next: undefined,
      ready: false,
    });
  });
  it("lists no reward for an Edition this build hasn't drawn", () => {
    const p = progress(720, 4);
    expect(p.next).toBeUndefined();
    expect(p.ready).toBe(false);
  });
  it("never draws a negative bar when the Edition came without the points", () => {
    expect(progress(40, 1).frac).toBe(0);
  });
  it("owns free things, past Editions and this Edition up to the level", () => {
    expect(owns("color", "ocean", 0, 0)).toBe(true);
    expect(owns("head", "tomatoStem", 0, 0)).toBe(false);
    expect(owns("head", "tomatoStem", 1, 0)).toBe(true);
    expect(owns("eyes", "squareFrames", 500, 0)).toBe(false);
    expect(owns("eyes", "squareFrames", 120, 1)).toBe(true);
    expect(owns("head", "tomatoStem", 0, 1)).toBe(true);
    expect(owns("head", "nope", 999, 9)).toBe(false);
  });
  it("every Edition with a Collection has ten rewards, big at 5 and 10", () => {
    for (const e of Object.keys(COLLECTIONS).map(Number)) {
      const r = REWARDS.filter((x) => x.edition === e);
      expect(r.map((x) => x.level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(r.filter((x) => x.big).map((x) => x.level)).toEqual([5, 10]);
    }
  });
  it("newlyOwned lists what a save unlocked", () => {
    const ids = (a: number, b: number, p = 0) =>
      newlyOwned(a, b, p).map((r) => r.id);
    expect(ids(23, 28)).toEqual(["pincushion"]);
    expect(ids(95, 100)).toEqual(["crate"]);
    expect(ids(10, 10)).toEqual([]);
    // Two levels in one save, lowest first.
    expect(ids(80, 100)).toEqual(["strawberry", "crate"]);
    // Only the Edition you're on.
    expect(ids(100, 120, 1)).toEqual(["squareFrames"]);
  });
});
