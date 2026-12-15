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
 * period 46, ...) are boxes. `look` is what Mur wears and `prestige` the
 * Editions finished (the medal); each piece shows only where the size can carry
 * it (`tierOf`: colour and mood from the tray, finish, head, eyes and a pip
 * from the rail, face, neck, back, prop and the medal from the capture window,
 * background and effects from 190px). An id the catalog doesn't know draws
 * nothing. Layer order and placement follow `murSVG` in docs/companion/art/mur-art.js.
 * Peek is cut off at the sticker's base, 86% down the box: put that line on the
 * panel's top edge and Mur rises from behind it.
 *
 * Motion (transform and opacity only):
 * - A pose change crossfades the face and peel (the new pose fades in over the
 *   old one) while the body springs to the new tilt, squash or lift.
 * - One-shots on entering a state: peek rises from the ledge, happy squashes
 *   and hops, celebrate hops three times under confetti, concerned shakes.
 * - Loops, only while the window is visible and focused: idle breathes and
 *   blinks (the restless mood fidgets instead of breathing), reading scans,
 *   sleepy blows a bubble, the star trail twinkles. Zero idle animation otherwise.
 * - Reduced motion (OS setting or `data-motion="reduced"` on <html>): the final
 *   pose, swapped with an 80 ms fade. No springs, no one-shots, no loops.
 *
 * Decorative: aria-hidden, never focusable. State is the caller's call; Mur
 * never returns to idle by itself.
 */
import { useEffect, useId, useState } from "react";
import type { CSSProperties, JSX, ReactNode } from "react";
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
import { COLORS, FINISHES, tone } from "./art/colors.js";
import { ITEMS, tierOf, type DrawKit } from "./art/items.js";
import { Medal, Pip } from "./art/medal.js";
import { MOODS } from "./art/moods.js";
import { confetti, murStates, poses } from "./poses.js";
import type { MurState, Pose } from "./poses.js";
import { rewardFor, type Look, type Slot } from "./progress.js";
import "./mur.css";

export { murStates };
export type { MurState };

export interface MurProps {
  state?: MurState;
  /** px of the square box Mur is drawn in. */
  size?: number;
  /** What Mur wears, by slot. */
  look?: Look;
  /** Editions finished: the medal's numeral (0: no medal). */
  prestige?: number;
  /** "full" animates whatever the OS, the app or the window focus say (the GIF painter's hidden Murs). */
  motion?: "auto" | "full";
}

/** The entry for a saved id, or nothing (unknown ids, and never Object's own keys). */
const known = <T,>(rec: Record<string, T>, id: string | undefined) =>
  id !== undefined && Object.hasOwn(rec, id) ? rec[id] : undefined;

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

/** The sticker: disc, white die-cut edge, a finish's marks, gloss and the peel, cut at `curl` degrees. */
function Sticker({
  pose,
  fade,
  marks,
}: {
  pose: Pose;
  fade: boolean;
  /** Painted inside the disc, so they peel with the flap. */
  marks: ReactNode;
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
      <path d={`${rim}Z`} fill={url("b")} />
      {marks && <g clipPath={url("d")}>{marks}</g>}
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

/** One more drawing stacked in the art's coordinates; nothing when it has nothing to draw. */
const layer = (parts: ReactNode[]): ReactNode =>
  parts.some(Boolean) && (
    <svg viewBox="-26 -34 172 172" focusable="false" className="mur-layer">
      {parts}
    </svg>
  );

/** The white die-cut outline `kit.cut` draws round head pieces (murSVG's `k` filter). */
const dieCut = (id: string): JSX.Element => (
  <defs key="defs">
    <filter
      id={`${id}k`}
      filterUnits="userSpaceOnUse"
      x="-40"
      y="-50"
      width="220"
      height="220"
    >
      <feMorphology
        in="SourceAlpha"
        operator="dilate"
        radius="2.2"
        result="d"
      />
      <feFlood floodColor="#fff" />
      <feComposite in2="d" operator="in" result="w" />
      <feMerge>
        <feMergeNode in="w" />
        <feMergeNode in="SourceGraphic" />
      </feMerge>
    </filter>
  </defs>
);

export function Mur({
  state = "idle",
  size = 40,
  look = {},
  prestige = 0,
  motion = "auto",
}: MurProps): JSX.Element {
  const reduced = useReducedMotion() && motion !== "full";
  const active = useWindowActive() || motion === "full";
  const id = useId();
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

  const tier = tierOf(size);
  const kit: DrawKit = {
    id,
    small: tier === 2,
    cut: (n) => <g filter={`url(#${id}k)`}>{n}</g>,
    color: look.color ?? "red",
  };
  /** The piece worn in `slot`, from tier `from` up. An id the catalog doesn't put in that slot draws nothing. */
  const worn = (slot: Slot, from: number): ReactNode => {
    const item = look[slot];
    const draw =
      tier >= from && item !== undefined && rewardFor(slot, item)
        ? ITEMS[item]
        : undefined;
    return (
      draw && (
        <g key={slot} data-item={item}>
          {draw(kit)}
        </g>
      )
    );
  };
  const finish = tier >= 2 ? known(FINISHES, look.finish) : undefined;
  // Red is today's palette, light and dark: only another colour paints over it.
  const paint = finish
    ? tone(finish.base)
    : look.color === "red"
      ? undefined
      : known(COLORS, look.color);
  const rest = known(MOODS, look.mood);
  const mood = cur === "idle" ? rest : undefined;
  const poseOf = (s: MurState): Pose =>
    s === "idle" && rest ? rest.pose : poses[s];
  const marks = finish && <g data-item={look.finish}>{finish.marks(kit)}</g>;

  const style = {
    width: size,
    height: size,
    ...SPRINGS,
    "--mur-fade": `${String(reduced ? motionReducedMs : FADE_MS)}ms`,
    ...(paint && {
      "--mur-body-hi": paint.hi,
      "--mur-body": paint.body,
      "--mur-body-lo": paint.lo,
    }),
  } as CSSProperties;

  // murSVG's order: background; back, sticker, face, eyes, finish top, head,
  // neck, medal (these tilt and hop with Mur); then prop and effects, unrotated.
  const front = [
    worn("face", 3),
    worn("eyes", 2),
    finish?.top && <g key="top">{kit.cut(finish.top(kit))}</g>,
    worn("head", 2),
    worn("neck", 3),
    prestige >= 1 && tier === 2 && (
      <g key="pip" data-pip={prestige}>
        <Pip n={prestige} />
      </g>
    ),
    prestige >= 1 && tier >= 3 && (
      <g key="medal" data-medal={prestige} transform="translate(-2 -2)">
        <Medal n={prestige} id={id} />
      </g>
    ),
  ];

  return (
    <span
      aria-hidden="true"
      className={mood?.cls ? `mur ${mood.cls}` : "mur"}
      style={style}
      data-state={cur}
      data-mood={mood ? look.mood : undefined}
      data-motion={reduced ? "reduced" : "full"}
      data-loops={active && !reduced ? "" : undefined}
      data-ledge={cur === "peek" || prev === "peek" ? "" : undefined}
    >
      {layer([worn("bg", 4)])}
      <span className="mur-rise">
        <span className="mur-body" style={{ transform: place(poseOf(cur)) }}>
          <span className="mur-act">
            {layer([worn("back", 3)])}
            {prev !== null && (
              <Sticker
                key={prev}
                pose={poseOf(prev)}
                fade={false}
                marks={marks}
              />
            )}
            <Sticker
              key={cur}
              pose={poseOf(cur)}
              fade={prev !== null}
              marks={marks}
            />
            {front.some(Boolean) && layer([dieCut(id), ...front])}
          </span>
        </span>
        {layer([worn("prop", 3), worn("fx", 4)])}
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
