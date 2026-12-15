/* eslint-disable @typescript-eslint/restrict-template-expressions -- SVG path data and transforms are numbers by nature. */
/**
 * Mur's wardrobe, transcribed 1:1 from docs/companion/art/mur-art.js (the
 * approved mockup's art). Coordinates are the art's: disc r54 at (60, 60),
 * viewBox -26 -34 172 172. Every gradient id starts with `kit.id`.
 */
import type { ReactNode } from "react";
import { COLORS } from "./colors.js";
import {
  EDGE,
  INK,
  RAD,
  calyx,
  calyxSimple,
  r2,
  starPts,
  type DrawKit,
} from "./shapes.js";

export type { DrawKit };

/** 24px tray 1, 40px rail 2, 72px capture 3, 190px page 4. */
export const tierOf = (size: number): 1 | 2 | 3 | 4 =>
  size >= 190 ? 4 : size >= 72 ? 3 : size >= 40 ? 2 : 1;

const W = {
  stroke: EDGE,
  strokeWidth: 4,
  paintOrder: "stroke",
  strokeLinejoin: "round",
} as const;
const ROUND = { strokeLinecap: "round", strokeLinejoin: "round" } as const;
/** A fixed-colour stroke (items don't follow the theme). */
const ln = (d: string, w: number, stroke: string = INK): ReactNode => (
  <path d={d} fill="none" stroke={stroke} strokeWidth={w} {...ROUND} />
);

const Pin = ({
  x1,
  y1,
  x2,
  y2,
  c,
}: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  c: string;
}) => (
  <>
    <path
      d={`M${x1} ${y1}L${x2} ${y2}`}
      stroke="#8C939B"
      strokeWidth="1.6"
      strokeLinecap="round"
    />
    <circle cx={x2} cy={y2} r="3.8" fill={c} stroke={INK} strokeWidth="1.2" />
    <circle cx={x2 - 1.2} cy={y2 - 1.2} r="1.1" fill="#fff" opacity=".8" />
  </>
);

/** Accessories. Head items take `k.cut` and `k.small`; the peel's corner (lower right) stays clear. */
export const ITEMS: Record<string, (k: DrawKit) => ReactNode> = {
  // head
  tomatoStem: (k) =>
    k.cut(k.small ? calyxSimple(60, 8) : calyx(60, 8, 1.25, { w: 6.2 })),
  appleStem: (k) => (
    <>
      {k.small ? null : (
        <path
          d="M49 11Q60 16 71 11"
          fill="none"
          stroke="#000"
          strokeOpacity=".2"
          strokeWidth="3"
          strokeLinecap="round"
        />
      )}
      {k.cut(
        k.small ? (
          <>
            <path
              d="M60 11Q58.5 1 62.5 -10"
              fill="none"
              stroke="#5A3A1E"
              strokeWidth="7"
              strokeLinecap="round"
            />
            <path d="M62 -3Q76 -17 92 -6Q77 6 62 -3Z" fill="#3FA34D" />
          </>
        ) : (
          <>
            <path
              d="M60 11Q58.5 1 62.5 -10"
              fill="none"
              stroke="#6B4423"
              strokeWidth="5.5"
              strokeLinecap="round"
            />
            <path
              d="M59.4 6Q58.8 0 61.4 -7"
              fill="none"
              stroke="#9A6A3C"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
            <path d="M62 -3Q75 -18 92 -6Q77 6 62 -3Z" fill="#3A9A45" />
            <path d="M62 -3Q75 -18 92 -6Q77 -7 62 -3Z" fill="#5BBF5E" />
            <path
              d="M63.5 -3.4Q77 -7 89.5 -6.2"
              fill="none"
              stroke="#2A7A33"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </>
        ),
      )}
    </>
  ),
  cherryStem: (k) =>
    k.cut(
      k.small ? (
        <>
          <path
            d="M60 10Q61 -10 78 -22"
            fill="none"
            stroke="#3F6B22"
            strokeWidth="6.5"
            strokeLinecap="round"
          />
          <path d="M75 -19Q88 -33 98 -23Q87 -12 75 -19Z" fill="#3FA34D" />
        </>
      ) : (
        <>
          <defs>
            <radialGradient id={`${k.id}ch`} cx="34%" cy="30%" r="80%">
              <stop offset="0" stopColor="#F0566A" />
              <stop offset=".55" stopColor="#B0102A" />
              <stop offset="1" stopColor="#6E0818" />
            </radialGradient>
          </defs>
          <path
            d="M60 10Q61 -12 80 -26"
            fill="none"
            stroke="#4E7A2A"
            strokeWidth="3.6"
            strokeLinecap="round"
          />
          <path
            d="M80 -26Q98 -22 104 -4"
            fill="none"
            stroke="#4E7A2A"
            strokeWidth="3"
            strokeLinecap="round"
          />
          <path d="M80 -26Q90 -40 104 -34Q94 -22 80 -26Z" fill="#3FA34D" />
          <path
            d="M81.5 -26.4Q92 -31 102 -33.4"
            fill="none"
            stroke="#2A7A33"
            strokeWidth="1.1"
            strokeLinecap="round"
          />
          <circle cx="105" cy="5" r="10.5" fill={`url(#${k.id}ch)`} />
          <ellipse
            cx="101"
            cy="0.5"
            rx="2.6"
            ry="1.6"
            fill="#fff"
            opacity=".75"
            transform="rotate(-30 101 .5)"
          />
        </>
      ),
    ),
  pincushion: (k) =>
    k.cut(
      k.small ? (
        <>
          <ellipse cx="60" cy="2" rx="28" ry="15" fill="#D93A22" />
          {calyxSimple(60, -11, 0.6)}
          <path d="M76 -6L86 -22" stroke="#9AA0A6" strokeWidth="3" />
          <circle cx="86" cy="-22" r="5" fill="#F5C518" />
        </>
      ) : (
        <>
          <defs>
            <radialGradient id={`${k.id}pc`} cx="38%" cy="28%" r="80%">
              <stop offset="0" stopColor="#F57A58" />
              <stop offset=".55" stopColor="#D93A22" />
              <stop offset="1" stopColor="#97200F" />
            </radialGradient>
          </defs>
          <path
            d="M85 3Q95 7 99 16"
            fill="none"
            stroke="#2E7D32"
            strokeWidth="1.4"
          />
          <path
            d="M93 20Q100 14 107 20Q106.5 30 100 35Q93.5 30 93 20Z"
            fill="#E2263B"
          />
          <path
            d="M95 19.5L97.5 16L100 18.5L102.5 16L105 19.5Q100 21.5 95 19.5Z"
            fill="#36A852"
          />
          {(
            [
              [97, 24],
              [103, 24],
              [100, 28.5],
              [97.5, 31],
              [102.5, 31],
            ] as const
          ).map(([x, y]) => (
            <ellipse
              key={`${x},${y}`}
              cx={x}
              cy={y}
              rx=".7"
              ry="1.1"
              fill="#FFD34D"
            />
          ))}
          <ellipse
            cx="60"
            cy="2"
            rx="28.5"
            ry="15.5"
            fill={`url(#${k.id}pc)`}
          />
          <path
            d="M45 -10.5Q38.5 2 44.5 16M60 -13.5V17.5M75 -10.5Q81.5 2 75.5 16"
            fill="none"
            stroke="#97200F"
            strokeWidth="1.8"
            strokeLinecap="round"
            opacity=".6"
          />
          {calyx(60, -12.5, 0.62, { stem: 0.8 })}
          {(
            [
              [44, -5, 34, -22, "#F5C518"],
              [53, -9, 49, -29, "#FFFFFF"],
              [69, -9, 76, -28, "#2563EB"],
              [77, -4, 91, -16, "#EC4899"],
            ] as const
          ).map(([x1, y1, x2, y2, c]) => (
            <Pin key={c} x1={x1} y1={y1} x2={x2} y2={y2} c={c} />
          ))}
        </>
      ),
    ),
  headphones: () => (
    <>
      <path
        d="M12 54A48 48 0 0 1 108 54"
        fill="none"
        stroke={EDGE}
        strokeWidth="13"
      />
      <path
        d="M12 54A48 48 0 0 1 108 54"
        fill="none"
        stroke={INK}
        strokeWidth="7"
      />
      <rect x="0" y="42" width="18" height="30" rx="6" fill={INK} {...W} />
      <rect x="102" y="42" width="18" height="30" rx="6" fill={INK} {...W} />
    </>
  ),
  timer: () => (
    <>
      {calyx(60, 7, 0.8)}
      {Array.from({ length: 9 }, (_, i) => {
        const a = (-160 + i * 17.5) * RAD;
        return (
          <line
            key={i}
            x1={r2(60 + 46 * Math.cos(a))}
            y1={r2(60 + 46 * Math.sin(a))}
            x2={r2(60 + 51 * Math.cos(a))}
            y2={r2(60 + 51 * Math.sin(a))}
            stroke={EDGE}
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        );
      })}
      <path
        d="M60 18L74 12"
        stroke={INK}
        strokeWidth="3"
        strokeLinecap="round"
      />
    </>
  ),
  laurel: () => (
    <>
      {[-1, 1].flatMap((side) =>
        Array.from({ length: 6 }, (_, i) => {
          const deg = -90 + side * (16 + i * 11);
          const a = deg * RAD;
          const x = r2(60 + 56 * Math.cos(a));
          const y = r2(60 + 56 * Math.sin(a));
          return (
            <ellipse
              key={`${side}${i}`}
              cx={x}
              cy={y}
              rx="7.5"
              ry="3.6"
              fill="#3E9A44"
              stroke="#fff"
              strokeWidth="2"
              paintOrder="stroke"
              transform={`rotate(${r2(deg + 90 + side * 28)} ${x} ${y})`}
            />
          );
        }),
      )}
    </>
  ),
  wizardHat: () => (
    <>
      <path d="M34 16L66 -32L88 16Z" fill="#2E2E8A" {...W} />
      <ellipse cx="60" cy="16" rx="34" ry="7" fill="#24246E" {...W} />
      <polygon points={starPts(62, -6, 6, 2.5, 5)} fill="#F5C518" />
      <polygon points={starPts(74, 6, 4, 1.6, 5)} fill="#F5C518" />
    </>
  ),
  // eyes
  squareFrames: () => (
    <>
      <rect
        x="28"
        y="37"
        width="29"
        height="27"
        rx="3"
        fill="none"
        stroke={INK}
        strokeWidth="4"
      />
      <rect
        x="60"
        y="37"
        width="29"
        height="27"
        rx="3"
        fill="none"
        stroke={INK}
        strokeWidth="4"
      />
      {ln("M57 48H60", 4)}
      {ln("M28 46H20", 4)}
      {ln("M89 46H97", 4)}
    </>
  ),
  shades: () => (
    <>
      <path d="M26 41H57V51Q57 64 41.5 64Q26 64 26 51Z" fill={INK} />
      <path d="M61 41H92V51Q92 64 76.5 64Q61 64 61 51Z" fill={INK} />
      {ln("M22 41H96", 4)}
      {ln("M31 46L38 46", 2.5, "#fff")}
    </>
  ),
  starShades: () => (
    <>
      <polygon
        points={starPts(42, 51, 16, 7, 5)}
        fill="#F5C518"
        stroke={INK}
        strokeWidth="3"
        strokeLinejoin="round"
      />
      <polygon
        points={starPts(76, 51, 16, 7, 5)}
        fill="#F5C518"
        stroke={INK}
        strokeWidth="3"
        strokeLinejoin="round"
      />
      {ln("M57 47H61", 3)}
    </>
  ),
  shieldShades: () => (
    <>
      <path d="M22 40H98Q98 64 60 64Q22 64 22 40Z" fill={INK} />
      <path
        d="M30 44L46 44"
        stroke="#9AD0FF"
        strokeWidth="3"
        strokeLinecap="round"
      />
      <path
        d="M70 46L88 44"
        stroke="#9AD0FF"
        strokeWidth="2"
        strokeLinecap="round"
        opacity=".7"
      />
    </>
  ),
  pixelShades: () => (
    <>
      <g fill={INK}>
        <rect x="20" y="40" width="80" height="6" />
        <rect x="24" y="46" width="32" height="8" />
        <rect x="28" y="54" width="24" height="6" />
        <rect x="64" y="46" width="32" height="8" />
        <rect x="68" y="54" width="24" height="6" />
      </g>
      <rect x="28" y="46" width="5" height="5" fill="#fff" />
      <rect x="68" y="46" width="5" height="5" fill="#fff" />
    </>
  ),
  // face
  blush: (k) => (
    <>
      <defs>
        <radialGradient id={`${k.id}bl`}>
          <stop offset="0" stopColor="#FF7A9A" stopOpacity=".95" />
          <stop offset=".6" stopColor="#FF7A9A" stopOpacity=".6" />
          <stop offset="1" stopColor="#FF7A9A" stopOpacity="0" />
        </radialGradient>
      </defs>
      {[31, 87].map((x) => (
        <g key={x}>
          <ellipse cx={x} cy="69" rx="10.5" ry="6.5" fill={`url(#${k.id}bl)`} />
          <path
            d={`M${x - 5.5} 72l2.6 -5M${x - 1} 72l2.6 -5M${x + 3.5} 72l2.6 -5`}
            fill="none"
            stroke="#fff"
            strokeWidth="1.5"
            strokeLinecap="round"
            opacity=".85"
          />
        </g>
      ))}
    </>
  ),
  // back (drawn behind the sticker)
  cape: () => (
    <>
      <path d="M6 34Q-18 98 2 132H118Q138 98 114 34Z" fill="#B3122E" {...W} />
      <path d="M2 120H118V132H2Z" fill="#fff" />
      {[12, 32, 52, 72, 92, 108].map((x) => (
        <rect key={x} x={x} y="124" width="3" height="5" fill={INK} />
      ))}
    </>
  ),
  // props (on the ground, left of Mur)
  mug: () => (
    <>
      <rect
        x="-16"
        y="92"
        width="26"
        height="28"
        rx="3"
        fill="#fff"
        stroke={INK}
        strokeWidth="3"
      />
      <path
        d="M10 98h5a6 6 0 0 1 0 12h-5"
        fill="none"
        stroke={INK}
        strokeWidth="3"
      />
      <path
        d="M-8 86q-3-5 0-10M1 86q-3-5 0-10"
        fill="none"
        stroke={INK}
        strokeWidth="2"
        strokeLinecap="round"
        opacity=".45"
      />
    </>
  ),
  soccer: () => (
    <>
      <circle
        cx="-4"
        cy="110"
        r="15"
        fill="#fff"
        stroke={INK}
        strokeWidth="3"
      />
      <polygon points={starPts(-4, 110, 6, 6, 5)} fill={INK} />
      {ln(
        "M-4 104V96M2 108L12 104M-10 108L-18 104M0 116L6 123M-8 116L-14 123",
        2,
      )}
    </>
  ),
  basketball: () => (
    <>
      <circle
        cx="-4"
        cy="110"
        r="15"
        fill="#E8731C"
        stroke={INK}
        strokeWidth="3"
      />
      {ln("M-19 110H11M-4 95V125M-15 99Q-4 110 -15 121M7 99Q-4 110 7 121", 2)}
    </>
  ),
  volleyball: () => (
    <>
      <circle
        cx="-4"
        cy="110"
        r="15"
        fill="#fff"
        stroke={INK}
        strokeWidth="3"
      />
      {ln("M-4 95Q-10 110 -4 125M-18 104Q-4 106 8 98M-16 118Q-2 112 10 120", 2)}
    </>
  ),
  racket: () => (
    <>
      <ellipse
        cx="-6"
        cy="88"
        rx="12"
        ry="16"
        fill="none"
        stroke={INK}
        strokeWidth="3.5"
      />
      {ln("M-12 76V100M-6 72V104M0 76V100M-17 84H5M-17 92H5", 1.2)}
      {ln("M-6 104V126", 4.5)}
      <circle
        cx="14"
        cy="122"
        r="6"
        fill="#C7E04A"
        stroke={INK}
        strokeWidth="2"
      />
    </>
  ),
  rugby: () => (
    <>
      <ellipse
        cx="-4"
        cy="112"
        rx="18"
        ry="11"
        fill="#8A4B22"
        stroke={INK}
        strokeWidth="3"
        transform="rotate(-25 -4 112)"
      />
      {ln("M-10 115L2 108M-7 108L-4 112M-3 106L0 110M1 104L4 108", 1.8, "#fff")}
    </>
  ),
  cricket: () => (
    <>
      <rect
        x="-14"
        y="74"
        width="12"
        height="44"
        rx="3"
        fill="#E7C68A"
        stroke={INK}
        strokeWidth="2.5"
        transform="rotate(-14 -8 96)"
      />
      {ln("M-3 66L-6 76", 4)}
      <circle
        cx="10"
        cy="122"
        r="6"
        fill="#C0262D"
        stroke={INK}
        strokeWidth="2"
      />
    </>
  ),
  trophy: () => (
    <>
      <path
        d="M-18 86H10V96Q10 110 -4 112Q-18 110 -18 96Z"
        fill="#E0B12E"
        stroke={INK}
        strokeWidth="2.5"
      />
      <path
        d="M-18 90h-5a5 5 0 0 0 5 9M10 90h5a5 5 0 0 1 -5 9"
        fill="none"
        stroke={INK}
        strokeWidth="2.5"
      />
      <rect
        x="-7"
        y="112"
        width="6"
        height="8"
        fill="#E0B12E"
        stroke={INK}
        strokeWidth="2"
      />
      <rect x="-14" y="120" width="20" height="6" fill={INK} />
    </>
  ),
  // backgrounds (behind everything). The crate front: four planks, corner posts, nails and a paper label with Mur's colour.
  crate: (k) => (
    <>
      <defs>
        <linearGradient id={`${k.id}wd`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#E6B57D" />
          <stop offset="1" stopColor="#C99055" />
        </linearGradient>
      </defs>
      <rect x="-26" y="-34" width="172" height="172" fill="#4A2E16" />
      {[-31, 11, 53, 95].map((y) => (
        <g key={y}>
          <rect
            x="-26"
            y={y}
            width="172"
            height="38"
            fill={`url(#${k.id}wd)`}
          />
          <path
            d={`M-6 ${y + 12}Q30 ${y + 8} 60 ${y + 13}T126 ${y + 11}M-6 ${y + 26}Q36 ${y + 30} 80 ${y + 25}T126 ${y + 27}`}
            fill="none"
            stroke="#A8743E"
            strokeWidth="1.2"
            opacity=".55"
          />
        </g>
      ))}
      <rect x="-26" y="-34" width="18" height="172" fill="#B47A42" />
      <rect x="128" y="-34" width="18" height="172" fill="#B47A42" />
      <path d="M-8 -34V138M128 -34V138" stroke="#8A5A2B" strokeWidth="2" />
      {[-12, 30, 72, 114].map((y) => (
        <g key={y}>
          <circle cx="-17" cy={y} r="2" fill="#5A5A5A" />
          <circle cx="137" cy={y} r="2" fill="#5A5A5A" />
        </g>
      ))}
      <g transform="rotate(-2 60 125)">
        <rect
          x="24"
          y="115"
          width="72"
          height="20"
          rx="1.5"
          fill="#FBF7EE"
          stroke={INK}
          strokeWidth="1.4"
        />
        <text
          x="60"
          y="122.5"
          textAnchor="middle"
          fontFamily="IBM Plex Mono, monospace"
          fontSize="5"
          fontWeight="500"
          letterSpacing="1"
          fill="#C0392B"
        >
          FRESH PICKED
        </text>
        <text
          x="60"
          y="131.5"
          textAnchor="middle"
          fontFamily="Inter Tight, sans-serif"
          fontSize="8.5"
          fontWeight="800"
          fill={INK}
        >
          {`MUR · ${(COLORS[k.color]?.name ?? "Red").toUpperCase()}`}
        </text>
      </g>
    </>
  ),
  starfield: () => (
    <>
      <rect x="-20" y="-26" width="160" height="160" fill="#0E1330" />
      {(
        [
          [-8, -12],
          [20, -20],
          [104, -16],
          [128, 8],
          [-12, 40],
          [132, 52],
          [-4, 96],
          [124, 104],
          [40, 128],
          [96, 126],
          [8, 10],
          [114, 30],
        ] as const
      ).map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r={i % 3 ? 1.2 : 2} fill="#fff" />
      ))}
    </>
  ),
  // effects (on top)
  starTrail: () => (
    <>
      {(
        [
          [-12, 18, 7],
          [126, 6, 6],
          [134, 64, 5],
          [-16, 70, 5],
          [110, -18, 4],
        ] as const
      ).map(([x, y, s]) => (
        <polygon
          key={`${x},${y}`}
          className="fx-twinkle"
          style={{ animationDelay: `${(x * 13) % 900}ms` }}
          points={starPts(x, y, s, s / 2.6, 4)}
          fill="#F5C518"
          stroke={INK}
          strokeWidth="1.2"
        />
      ))}
    </>
  ),
};
