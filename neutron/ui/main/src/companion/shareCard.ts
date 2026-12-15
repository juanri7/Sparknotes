/**
 * The share card: Mur's frames inside a 460 × 260 card that says what Mur
 * has earned, as a looping GIF and a still. Main window only: load it with a
 * dynamic import() (it brings gifenc).
 *
 * The card is drawn with canvas 2D, which can use the app's loaded fonts (an
 * SVG painted from a data URL can't). Teams fits pasted pictures to about
 * 260 px tall, so the card never grows: the GitHub strip takes its room from
 * inside. Layout: docs/superpowers/specs/2026-12-14-share-card-design.md.
 */
import { onFill, roman } from "@neutron/ui-companion";
import { GIF_DELAY_MS, encodeGif, murFrames } from "./murGif.js";
import type { ShareCard } from "./shareData.js";

export const CARD_W = 460;
export const CARD_H = 260;
/** The band, from the card's top edge (its 2 px border included). */
export const BAND_H = 35;
/** Mur's panel, from the left border to the far side of its 2 px rule. */
export const ART_W = 210;
export const STRIP_H = 27;
export const BRAND = "Spark";
export const GITHUB = "github.com/juanri7/Sparknotes";

const INK = "#0a0a0a";
const WHITE = "#ffffff";
const RULE = "#cfcfcf";
const BORDER = 2;
/** The right column, past Mur's rule. */
const COL_X = ART_W + BORDER;
const COL_W = CARD_W - BORDER - COL_X;
const STAT_W = COL_W / 3;
const STATS_H = 60;

const SANS = '"Inter Tight", sans-serif';
const MONO = '"IBM Plex Mono", monospace';
const font = (weight: number, px: number, family: string) =>
  `${String(weight)} ${String(px)}px ${family}`;

/** Every face the card draws, to load before painting. */
const FACES = [
  font(800, 14, SANS),
  font(800, 30, SANS),
  font(800, 26, SANS),
  font(600, 12, MONO),
  font(500, 12, MONO),
  font(500, 11, MONO),
  font(500, 10, MONO),
];

/** Where the stats end: the bottom border, or the strip's top. */
const bottomOf = (github: boolean) => CARD_H - BORDER - (github ? STRIP_H : 0);

/** Mur's panel is ART_W less the border on its left (its rule sits at ART_W). */
const PANEL_W = ART_W - BORDER;

/** Mur's square, as big as the panel allows. */
const murSize = (github: boolean) =>
  Math.min(PANEL_W, bottomOf(github) - BAND_H);

function rect(
  ctx: CanvasRenderingContext2D,
  color: string,
  x: number,
  y: number,
  w: number,
  h: number,
) {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

/** `text`, cut with "…" until it fits `max` px in the current font. */
function ellipsize(
  ctx: CanvasRenderingContext2D,
  text: string,
  max: number,
): string {
  if (ctx.measureText(text).width <= max) return text;
  const chars = Array.from(
    new Intl.Segmenter().segment(text),
    (s) => s.segment,
  );
  while (chars.length > 1) {
    chars.pop();
    const cut = `${chars.join("").trimEnd()}…`;
    if (ctx.measureText(cut).width <= max) return cut;
  }
  return "…";
}

/** A chip: outlined, mono 11 px, with an optional colour dot. Returns its width. */
function chip(
  ctx: CanvasRenderingContext2D,
  label: string,
  x: number,
  y: number,
  max: number,
  dot?: string,
): number {
  const PAD = 7;
  const H = 20;
  const DOT = 9;
  const GAP = 5;
  ctx.font = font(500, 11, MONO);
  const lead = dot ? DOT + GAP : 0;
  const text = ellipsize(ctx, label, max - 2 * PAD - 3 - lead);
  const w = Math.ceil(ctx.measureText(text).width) + 2 * PAD + 3 + lead;
  rect(ctx, WHITE, x, y, w, H);
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1.5;
  ctx.strokeRect(x + 0.75, y + 0.75, w - 1.5, H - 1.5);
  const tx = x + 1.5 + PAD;
  if (dot) {
    ctx.fillStyle = dot;
    ctx.beginPath();
    ctx.arc(tx + DOT / 2, y + H / 2, DOT / 2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.fillStyle = INK;
  ctx.textAlign = "left";
  ctx.fillText(text, tx + lead, y + H / 2);
  return w;
}

/** The card for one frame, with `mur` (or nothing) in Mur's panel. */
export function drawCard(
  ctx: CanvasRenderingContext2D,
  card: ShareCard,
  github: boolean,
  mur: CanvasImageSource | null,
): void {
  const bottom = bottomOf(github);
  ctx.save();
  ctx.textBaseline = "middle";
  ctx.letterSpacing = "0px";
  rect(ctx, WHITE, 0, 0, CARD_W, CARD_H);

  // The band, in Mur's colour.
  rect(ctx, card.color.body, 0, 0, CARD_W, BAND_H);
  ctx.fillStyle = onFill(card.color.body);
  ctx.font = font(800, 14, SANS);
  ctx.textAlign = "left";
  ctx.fillText(BRAND, BORDER + 14, (BORDER + BAND_H) / 2);
  ctx.font = font(600, 12, MONO);
  ctx.textAlign = "right";
  ctx.fillText(
    `Edition ${roman(card.edition)} · Level ${String(card.level)}`,
    CARD_W - BORDER - 14,
    (BORDER + BAND_H) / 2,
  );

  // Mur, and the rule beside it.
  const size = murSize(github);
  if (mur) {
    ctx.drawImage(
      mur,
      // Whole pixels: a half-pixel offset smears Mur's outlines.
      BORDER + Math.round((PANEL_W - size) / 2),
      BAND_H + Math.round((bottom - BAND_H - size) / 2),
      size,
      size,
    );
  }
  rect(ctx, INK, ART_W, BAND_H, BORDER, bottom - BAND_H);

  // Name and chips.
  const left = COL_X + 14;
  ctx.fillStyle = INK;
  ctx.font = font(800, 30, SANS);
  ctx.textAlign = "left";
  ctx.fillText("Mur", left, BAND_H + 12 + 15);
  const chipsY = BAND_H + 12 + 30 + 8;
  const room = CARD_W - BORDER - 14 - left;
  const moodW = chip(ctx, card.mood, left, chipsY, Math.min(room, 110));
  chip(
    ctx,
    card.color.name,
    left + moodW + 6,
    chipsY,
    room - moodW - 6,
    card.color.body,
  );

  // Points, notes, actions.
  const top = bottom - STATS_H;
  rect(ctx, INK, COL_X, top - BORDER, COL_W, BORDER);
  const stats: [number, string][] = [
    [card.points, "POINTS"],
    [card.notes, "NOTES"],
    [card.actions, "ACTIONS"],
  ];
  stats.forEach(([n, label], i) => {
    const x = COL_X + STAT_W * i;
    if (i > 0) rect(ctx, RULE, Math.round(x), top, 1, STATS_H);
    const num = String(n);
    let px = 26;
    ctx.font = font(800, px, SANS);
    while (px > 12 && ctx.measureText(num).width > STAT_W - 24) {
      px -= 1;
      ctx.font = font(800, px, SANS);
    }
    ctx.fillStyle = INK;
    ctx.textAlign = "left";
    ctx.fillText(num, x + 12, top + 8 + 13);
    ctx.font = font(500, 10, MONO);
    ctx.letterSpacing = "0.6px";
    ctx.fillText(label, x + 12, top + 8 + 26 + 3 + 6.5);
    ctx.letterSpacing = "0px";
  });

  // The GitHub strip.
  if (github) {
    rect(ctx, INK, 0, bottom, CARD_W, CARD_H - bottom);
    ctx.fillStyle = WHITE;
    const mid = (bottom + CARD_H - BORDER) / 2;
    ctx.font = font(600, 12, MONO);
    ctx.textAlign = "left";
    ctx.fillText("Try Spark", BORDER + 14, mid);
    ctx.font = font(500, 12, MONO);
    ctx.textAlign = "right";
    ctx.fillText(GITHUB, CARD_W - BORDER - 14, mid);
  }

  // The border, last, over everything.
  rect(ctx, INK, 0, 0, CARD_W, BORDER);
  rect(ctx, INK, 0, CARD_H - BORDER, CARD_W, BORDER);
  rect(ctx, INK, 0, 0, BORDER, CARD_H);
  rect(ctx, INK, CARD_W - BORDER, 0, BORDER, CARD_H);
  ctx.restore();
}

/** The card as a looping GIF (Mur's rest, blink and hop) and its first frame as a PNG. */
export async function makeShareGif(
  card: ShareCard,
  github: boolean,
): Promise<{ gif: Uint8Array; png: Uint8Array }> {
  await Promise.all(FACES.map((f) => document.fonts.load(f)));
  const murs = await murFrames({
    look: card.look,
    prestige: card.prestige,
    size: murSize(github),
  });
  const canvas = document.createElement("canvas");
  canvas.width = CARD_W;
  canvas.height = CARD_H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("No canvas");
  const frames: ImageData[] = [];
  let png = new Uint8Array();
  for (const mur of murs) {
    drawCard(ctx, card, github, mur);
    frames.push(ctx.getImageData(0, 0, CARD_W, CARD_H));
    if (frames.length === 1) {
      const blob = await new Promise<Blob | null>((done) => {
        canvas.toBlob(done, "image/png");
      });
      if (!blob) throw new Error("No still");
      png = new Uint8Array(await blob.arrayBuffer());
    }
  }
  return { gif: encodeGif(frames, GIF_DELAY_MS), png };
}
