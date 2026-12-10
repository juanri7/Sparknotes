import { describe, expect, it } from "vitest";
import { companionPeek, motionSprings } from "@neutron/ui-tokens";
import { springCss } from "./spring.js";

const points = (easing: string): number[] =>
  easing.slice("linear(".length, -1).split(", ").map(Number);

describe("springCss", () => {
  it("runs from 0 to 1 over the token's settle time", () => {
    const { durationMs, easing } = springCss({
      stiffness: 640,
      damping: 40,
      settleMs: 120,
    });
    const p = points(easing);
    expect(durationMs).toBe(120);
    expect(p).toHaveLength(21);
    expect(p[0]).toBe(0);
    expect(p[20]).toBe(1);
  });

  it("overshoots when underdamped and not when overdamped", () => {
    const peek = points(springCss({ stiffness: 300, damping: 19 }).easing);
    const exit = points(
      springCss({ stiffness: 1300, damping: 74, settleMs: 150 }).easing,
    );
    expect(Math.max(...peek)).toBeGreaterThan(1.05);
    expect(Math.max(...exit)).toBeLessThanOrEqual(1.01);
  });

  it("falls back to the simulated rest time when the token has none", () => {
    const { durationMs } = springCss({ stiffness: 300, damping: 19 });
    expect(durationMs).toBeGreaterThan(200);
    expect(durationMs).toBeLessThan(800);
  });

  it("matches all 5 Gallery springs accurately with < 0.5% penultimate residual (AUDIT-26)", () => {
    const underdamped = [
      ["snap", motionSprings.snap],
      ["settle", motionSprings.settle],
      ["travel", motionSprings.travel],
      ["companionPeek", companionPeek],
    ] as const;

    for (const [name, token] of underdamped) {
      const { easing } = springCss(token);
      const p = points(easing);
      expect(p, name).toHaveLength(21);
      expect(p[0], name).toBe(0);
      expect(p[20], name).toBe(1);
      expect(Math.max(...p), `${name} should overshoot > 1`).toBeGreaterThan(1);
      expect(
        Math.abs(1 - (p[19] ?? 0)),
        `${name} penultimate residual`,
      ).toBeLessThan(0.005);
    }

    const exitPoints = points(springCss(motionSprings.exit).easing);
    expect(Math.max(...exitPoints)).toBeLessThanOrEqual(1);
    expect(Math.min(...exitPoints)).toBeGreaterThanOrEqual(0);
    expect(Math.abs(1 - (exitPoints[19] ?? 0))).toBeLessThan(0.005);
  });

  it("handles critically damped and extreme overdamped springs without divergence (AUDIT-26)", () => {
    // Critically damped: zeta = 1 (damping = 2 * sqrt(k * m))
    const crit = points(springCss({ stiffness: 400, damping: 40 }).easing);
    for (let i = 1; i < crit.length; i++) {
      expect(crit[i]).toBeGreaterThanOrEqual(crit[i - 1] ?? 0);
      expect(crit[i]).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(1 - (crit[19] ?? 0))).toBeLessThan(0.005);

    // Extreme overdamping: Euler used to blow up to -3e11 / NaN / Infinity
    const extreme = springCss({ stiffness: 400, damping: 2500 });
    const p = points(extreme.easing);
    expect(Number.isFinite(extreme.durationMs)).toBe(true);
    expect(extreme.durationMs).toBeGreaterThan(0);
    for (const v of p) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(Math.abs(1 - (p[19] ?? 0))).toBeLessThan(0.005);
  });

  it("supports custom mass and rejects non-positive or non-finite inputs (AUDIT-26)", () => {
    const heavier = springCss({ stiffness: 400, damping: 40, mass: 2 });
    const p = points(heavier.easing);
    // With mass=2, zeta = 40 / (2 * sqrt(800)) ≈ 0.707 (underdamped!)
    expect(Math.max(...p)).toBeGreaterThan(1.03);

    expect(() => springCss({ stiffness: 0, damping: 20 })).toThrow(RangeError);
    expect(() => springCss({ stiffness: -10, damping: 20 })).toThrow(
      RangeError,
    );
    expect(() => springCss({ stiffness: Number.NaN, damping: 20 })).toThrow(
      RangeError,
    );
    expect(() => springCss({ stiffness: 400, damping: 0 })).toThrow(RangeError);
    expect(() =>
      springCss({ stiffness: 400, damping: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError);
    expect(() => springCss({ stiffness: 400, damping: 20, mass: 0 })).toThrow(
      RangeError,
    );
    expect(() =>
      springCss({ stiffness: 400, damping: 20, settleMs: -5 }),
    ).toThrow(RangeError);
  });
});
