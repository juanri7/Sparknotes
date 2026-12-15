// @vitest-environment jsdom
/** Mur's wardrobe: every id has art, nothing throws, ids stay apart, the medal turns metal. */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { FREE, REWARDS } from "../progress.js";
import { COLORS, FINISHES, applyAccent } from "./colors.js";
import { MOODS } from "./moods.js";
import { ITEMS, tierOf, type DrawKit } from "./items.js";
import { Medal, metal } from "./medal.js";

afterEach(cleanup);

const kit = (id: string, small = false): DrawKit => ({
  id,
  small,
  cut: (n) => n,
  color: "red",
});
const inSvg = (n: ReactNode) => {
  const svg = render(<svg>{n}</svg>).container.querySelector("svg");
  if (!svg) throw new Error("no svg rendered");
  return svg;
};

describe("art", () => {
  it("every reward and free choice has art", () => {
    const ids = [...REWARDS.map((r) => r.id), ...FREE.color, ...FREE.mood];
    for (const id of ids) {
      expect(
        COLORS[id] ?? MOODS[id] ?? FINISHES[id] ?? ITEMS[id],
        id,
      ).toBeDefined();
    }
  });

  it("every item draws at both sizes without throwing", () => {
    for (const [key, draw] of Object.entries(ITEMS)) {
      for (const small of [false, true]) {
        expect(
          inSvg(draw(kit("k", small))).children.length,
          `${key} small=${String(small)}`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("two drawings never share an id", () => {
    const drawings: Record<string, (id: string) => ReactNode> = {
      ...Object.fromEntries(
        Object.entries(ITEMS).map(([key, draw]) => [
          key,
          (id: string) => draw(kit(id)),
        ]),
      ),
      medal: (id) => <Medal n={10} id={id} />,
    };
    let withIds = 0;
    for (const [key, draw] of Object.entries(drawings)) {
      const seen: string[] = [];
      for (const id of ["a", "b"]) {
        const svg = inSvg(draw(id));
        const own = [...svg.querySelectorAll("[id]")].map((e) => e.id);
        for (const o of own) expect(o.startsWith(id), `${key} ${o}`).toBe(true);
        for (const m of svg.innerHTML.matchAll(/url\(#([^)]+)\)/g)) {
          expect(own, key).toContain(m[1]);
        }
        seen.push(...own);
      }
      expect(new Set(seen).size, key).toBe(seen.length);
      if (seen.length) withIds++;
    }
    expect(withIds).toBeGreaterThan(0);
  });

  it("sizes follow the spec's table", () => {
    expect([24, 39, 40, 71, 72, 189, 190].map(tierOf)).toEqual([
      1, 1, 2, 2, 3, 3, 4,
    ]);
  });

  it("the medal turns metal and grows a laurel", () => {
    expect([3, 4, 7, 10].map((n) => metal(n).name)).toEqual([
      "Bronze",
      "Silver",
      "Gold",
      "Holo",
    ]);
    const two = inSvg(<Medal n={2} id="m" />);
    expect(two.querySelector("text")?.textContent).toBe("II");
    expect(two.querySelectorAll("ellipse")).toHaveLength(0);
    expect(
      inSvg(<Medal n={5} id="m" />).querySelectorAll("ellipse"),
    ).toHaveLength(12);
    expect(
      inSvg(<Medal n={10} id="m" />).querySelector("polygon"),
    ).not.toBeNull();
  });

  it("the accent carries the text colour that reads on it", () => {
    const root = document.createElement("div");
    const at = (c?: string) => {
      applyAccent(root, c);
      return [
        root.style.getPropertyValue("--accent"),
        root.style.getPropertyValue("--accent-ink"),
      ];
    };
    // White on Ocean passes; on Bubblegum and Grass it doesn't, so ink goes there.
    expect(at("ocean")).toEqual([COLORS["ocean"]?.body, "#ffffff"]);
    expect(at("bubblegum")).toEqual([COLORS["bubblegum"]?.body, "#0a0a0a"]);
    expect(at("grass")).toEqual([COLORS["grass"]?.body, "#0a0a0a"]);
    // Red, none and an unknown id hand both back to the stylesheet.
    for (const c of ["red", undefined, "nope"]) {
      at("ocean");
      expect(at(c)).toEqual(["", ""]);
    }
  });
});
