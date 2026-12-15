/* eslint-disable @typescript-eslint/restrict-template-expressions -- SVG path data and transforms are numbers by nature. */
/** Shared art helpers: Mur's two fixed colours, the drawing kit, and the shapes more than one piece uses. */
import type { ReactNode } from "react";

export const INK = "#0A0A0A";
export const EDGE = "#fff";
export const RAD = Math.PI / 180;
export const r2 = (v: number): number => Math.round(v * 100) / 100;

/** What an item needs to draw itself. `cut` is the white die-cut outline; `small` the 40px rail. */
export interface DrawKit {
  /** Prefixes every gradient, filter and clip id this drawing defines. */
  id: string;
  small: boolean;
  cut: (n: ReactNode) => ReactNode;
  /** The look's colour id (the crate label prints its name). */
  color: string;
}

export function starPts(
  cx: number,
  cy: number,
  ro: number,
  ri: number,
  n: number,
  flat = 1,
): string {
  const p: string[] = [];
  for (let k = 0; k < n * 2; k++) {
    const a = (-90 + (k * 180) / n) * RAD;
    const r = k % 2 ? ri : ro;
    p.push(`${r2(cx + r * Math.cos(a))},${r2(cy + r * Math.sin(a) * flat)}`);
  }
  return p.join(" ");
}

/** 40px rail version: one bold star and a stem. */
export const calyxSimple = (cx: number, cy: number, s = 1): ReactNode => (
  <>
    <polygon points={starPts(cx, cy, 17 * s, 6 * s, 5, 0.55)} fill="#2E8B3E" />
    <rect
      x={cx - 2.5}
      y={cy - 13 * s}
      width="5"
      height={12 * s}
      rx="2.5"
      fill="#2E6B2E"
    />
  </>
);

interface CalyxOpts {
  n?: number;
  len?: number;
  w?: number;
  sy?: number;
  dark?: string;
  light?: string;
  stem?: number;
}
/** A tomato or strawberry calyx seen from the front: sepals radiate in a flattened ring, the back ones darker. */
export function calyx(
  cx: number,
  cy: number,
  s = 1,
  {
    n = 6,
    len = 18,
    w = 5,
    sy = 0.5,
    dark = "#2E6B2E",
    light = "#3FA34D",
    stem = 1,
  }: CalyxOpts = {},
): ReactNode {
  const L = len * s;
  const H = w * s;
  const sep = (a: number, fill: string) => (
    <path
      key={a}
      d={`M0 ${r2(-H * 0.55)}Q${r2(L * 0.55)} ${r2(-H * 1.1)} ${r2(L)} ${r2(H * 0.25)}Q${r2(L * 0.5)} ${r2(H * 0.9)} 0 ${r2(H * 0.55)}Z`}
      fill={fill}
      transform={`rotate(${r2(a)})`}
    />
  );
  const angles = Array.from({ length: n }, (_, i) => -78 + (i * 360) / n);
  const back = angles.filter((a) => Math.sin(a * RAD) < 0);
  const front = angles.filter((a) => Math.sin(a * RAD) >= 0);
  return (
    <>
      <g transform={`translate(${cx} ${cy}) scale(1 ${sy})`}>
        {back.map((a) => sep(a, dark))}
        {front.map((a) => sep(a, light))}
      </g>
      <ellipse cx={cx} cy={cy} rx={r2(4 * s)} ry={r2(2.4 * s)} fill={dark} />
      {stem ? (
        <path
          d={`M${cx} ${cy}q${r2(-1 * s)} ${r2(-7 * s * stem)} ${r2(2.5 * s)} ${r2(-11 * s * stem)}`}
          fill="none"
          stroke={dark}
          strokeWidth={r2(4.5 * s)}
          strokeLinecap="round"
        />
      ) : null}
    </>
  );
}
