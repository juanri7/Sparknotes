/** Mur's eleven drawn moods, transcribed from docs/companion/art/mur-art.js. Faces follow the theme like today's poses. */
import type { Pose } from "../poses.js";
import { eye, line } from "../poses.js";

const grin = (
  <>
    {line("M31 56Q42 40 53 56", 5.5)}
    {line("M62 56Q73 40 84 56", 5.5)}
  </>
);
const happyMouth = (
  <path d="M40 67H70A15 15 0 0 1 40 67Z" className="mur-fill-ink" />
);
const lid = (d: string) => <path d={d} className="mur-fill-body" />;
const dot = (cx: number, cy: number, r: number) => (
  <circle cx={cx} cy={cy} r={r} className="mur-fill-ink" />
);

const mood = (
  name: string,
  curl: number,
  r: number,
  sx: number,
  sy: number,
  face: Pose["face"],
  cls?: string,
): { name: string; pose: Pose; cls?: string } => ({
  name,
  pose: { curl, y: 0, r, sx, sy, face },
  ...(cls ? { cls } : {}),
});

/** `cls` (restless) is a CSS class for the whole drawing; its keyframes live in mur.css. */
export const MOODS: Record<string, { name: string; pose: Pose; cls?: string }> =
  {
    happy: mood(
      "Happy",
      96,
      0,
      1.05,
      0.95,
      <>
        {grin}
        {happyMouth}
      </>,
    ),
    curious: mood(
      "Curious",
      78,
      -6,
      1,
      1,
      <>
        {eye(44, 52, 13, 40.5, 56.5, 6)}
        {eye(74, 52, 13, 70.5, 56.5, 6)}
        {dot(56, 79, 4)}
      </>,
    ),
    sad: mood(
      "Sad",
      40,
      0,
      1,
      0.97,
      <>
        {eye(43, 55, 12, 43, 60, 5.5)}
        {eye(75, 55, 12, 75, 60, 5.5)}
        {lid("M27 38H59V45L27 54Z")}
        {lid("M59 38H91V54L59 45Z")}
        {line("M31 52L56 45.5", 3.5)}
        {line("M62 45.5L87 52", 3.5)}
        {line("M49 83Q58 75 67 83", 4.5)}
      </>,
    ),
    scared: mood(
      "Scared",
      30,
      0,
      0.97,
      1.03,
      <>
        {eye(42, 52, 14.5, 42, 52, 2.6)}
        {eye(76, 52, 14.5, 76, 52, 2.6)}
        {line("M45 82Q49.5 76 54 82T63 82T72 82", 4.5)}
        {line("M-8 38l-7 3", 3)}
        {line("M-9 52l-8 0", 3)}
        {line("M128 38l7 3", 3)}
      </>,
    ),
    nervous: mood(
      "Nervous",
      40,
      0,
      1.05,
      0.94,
      <>
        {eye(44, 54, 11, 47, 52, 3.8)}
        {eye(74, 54, 11, 77, 52, 3.8)}
        {line("M31 41L55 33", 4.5)}
        {line("M63 33L87 41", 4.5)}
        {line("M47 81Q52.5 74 58 81T69 81", 4.5)}
        <path
          d="M99 16c-4 6-6 9-6 12a6 6 0 0 0 12 0c0-3-2-6-6-12z"
          fill="#8EC5FF"
          className="mur-stroke-edge"
          strokeWidth="2.5"
          paintOrder="stroke"
        />
      </>,
    ),
    restless: mood(
      "Restless",
      66,
      0,
      1,
      1,
      <>
        {eye(42, 50, 13, 46, 50, 6.5)}
        {eye(73, 50, 13, 77, 50, 6.5)}
        {line("M51 79H67", 4.5)}
      </>,
      "restless",
    ),
    asleep: mood(
      "Asleep",
      30,
      8,
      0.97,
      0.95,
      <>
        {line("M33 54Q44 63 55 54", 5)}
        {line("M63 54Q74 63 85 54", 5)}
        {dot(59, 78, 2.6)}
        <circle
          cx="67"
          cy="83"
          r="9"
          className="mur-stroke-edge"
          fill="#fff"
          fillOpacity=".22"
          strokeWidth="2.4"
        />
      </>,
    ),
    chilling: mood(
      "Chilling",
      100,
      4,
      1,
      1,
      <>
        {eye(43, 52, 12, 44, 52, 5.5)}
        {eye(74, 52, 12, 75, 52, 5.5)}
        {lid("M29 36H58V49H29Z")}
        {lid("M60 36H89V49H60Z")}
        {line("M31 49H56", 3.5)}
        {line("M62 49H87", 3.5)}
        {line("M48 77Q59 84 70 74", 4.5)}
      </>,
    ),
    surprised: mood(
      "Surprised",
      104,
      0,
      1,
      1.03,
      <>
        {eye(42, 50, 14, 42, 50, 3.2)}
        {eye(76, 50, 14, 76, 50, 3.2)}
        {line("M30 30Q41 22 52 27", 4)}
        {line("M66 27Q77 22 88 30", 4)}
        <ellipse cx="59" cy="82" rx="6" ry="8" className="mur-fill-ink" />
      </>,
    ),
    thinking: mood(
      "Thinking",
      66,
      -4,
      1,
      1,
      <>
        {eye(43, 52, 12, 39, 47, 5.5)}
        {eye(74, 52, 12, 70, 47, 5.5)}
        {line("M58 80H68", 4.5)}
        {dot(104, 12, 3)}
        {dot(113, 2, 4.5)}
      </>,
    ),
    proud: mood(
      "Proud",
      110,
      -5,
      1,
      1,
      <>
        {line("M31 54Q42 44 53 54", 5.5)}
        {line("M62 54Q73 44 84 54", 5.5)}
        {line("M47 74Q58 82 69 74", 4.5)}
      </>,
    ),
  };
