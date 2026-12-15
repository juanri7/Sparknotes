/* eslint-disable @typescript-eslint/restrict-template-expressions -- SVG path data and transforms are numbers by nature. */
/** Mur's colours and finishes, transcribed from docs/companion/art/mur-art.js. */
import type { ReactNode } from "react";
import { INK, RAD, calyx, r2, type DrawKit } from "./shapes.js";

function mix(hex: string, to: string, t: number): string {
  const a = parseInt(hex.slice(1), 16);
  const b = parseInt(to.slice(1), 16);
  const c = (s: number) =>
    Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return (
    "#" + ((1 << 24) + (c(16) << 16) + (c(8) << 8) + c(0)).toString(16).slice(1)
  );
}

/** The three gradient stops of a colour, from its body hex. */
export const tone = (
  hex: string,
): { hi: string; body: string; lo: string } => ({
  hi: mix(hex, "#ffffff", 0.18),
  body: hex,
  lo: mix(hex, "#000000", 0.2),
});

export const COLORS: Record<
  string,
  { name: string; hi: string; body: string; lo: string }
> = {
  red: { name: "Red", hi: "#F2512F", body: "#E12B0E", lo: "#B91E06" },
  ocean: { name: "Ocean", ...tone("#1E6FD9") },
  forest: { name: "Forest", ...tone("#15803D") },
  purple: { name: "Purple", ...tone("#9333EA") },
  bubblegum: { name: "Bubblegum", ...tone("#EC4899") },
  cobalt: { name: "Cobalt", ...tone("#2563EB") },
  grass: { name: "Grass", ...tone("#16A34A") },
};

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (s: number) => {
    const c = ((n >> s) & 255) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(16) + 0.7152 * lin(8) + 0.0722 * lin(0);
}

/** The text colour that reads best on a fill: white, or the app's ink. */
export function onFill(hex: string): "#ffffff" | "#0a0a0a" {
  const l = luminance(hex);
  // (1.05 / (l + .05)) is white's contrast; ((l + .05) / .0503) is ink's.
  return 1.05 / (l + 0.05) >= (l + 0.05) / (luminance("#0a0a0a") + 0.05)
    ? "#ffffff"
    : "#0a0a0a";
}

/**
 * Mur's colour is the app's accent, and text on an accent fill follows it
 * (`--accent-ink`: white or ink, whichever contrasts more). Red is
 * gallery.css's own, so it (and no colour at all) hands both back; any other
 * colour sets both inline.
 */
export function applyAccent(root: HTMLElement, color?: string): void {
  const body = color === undefined ? undefined : COLORS[color]?.body;
  if (body && color !== "red") {
    root.style.setProperty("--accent", body);
    root.style.setProperty("--accent-ink", onFill(body));
  } else {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-ink");
  }
}

const SEEDS: ReadonlyArray<readonly [number, number]> = [
  [-150, 35],
  [-118, 37],
  [-90, 31],
  [-62, 37],
  [-30, 35],
  [160, 35],
  [192, 37],
  [128, 37],
  [100, 35],
];

/** A base colour plus marks painted inside the disc (they peel with the flap); `top` is drawn over the head. */
export const FINISHES: Record<
  string,
  {
    name: string;
    base: string;
    marks: (k: DrawKit) => ReactNode;
    top?: (k: DrawKit) => ReactNode;
  }
> = {
  watermelon: {
    name: "Watermelon",
    base: "#F2617A",
    marks: (k) => (
      <>
        <circle
          cx="60"
          cy="60"
          r="51"
          fill="none"
          stroke="#1F6B2A"
          strokeWidth="6"
        />
        <circle
          cx="60"
          cy="60"
          r="46.6"
          fill="none"
          stroke="#7CC24E"
          strokeWidth="3"
        />
        <circle
          cx="60"
          cy="60"
          r="43.2"
          fill="none"
          stroke="#EEF8D6"
          strokeWidth="4"
        />
        {k.small
          ? null
          : SEEDS.map(([a, r]) => (
              <g
                key={a}
                transform={`translate(${r2(60 + r * Math.cos(a * RAD))} ${r2(60 + r * Math.sin(a * RAD))}) rotate(${a - 90})`}
              >
                <path
                  d="M0 -4.8C2.7 -2.2 3.2 1.6 0 3.8C-3.2 1.6 -2.7 -2.2 0 -4.8Z"
                  fill={INK}
                />
                <ellipse
                  cx="1"
                  cy=".8"
                  rx=".8"
                  ry="1.3"
                  fill="#fff"
                  opacity=".55"
                />
              </g>
            ))}
      </>
    ),
  },
  strawberry: {
    name: "Strawberry",
    base: "#E2263B",
    top: () =>
      calyx(60, 9, 1, {
        n: 7,
        len: 22,
        w: 6.5,
        sy: 0.42,
        dark: "#1E7A34",
        light: "#36A852",
        stem: 0.7,
      }),
    marks: (k) => {
      if (k.small) return null;
      const seeds: ReactNode[] = [];
      for (let row = 0, y = 20; y <= 104; row++, y += 11) {
        for (let x = 14 + (row % 2) * 7; x <= 106; x += 14) {
          if ((x - 60) ** 2 + (y - 60) ** 2 > 45 ** 2) continue;
          if (((x - 59) / 36) ** 2 + ((y - 60) / 27) ** 2 < 1) continue; // leave the face clear
          seeds.push(
            <g key={`${x},${y}`} transform={`translate(${x} ${y})`}>
              <path
                d="M-2.6 2.4Q0 4.6 2.6 2.4"
                fill="none"
                stroke="#A3101E"
                strokeWidth="1"
                strokeLinecap="round"
              />
              <ellipse rx="1.5" ry="2.3" fill="#FFD34D" />
            </g>,
          );
        }
      }
      return seeds;
    },
  },
};
