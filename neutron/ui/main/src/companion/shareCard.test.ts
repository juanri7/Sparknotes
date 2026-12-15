/**
 * The share card's drawing, on a fake 2D context that records what's drawn
 * and measures text as 0.6 em a character. The real painting (canvas, fonts,
 * Mur's frames) needs a browser and is checked in the app.
 */
import { describe, expect, it } from "vitest";
import { onFill } from "@neutron/ui-companion";
import { ART_W, CARD_H, CARD_W, drawCard } from "./shareCard.js";
import type { ShareCard } from "./shareData.js";

type Drawn = {
  text: string;
  size: number;
  fillStyle: string;
  left: number;
  right: number;
  y: number;
};

function fakeCtx() {
  const texts: Drawn[] = [];
  const rects: { y: number; h: number }[] = [];
  const images: number[][] = [];
  const state: Record<string | symbol, unknown> = {
    font: "10px sans-serif",
    fillStyle: "#000000",
    textAlign: "start",
  };
  const px = () =>
    Number(/(\d+(?:\.\d+)?)px/.exec(String(state["font"]))?.[1] ?? 10);
  const width = (t: string) => t.length * px() * 0.6;
  const impl: Record<string, unknown> = {
    measureText: (t: string) => ({ width: width(t) }),
    fillText: (text: string, x: number, y: number) => {
      const w = width(text);
      const align = state["textAlign"];
      const left =
        align === "right" || align === "end"
          ? x - w
          : align === "center"
            ? x - w / 2
            : x;
      texts.push({
        text,
        size: px(),
        fillStyle: String(state["fillStyle"]),
        left,
        right: left + w,
        y,
      });
    },
    fillRect: (_x: number, y: number, _w: number, h: number) => {
      rects.push({ y, h });
    },
    strokeRect: (_x: number, y: number, _w: number, h: number) => {
      rects.push({ y, h });
    },
    drawImage: (_img: unknown, ...at: number[]) => {
      images.push(at);
    },
  };
  const ctx = new Proxy(state, {
    get: (s, k) =>
      typeof k === "string" && k in impl
        ? impl[k]
        : k in s
          ? s[k]
          : () => undefined,
    set: (s, k, v) => {
      s[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, texts, rects, images };
}

const base: ShareCard = {
  look: {},
  prestige: 0,
  edition: 1,
  level: 9,
  points: 81,
  notes: 51,
  actions: 6,
  mood: "Idle",
  color: { name: "Purple", body: "#9333EA" },
};

const draw = (card: ShareCard, github = false) => {
  const f = fakeCtx();
  drawCard(f.ctx, card, github, null);
  return f;
};

describe("drawCard", () => {
  it("draws every fact on the card", () => {
    const texts = draw(base).texts.map((t) => t.text);
    for (const t of [
      "Spark",
      "Edition I · Level 9",
      "Mur",
      "Idle",
      "Purple",
      "81",
      "51",
      "6",
      "POINTS",
      "NOTES",
      "ACTIONS",
    ]) {
      expect(texts).toContain(t);
    }
  });

  it("adds the GitHub strip only when asked", () => {
    const on = draw(base, true).texts.map((t) => t.text);
    expect(on).toContain("Try Spark");
    expect(on).toContain("github.com/juanri7/Sparknotes");
    const off = draw(base, false).texts.map((t) => t.text);
    expect(off).not.toContain("Try Spark");
    expect(off).not.toContain("github.com/juanri7/Sparknotes");
  });

  it("inks the band's text by the body colour", () => {
    for (const body of ["#9333EA", "#FDE047"]) {
      const brand = draw({ ...base, color: { name: "X", body } }).texts.find(
        (t) => t.text === "Spark",
      );
      expect(brand?.fillStyle).toBe(onFill(body));
    }
    expect(onFill("#9333EA")).toBe("#ffffff");
    expect(onFill("#FDE047")).toBe("#0a0a0a");
  });

  it("shrinks a big number to fit its column", () => {
    const n = draw({ ...base, points: 123456 }).texts.find(
      (t) => t.text === "123456",
    );
    const column = (CARD_W - 2 - (ART_W + 2)) / 3;
    expect(n?.size).toBeLessThan(26);
    expect((n?.right ?? Infinity) - (n?.left ?? 0)).toBeLessThanOrEqual(
      column - 24,
    );
  });

  it("cuts a long chip name with an ellipsis", () => {
    const long = "Iridescent".repeat(6);
    const chip = draw({
      ...base,
      color: { name: long, body: "#9333EA" },
    }).texts.find((t) => t.text.startsWith("Irid"));
    expect(chip?.text.endsWith("…")).toBe(true);
    expect(chip?.right).toBeLessThanOrEqual(CARD_W - 2);
  });

  it("draws Mur on whole pixels, so its outlines stay crisp", () => {
    for (const github of [false, true]) {
      const f = fakeCtx();
      drawCard(f.ctx, base, github, {} as CanvasImageSource);
      expect(f.images).toHaveLength(1);
      for (const v of f.images[0] ?? []) expect(Number.isInteger(v)).toBe(true);
    }
  });

  it("never draws past 260 px tall", () => {
    for (const github of [false, true]) {
      const { texts, rects } = draw(base, github);
      for (const t of texts) expect(t.y).toBeLessThan(CARD_H);
      for (const r of rects) expect(r.y + r.h).toBeLessThanOrEqual(CARD_H);
    }
  });
});
