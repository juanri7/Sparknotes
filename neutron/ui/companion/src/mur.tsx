/**
 * Mur, the Gallery companion (DESIGN.md > Companion).
 *
 * BUDGET: Mur ships inside the capture window (JS <= 100 KB gzip), so it is
 * code-drawn SVG plus CSS, no Lottie, no images, no motion runtime. Imports:
 * react, the tokens' numbers and the spring/reduced-motion helpers.
 *
 * Needs `@neutron/ui-tokens/gallery.css` loaded (the --mur-* palette, the
 * --companion-* loop values and the dark theme).
 *
 * `size` is the px box the art is drawn in (viewBox -26 -34 172 172), so the
 * sticker itself is about 70% of it: DESIGN.md's Mur sizes (rail 40, capture 72,
 * period 46, ...) are boxes. `stage` (1-4: Sticker, Foil edge, Layered, Holo)
 * draws the evolution; pass it only where it is legible (190px and up).
 * Peek is cut off at the sticker's base, 86% down the box: put that line on the
 * panel's top edge and Mur rises from behind it.
 *
 * Motion (transform and opacity only):
 * - A pose change crossfades the face and peel (the new pose fades in over the
 *   old one) while the body springs to the new tilt, squash or lift.
 * - One-shots on entering a state: peek rises from the ledge, happy squashes
 *   and hops, celebrate hops three times under confetti, concerned shakes.
 * - Loops, only while the window is visible and focused: idle breathes and
 *   blinks, reading scans, sleepy blows a bubble. Zero idle animation otherwise.
 * - Reduced motion (OS setting or `data-motion="reduced"` on <html>): the final
 *   pose, swapped with an 80 ms fade. No springs, no one-shots, no loops.
 *
 * Decorative: aria-hidden, never focusable. State is the caller's call; Mur
 * never returns to idle by itself.
 */
import { useEffect, useId, useState } from "react";
import type { CSSProperties, JSX } from "react";
import {
  springCss,
  useReducedMotion,
  useWindowActive,
} from "@neutron/ui-motion";
import {
  companionPeek,
  motionReducedMs,
  motionSprings,
} from "@neutron/ui-tokens";
import { confetti, murStates, poses } from "./poses.js";
import type { MurState, Pose } from "./poses.js";
import "./mur.css";

export { murStates };
export type { MurState };

export type CompanionStage = 1 | 2 | 3 | 4;

export interface MurProps {
  state?: MurState;
  /** px of the square box Mur is drawn in. */
  size?: number;
  /** Evolution stage (1-4); stage art only shows where it is legible. */
  stage?: CompanionStage;
}

const FADE_MS = 130;
/** The outgoing pose stays under the new one until the body spring has landed. */
const HOLD_MS = 450;

const move = springCss(motionSprings.settle);
const rise = springCss(companionPeek);
const SPRINGS = {
  "--mur-move-ms": `${String(move.durationMs)}ms`,
  "--mur-move-ease": move.easing,
  "--mur-peek-ms": `${String(rise.durationMs)}ms`,
  "--mur-peek-ease": rise.easing,
};

const R = 54;
const RAD = Math.PI / 180;
const r2 = (v: number): number => Math.round(v * 100) / 100;

/** The sticker: disc, white die-cut edge, gloss and the peel, cut at `curl` degrees. */
function Sticker({
  pose,
  fade,
  stage,
}: {
  pose: Pose;
  fade: boolean;
  stage: CompanionStage;
}): JSX.Element {
  const id = useId().replace(/\W/g, "");
  const from = (45 - pose.curl / 2) * RAD;
  const to = (45 + pose.curl / 2) * RAD;
  const [px, py] = [r2(60 + R * Math.cos(from)), r2(60 + R * Math.sin(from))];
  const [qx, qy] = [r2(60 + R * Math.cos(to)), r2(60 + R * Math.sin(to))];
  const rim = `M${String(px)} ${String(py)}A54 54 0 1 0 ${String(qx)} ${String(qy)}`;
  const peel = `M${String(px)} ${String(py)}A54 54 0 0 1 ${String(qx)} ${String(qy)}`;
  // The cut is a chord square to the diagonal; this keeps the die-cut edge off it.
  const chord = R * Math.cos((pose.curl / 2) * RAD);
  const url = (part: string): string => `url(#${id}${part})`;
  return (
    <svg
      viewBox="-26 -34 172 172"
      focusable="false"
      className={fade ? "mur-layer mur-layer-in" : "mur-layer"}
    >
      <defs>
        <radialGradient id={`${id}b`} cx="32%" cy="26%" r="90%">
          <stop offset="0" style={{ stopColor: "var(--mur-body-hi)" }} />
          <stop offset=".55" style={{ stopColor: "var(--mur-body)" }} />
          <stop offset="1" style={{ stopColor: "var(--mur-body-lo)" }} />
        </radialGradient>
        <linearGradient
          id={`${id}p`}
          gradientUnits="userSpaceOnUse"
          x1={px}
          y1={py}
          x2="90"
          y2="90"
        >
          <stop offset="0" style={{ stopColor: "var(--mur-peel)" }} />
          <stop offset=".5" style={{ stopColor: "var(--mur-peel-mid)" }} />
          <stop offset="1" style={{ stopColor: "var(--mur-peel-lo)" }} />
        </linearGradient>
        <linearGradient
          id={`${id}g`}
          gradientUnits="userSpaceOnUse"
          x1="10"
          y1="10"
          x2="70"
          y2="70"
        >
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset=".45" stopColor="#fff" stopOpacity=".14" />
          <stop offset=".62" stopColor="#fff" stopOpacity="0" />
        </linearGradient>
        <clipPath id={`${id}d`}>
          <path d={`${rim}Z`} />
        </clipPath>
        <linearGradient id={`${id}m`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#F6F6F6" />
          <stop offset=".5" stopColor="#9C9C9C" />
          <stop offset="1" stopColor="#EDEDED" />
        </linearGradient>
        <clipPath id={`${id}e`}>
          <rect
            x="-200"
            y="-200"
            width={260 + chord}
            height="400"
            transform="rotate(45 60 60)"
          />
        </clipPath>
      </defs>
      {stage >= 3 && (
        // Layered: a black sticker underneath, offset up and left.
        <>
          <circle
            cx="50"
            cy="54"
            r="54"
            className="mur-fill-edge mur-stroke-edge"
            strokeWidth="12"
          />
          <circle cx="50" cy="54" r="53" fill="#0A0A0A" />
          <circle
            cx="50"
            cy="54"
            r="49"
            fill="none"
            stroke="#fff"
            strokeOpacity=".35"
            strokeWidth="1"
          />
        </>
      )}
      <path d={`${rim}Z`} className="mur-shadow" transform="translate(1.5 3)" />
      <path d={`${rim}Z`} className="mur-fill-edge" />
      <g clipPath={url("e")}>
        <path
          d={rim}
          fill="none"
          className="mur-stroke-edge"
          strokeWidth="12"
        />
      </g>
      {stage >= 2 && (
        // Foil edge: a silver hairline round the die-cut edge.
        <g clipPath={url("e")}>
          <circle
            cx="60"
            cy="60"
            r="61.6"
            fill="none"
            stroke={url("m")}
            strokeWidth="1.5"
          />
        </g>
      )}
      <path d={`${rim}Z`} fill={url("b")} />
      <g clipPath={url("d")}>
        <rect x="-10" y="-10" width="140" height="140" fill={url("g")} />
      </g>
      <path
        d={`${peel}Z`}
        fill="#000"
        opacity=".28"
        transform="translate(-1 -2.5)"
      />
      <path d={`${peel}Z`} fill={url("p")} />
      <path
        d={peel}
        fill="none"
        className="mur-stroke-edge"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
      <path
        d={`M${String(px)} ${String(py)}L${String(qx)} ${String(qy)}`}
        className="mur-stroke-edge"
        strokeOpacity=".4"
        strokeWidth="1.4"
      />
      {pose.face}
    </svg>
  );
}

// Tilt and lift about the disc's centre, squash about the sticker's base.
const PIVOT = 31.4; // (base y - centre y) / 172, in %
const place = ({ y, r, sx, sy }: Pose): string =>
  `translateY(${String(y)}%) rotate(${String(r)}deg) translateY(${String(PIVOT)}%) scale(${String(sx)}, ${String(sy)}) translateY(${String(-PIVOT)}%)`;

export function Mur({
  state = "idle",
  size = 40,
  stage = 1,
}: MurProps): JSX.Element {
  const reduced = useReducedMotion();
  const active = useWindowActive();
  const [shown, setShown] = useState<{ cur: MurState; prev: MurState | null }>({
    cur: state,
    prev: null,
  });
  if (shown.cur !== state) setShown({ cur: state, prev: shown.cur });
  const { cur, prev } = shown;

  useEffect(() => {
    if (prev === null) return undefined;
    const t = setTimeout(
      () => {
        setShown((s) => (s.cur === cur ? { cur, prev: null } : s));
      },
      reduced ? motionReducedMs : HOLD_MS,
    );
    return () => {
      clearTimeout(t);
    };
  }, [cur, prev, reduced]);

  const style = {
    width: size,
    height: size,
    ...SPRINGS,
    "--mur-fade": `${String(reduced ? motionReducedMs : FADE_MS)}ms`,
  } as CSSProperties;

  return (
    <span
      aria-hidden="true"
      className="mur"
      style={style}
      data-state={cur}
      data-stage={stage}
      data-motion={reduced ? "reduced" : "full"}
      data-loops={active && !reduced ? "" : undefined}
      data-ledge={cur === "peek" || prev === "peek" ? "" : undefined}
    >
      <span className="mur-rise">
        <span className="mur-body" style={{ transform: place(poses[cur]) }}>
          <span className="mur-act">
            {prev !== null && (
              <Sticker
                key={prev}
                pose={poses[prev]}
                fade={false}
                stage={stage}
              />
            )}
            <Sticker
              key={cur}
              pose={poses[cur]}
              fade={prev !== null}
              stage={stage}
            />
          </span>
        </span>
        {cur === "celebrate" && (
          <svg
            viewBox="-26 -34 172 172"
            focusable="false"
            className="mur-layer"
          >
            {confetti}
          </svg>
        )}
      </span>
    </span>
  );
}
