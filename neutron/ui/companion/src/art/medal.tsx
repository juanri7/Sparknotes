/* eslint-disable @typescript-eslint/restrict-template-expressions -- SVG path data and transforms are numbers by nature. */
/**
 * The medal for finished Editions, transcribed from docs/companion/art/mur-art.js:
 * just the medal, pinned to Mur's upper-left edge, numeral on its face. Bronze I-III,
 * silver IV-VI, gold VII-IX, holo X; a laurel ring from V; a star on the rim at X.
 * The 40px rail shows a pip instead.
 */
import { useId } from "react";
import { EDGE, INK, RAD, r2, starPts } from "./shapes.js";

const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X"];
export const roman = (n: number): string => ROMAN[n] || String(n);

export const metal = (
  n: number,
): {
  name: string;
  holo?: boolean;
  hi: string;
  base: string;
  lo: string;
  ink: string;
} =>
  n <= 3
    ? {
        name: "Bronze",
        hi: "#EDB487",
        base: "#B8733A",
        lo: "#7A4A1E",
        ink: "#3B2410",
      }
    : n <= 6
      ? {
          name: "Silver",
          hi: "#FFFFFF",
          base: "#C3C9D2",
          lo: "#858C97",
          ink: "#2A2F36",
        }
      : n <= 9
        ? {
            name: "Gold",
            hi: "#FFE89A",
            base: "#E0B12E",
            lo: "#A0740C",
            ink: "#3D2C05",
          }
        : {
            name: "Holo",
            holo: true,
            hi: "#FFFFFF",
            base: "#D8CCFF",
            lo: "#8E9BD6",
            ink: INK,
          };

/** The medal's `<g>`. `id` prefixes its two gradients. */
export function Medal({ n, id }: { n: number; id: string }) {
  const m = metal(n);
  const size = [0, 15, 13, 11, 9][roman(n).length] ?? 9;
  return (
    <>
      <defs>
        <radialGradient id={`${id}mm`} cx="35%" cy="30%" r="80%">
          <stop offset="0" stopColor={m.hi} />
          <stop offset=".55" stopColor={m.base} />
          <stop offset="1" stopColor={m.lo} />
        </radialGradient>
        <linearGradient id={`${id}h`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#9AD0FF" />
          <stop offset=".3" stopColor="#FFB3E6" />
          <stop offset=".55" stopColor="#FFF3A3" />
          <stop offset=".8" stopColor="#B8FFD9" />
          <stop offset="1" stopColor="#C7B8FF" />
        </linearGradient>
      </defs>
      {n >= 5
        ? Array.from({ length: 12 }, (_, i) => {
            const deg = 110 + i * 28;
            const a = deg * RAD;
            const x = r2(16 + 21 * Math.cos(a));
            const y = r2(16 + 21 * Math.sin(a));
            return (
              <ellipse
                key={i}
                cx={x}
                cy={y}
                rx="4"
                ry="2"
                fill={m.holo ? "#9AD0FF" : m.base}
                stroke={m.lo}
                strokeWidth=".8"
                transform={`rotate(${deg + 90} ${x} ${y})`}
              />
            );
          })
        : null}
      <circle cx="17" cy="18.2" r="16" fill="#000" opacity=".18" />
      <circle
        cx="16"
        cy="16"
        r="16"
        fill={m.holo ? `url(#${id}h)` : `url(#${id}mm)`}
        stroke={EDGE}
        strokeWidth="3"
        paintOrder="stroke"
      />
      <circle
        cx="16"
        cy="16"
        r="12.5"
        fill="none"
        stroke={m.lo}
        strokeWidth="1.2"
        opacity=".8"
      />
      <text
        x="16"
        y={r2(16 + size * 0.36)}
        textAnchor="middle"
        fontFamily="Inter Tight, sans-serif"
        fontWeight="800"
        fontSize={size}
        letterSpacing="-.5"
        fill={m.ink}
      >
        {roman(n)}
      </text>
      {n >= 10 ? (
        <polygon
          points={starPts(16, 0, 5.5, 2.4, 5)}
          fill="#FFE89A"
          stroke={INK}
          strokeWidth="1"
        />
      ) : null}
    </>
  );
}

/** The 40px rail's stand-in for the medal. */
export const Pip = ({ n }: { n: number }) => (
  <circle
    cx="21"
    cy="21"
    r="9"
    fill={metal(n).holo ? "#C7B8FF" : metal(n).base}
    stroke={EDGE}
    strokeWidth="3"
    paintOrder="stroke"
  />
);

/** The medal on its own: just the face (header badge), or with room for the laurel (the I-X strip). */
export function MedalIcon({
  n,
  roomy = false,
  className,
}: {
  n: number;
  roomy?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <svg
      className={className}
      viewBox={roomy ? "-10 -10 52 52" : "-3 -3 38 38"}
      aria-hidden="true"
    >
      <Medal n={n} id={id} />
    </svg>
  );
}
