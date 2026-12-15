/**
 * Mur's frames for the share card, and the GIF encoder (shareCard.ts draws the
 * card around them). Main window only: load it with a dynamic import() (the
 * capture window's JS budget has no room for gifenc).
 *
 * Two hidden Murs (resting, happy) have their CSS animations paused and seeked
 * to each frame's time; the .mur element is cloned with computed styles inlined
 * into an SVG foreignObject, drawn onto a canvas and read back. Needs a real
 * browser (canvas, getAnimations): jsdom only covers the timeline and encoder.
 */
import { createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { GIFEncoder, nearestColorIndex, quantize } from "gifenc";
import { Mur, type Look } from "@neutron/ui-companion";

export const GIF_DELAY_MS = 80;

type Frame = Pick<ImageData, "data" | "width" | "height">;

/** Which Mur each frame shows and how far into its animations: a rest through the blink (closed at 97% of 6000 ms), then the 440 ms hop. */
export const GIF_TIMELINE: readonly { state: "idle" | "happy"; at: number }[] =
  [
    ...Array.from({ length: 14 }, (_, k) => ({
      state: "idle" as const,
      at: 4780 + GIF_DELAY_MS * k,
    })),
    ...Array.from({ length: 10 }, (_, k) => ({
      state: "happy" as const,
      at: GIF_DELAY_MS * k,
    })),
  ];

/**
 * Each pixel's nearest palette entry, decided per exact colour. gifenc's own
 * applyPalette caches by a 16-bit (RGB565) bucket, so the first colour seen in a bucket
 * decides for all of it: a near-white edge on the band's text turned the
 * card's white lavender.
 */
export function toPalette(
  rgba: Uint8Array | Uint8ClampedArray,
  palette: readonly number[][],
  /** Colours already looked up; share one across frames with one palette. */
  seen = new Map<number, number>(),
): Uint8Array {
  const out = new Uint8Array(rgba.length / 4);
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    const r = rgba[i] ?? 0;
    const g = rgba[i + 1] ?? 0;
    const b = rgba[i + 2] ?? 0;
    const key = (r << 16) | (g << 8) | b;
    let at = seen.get(key);
    if (at === undefined) {
      at = nearestColorIndex(palette as number[][], [r, g, b]);
      seen.set(key, at);
    }
    out[p] = at;
  }
  return out;
}

/** One GIF over all frames' colours together, so none flicker; loops forever. */
export function encodeGif(
  frames: readonly Frame[],
  delayMs: number,
): Uint8Array {
  const all = new Uint8Array(frames.reduce((n, f) => n + f.data.length, 0));
  let at = 0;
  for (const f of frames) {
    all.set(f.data, at);
    at += f.data.length;
  }
  const palette = quantize(all, 256);
  const seen = new Map<number, number>();
  const gif = GIFEncoder();
  frames.forEach((f, i) => {
    gif.writeFrame(toPalette(f.data, palette, seen), f.width, f.height, {
      delay: delayMs,
      repeat: 0,
      ...(i === 0 && { palette }),
    });
  });
  gif.finish();
  return gif.bytes();
}

/** Computed properties that carry Mur's look (the full set is ~10x the SVG and time). */
const COPIED = [
  "display",
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "color",
  "flex",
  "vertical-align",
  "transform",
  "transform-origin",
  "transform-box",
  "translate",
  "rotate",
  "scale",
  "opacity",
  "visibility",
  "filter",
  "clip-path",
  "mix-blend-mode",
  "fill",
  "fill-opacity",
  "fill-rule",
  "clip-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stop-color",
  "stop-opacity",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
] as const;

/** A copy of `src` with its computed styles inline, frozen at the animations' current time. */
function frozenClone(src: Element): Element {
  const clone = src.cloneNode(true) as Element;
  const from = [src, ...src.querySelectorAll("*")];
  const to = [clone, ...clone.querySelectorAll("*")];
  from.forEach((s, i) => {
    const t = to[i] as HTMLElement | undefined;
    if (!t) return;
    const computed = getComputedStyle(s);
    t.removeAttribute("class");
    t.removeAttribute("style");
    const style = t.style;
    for (const p of COPIED) style.setProperty(p, computed.getPropertyValue(p));
    style.setProperty("animation", "none");
    style.setProperty("transition", "none");
  });
  return clone;
}

/** One frame: Mur, frozen as it stands, on a white `size` square. */
async function paint(src: Element, size: number): Promise<HTMLCanvasElement> {
  const px = String(size);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}"><foreignObject width="${px}" height="${px}">${new XMLSerializer().serializeToString(frozenClone(src))}</foreignObject></svg>`;
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("No canvas");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, size, size);
  ctx.drawImage(img, 0, 0);
  return canvas;
}

const nextFrame = (): Promise<void> =>
  new Promise((done) => {
    requestAnimationFrame(() => {
      done();
    });
  });

/** The off-screen host for the hidden Murs. Pinned to the light theme: the GIF's card is white, so the app's dark Mur tokens must not reach it. */
export function hiddenHost(): HTMLDivElement {
  const host = document.createElement("div");
  host.dataset["theme"] = "light";
  host.style.cssText = "position:fixed;left:-10000px;top:0;pointer-events:none";
  return host;
}

/** Mur's frames along GIF_TIMELINE (a rest, a blink, a hop), each a white `size` square. */
export async function murFrames(opts: {
  look: Look;
  prestige: number;
  size: number;
}): Promise<HTMLCanvasElement[]> {
  const { size, ...art } = opts;
  const host = hiddenHost();
  document.body.append(host);
  const root = createRoot(host);
  try {
    const mur = (state: "idle" | "happy") =>
      createElement(Mur, { state, size, motion: "full", ...art });
    root.render(createElement(Fragment, null, mur("idle"), mur("happy")));
    await nextFrame();
    await nextFrame();
    const els = host.querySelectorAll(".mur");
    const [idle, happy] = els.length === 2 ? els : [];
    if (!idle || !happy) throw new Error("Mur did not render");
    const anims = {
      idle: idle.getAnimations({ subtree: true }),
      happy: happy.getAnimations({ subtree: true }),
    };
    for (const a of [...anims.idle, ...anims.happy]) a.pause();

    const frames: HTMLCanvasElement[] = [];
    for (const { state, at } of GIF_TIMELINE) {
      for (const a of anims[state]) {
        // Loops wrap on their own cycle; the one-shot hop just runs out.
        const cycle = a.effect?.getComputedTiming().duration;
        a.currentTime =
          state === "idle" && typeof cycle === "number" ? at % cycle : at;
      }
      frames.push(await paint(state === "idle" ? idle : happy, size));
    }
    return frames;
  } finally {
    root.unmount();
    host.remove();
  }
}
