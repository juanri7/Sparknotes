/**
 * Mur's eight poses, transcribed from docs/ux-rebuild/mascots/svg/mur-light-*.svg.
 * A pose is the peel's curl, where the body sits, and a face. The sticker itself
 * (disc, die-cut edge, peel) is drawn from the curl in `Sticker` (index.tsx).
 * Coordinates are the art's: viewBox -26 -34 172 172, sticker circle r54 at (60, 60).
 */
import type { ReactNode } from "react";
import { murPeelCurl } from "@neutron/ui-tokens";

export const murStates = [
  "idle",
  "peek",
  "attentive",
  "happy",
  "reading",
  "concerned",
  "sleepy",
  "celebrate",
] as const;

export type MurState = (typeof murStates)[number];

export interface Pose {
  /** Peel curl in degrees. */
  readonly curl: number;
  /** Lift as a % of the box (the art's units / 172), tilt in degrees, squash scale. */
  readonly y: number;
  readonly r: number;
  readonly sx: number;
  readonly sy: number;
  readonly face: ReactNode;
}

const n = (v: number): number => Math.round(v * 100) / 100;
const ROUND = { strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** White eye, black pupil, one catchlight (offset and size scale with the pupil). */
export function eye(
  cx: number,
  cy: number,
  r: number,
  px: number,
  py: number,
  pr: number,
): ReactNode {
  return (
    <g className="mur-eye">
      <circle cx={cx} cy={cy} r={r} className="mur-fill-edge" />
      <g className="mur-pupil">
        <circle cx={px} cy={py} r={pr} className="mur-fill-ink" />
        <circle
          cx={n(px + 0.349 * pr)}
          cy={n(py - 0.38 * pr)}
          r={n(0.26 * pr)}
          className="mur-fill-edge"
        />
      </g>
    </g>
  );
}

export const line = (d: string, w: number): ReactNode => (
  <path
    d={d}
    fill="none"
    className="mur-stroke-ink"
    strokeWidth={w}
    {...ROUND}
  />
);

const grinEyes = (
  <>
    {line("M31 56Q42 40 53 56", 5.5)}
    {line("M62 56Q73 40 84 56", 5.5)}
  </>
);

// Curls other than the four named in DESIGN.md (peek 56, reading 62, concerned
// 40, celebrate 104) are read off the art.
export const poses: Record<MurState, Pose> = {
  idle: {
    curl: murPeelCurl.rest,
    y: 0,
    r: 0,
    sx: 1,
    sy: 1,
    face: (
      <>
        {eye(42, 50, 13, 43, 52, 6.5)}
        {eye(73, 50, 13, 74, 52, 6.5)}
        {line("M50 77Q58 83 67 77", 4.5)}
      </>
    ),
  },
  peek: {
    curl: 56,
    y: n((40 / 172) * 100),
    r: 0,
    sx: 1,
    sy: 1,
    face: (
      <>
        {eye(44, 52, 11.5, 44, 48, 5.5)}
        {eye(74, 52, 11.5, 74, 48, 5.5)}
        {line("M54 77H66", 4.5)}
      </>
    ),
  },
  attentive: {
    curl: murPeelCurl.listening,
    y: 0,
    r: -6,
    sx: 1,
    sy: 1,
    face: (
      <>
        {eye(44, 52, 13, 40.5, 56.5, 6)}
        {eye(74, 52, 13, 70.5, 56.5, 6)}
        <circle cx="56" cy="79" r="4" className="mur-fill-ink" />
      </>
    ),
  },
  happy: {
    curl: murPeelCurl.happy,
    y: 0,
    r: 0,
    sx: 1.05,
    sy: 0.95,
    face: (
      <>
        {grinEyes}
        <path d="M40 67H70A15 15 0 0 1 40 67Z" className="mur-fill-ink" />
      </>
    ),
  },
  reading: {
    curl: 62,
    y: 0,
    r: 0,
    sx: 1,
    sy: 1,
    face: (
      <>
        {eye(44, 53, 12, 48.5, 56, 5.5)}
        {eye(74, 53, 12, 78.5, 56, 5.5)}
        <path d="M32.04 52A12 12 0 0 1 55.96 52Z" className="mur-fill-body" />
        <path d="M32.04 52H55.96" className="mur-stroke-ink" strokeWidth="3" />
        <path d="M62.04 52A12 12 0 0 1 85.96 52Z" className="mur-fill-body" />
        <path d="M62.04 52H85.96" className="mur-stroke-ink" strokeWidth="3" />
        {line("M55 79H67", 4.5)}
      </>
    ),
  },
  concerned: {
    curl: 40,
    y: 0,
    r: 0,
    sx: 1.05,
    sy: 0.94,
    face: (
      <>
        {eye(44, 54, 11, 44, 52, 3.8)}
        {eye(74, 54, 11, 74, 52, 3.8)}
        {line("M31 41L55 33", 4.5)}
        {line("M63 33L87 41", 4.5)}
        {line("M47 81Q52.5 74 58 81T69 81", 4.5)}
      </>
    ),
  },
  sleepy: {
    curl: murPeelCurl.asleep,
    y: 0,
    r: 8,
    sx: 0.97,
    sy: 0.95,
    face: (
      <>
        {line("M33 54Q44 63 55 54", 5)}
        {line("M63 54Q74 63 85 54", 5)}
        <circle cx="59" cy="78" r="2.6" className="mur-fill-ink" />
        <g className="mur-bubble">
          <circle
            cx="67"
            cy="83"
            r="9"
            className="mur-stroke-edge"
            fill="#fff"
            fillOpacity=".22"
            strokeWidth="2.4"
          />
          <path
            d="M62.5 80.5Q64 77.5 67.5 77"
            fill="none"
            className="mur-stroke-edge"
            strokeWidth="1.8"
            strokeLinecap="round"
            opacity=".85"
          />
        </g>
      </>
    ),
  },
  celebrate: {
    curl: 104,
    y: 0,
    r: 0,
    sx: 1,
    sy: 1,
    face: (
      <>
        {grinEyes}
        <path d="M38 66H72A17 17 0 0 1 38 66Z" className="mur-fill-ink" />
      </>
    ),
  },
};

/** Black confetti (two red pieces) around a celebrating Mur. */
export const confetti = (
  <g className="mur-confetti-g">
    <rect
      x="-16"
      y="6"
      width="7"
      height="7"
      transform="rotate(20 -12 10)"
      fill="currentColor"
    />
    <path d="M-12 46l7 12h-14z" fill="currentColor" />
    <circle cx="-10" cy="90" r="3.5" fill="currentColor" />
    <path d="M128 0l7 12h-14z" fill="currentColor" />
    <rect
      x="128"
      y="40"
      width="7"
      height="7"
      transform="rotate(-25 132 44)"
      fill="currentColor"
    />
    <circle cx="132" cy="84" r="3.5" className="mur-fill-body" />
    <rect
      x="48"
      y="-30"
      width="7"
      height="7"
      transform="rotate(40 52 -26)"
      className="mur-fill-body"
    />
    <rect
      x="90"
      y="-24"
      width="5"
      height="5"
      transform="rotate(15 92 -22)"
      fill="#8A8A8A"
    />
  </g>
);
