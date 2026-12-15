/**
 * The Collection catalog and the points math (docs/superpowers/specs/
 * 2026-12-10-companion-progression-design.md). Pure: no React, no imports.
 * Words people see: Collection, Edition, points, level, medal. `prestige` in
 * the code is the number of finished Editions; the Edition you're on is
 * `prestige + 1`.
 */
export type Slot =
  | "color"
  | "mood"
  | "finish"
  | "head"
  | "eyes"
  | "face"
  | "neck"
  | "back"
  | "prop"
  | "bg"
  | "fx";

/** What Mur wears. The contracts' `MurLook` is assignable to this. */
export type Look = Partial<Record<Slot, string>>;

export interface Reward {
  edition: number;
  level: number;
  slot: Slot;
  id: string;
  name: string;
  /** Levels 5 and 10 of an Edition: the ones that get a moment. */
  big: boolean;
}

export const EDITIONS = 10;

/** The Editions whose art has shipped, by name. */
export const COLLECTIONS: Readonly<Record<number, string>> = {
  1: "Fruit Stand",
  2: "Focus Mode",
  3: "Ball Pit",
};

type Row = readonly [Slot, string, string];

// Ten per Edition, in level order (level = position + 1).
const EDITION_ROWS: Readonly<Record<number, readonly Row[]>> = {
  1: [
    ["head", "tomatoStem", "Tomato stem"],
    ["head", "appleStem", "Apple stem"],
    ["face", "blush", "Blush"],
    ["color", "bubblegum", "Bubblegum"],
    ["head", "pincushion", "Tomato pincushion"],
    ["head", "cherryStem", "Cherry stem"],
    ["finish", "watermelon", "Watermelon finish"],
    ["mood", "surprised", "Surprised"],
    ["finish", "strawberry", "Strawberry"],
    ["bg", "crate", "Fruit-crate frame"],
  ],
  2: [
    ["eyes", "squareFrames", "Square frames"],
    ["prop", "mug", "Coffee mug"],
    ["eyes", "shades", "Classic shades"],
    ["color", "cobalt", "Cobalt"],
    ["head", "timer", "Tomato timer"],
    ["head", "headphones", "Headphones"],
    ["eyes", "starShades", "Star shades"],
    ["mood", "thinking", "Thinking"],
    ["eyes", "shieldShades", "Shield shades"],
    ["eyes", "pixelShades", "Pixel shades"],
  ],
  3: [
    ["prop", "soccer", "Soccer ball"],
    ["prop", "basketball", "Basketball"],
    ["prop", "volleyball", "Volleyball"],
    ["color", "grass", "Grass"],
    ["head", "laurel", "Laurel wreath"],
    ["prop", "racket", "Racket and ball"],
    ["prop", "rugby", "Rugby ball"],
    ["mood", "proud", "Proud"],
    ["prop", "cricket", "Cricket bat"],
    ["prop", "trophy", "Trophy cup"],
  ],
};

export const REWARDS: readonly Reward[] = [
  ...Object.entries(EDITION_ROWS).flatMap(([edition, rows]) =>
    rows.map(([slot, id, name], i) => ({
      edition: Number(edition),
      level: i + 1,
      slot,
      id,
      name,
      big: i === 4 || i === 9,
    })),
  ),
  // From Editions not drawn yet, so every wardrobe tab shows what's coming.
  {
    edition: 5,
    level: 2,
    slot: "bg",
    id: "starfield",
    name: "Starfield",
    big: false,
  },
  {
    edition: 6,
    level: 3,
    slot: "head",
    id: "wizardHat",
    name: "Wizard hat",
    big: false,
  },
  {
    edition: 6,
    level: 9,
    slot: "fx",
    id: "starTrail",
    name: "Star trail",
    big: false,
  },
  {
    edition: 9,
    level: 9,
    slot: "back",
    id: "cape",
    name: "Ermine cape",
    big: false,
  },
];

/** Always unlocked. */
export const FREE: { color: readonly string[]; mood: readonly string[] } = {
  color: ["red", "ocean", "forest", "purple"],
  mood: [
    "happy",
    "curious",
    "sad",
    "scared",
    "nervous",
    "restless",
    "asleep",
    "chilling",
  ],
};

const NOTE_POINTS = 1;
const ACTION_POINTS = 5;

export function points(stats: { notes: number; actionsDone: number }): number {
  return stats.notes * NOTE_POINTS + stats.actionsDone * ACTION_POINTS;
}

/** Points that reach level `t` of Edition `edition`; `need(c, 0)` is where Edition c starts. */
export function need(edition: number, t: number): number {
  return edition === 1 ? t * t : 100 + (edition - 2) * 200 + 20 * t;
}

/** 0..10: the highest level whose points you have. */
export function levelOf(edition: number, pts: number): number {
  let level = 0;
  while (level < 10 && pts >= need(edition, level + 1)) level++;
  return level;
}

export interface Progress {
  edition: number;
  level: number;
  /** Points where this level starts and the next begins (equal at level 10). */
  lo: number;
  hi: number;
  /** 0..1 along the bar from `lo` to `hi`. */
  frac: number;
  next: Reward | undefined;
  /** Level 10 done and the next Edition's art has shipped. */
  ready: boolean;
}

export function progress(pts: number, prestige: number): Progress {
  const edition = prestige + 1;
  const level = levelOf(edition, pts);
  const lo = need(edition, level);
  const hi = level === 10 ? lo : need(edition, level + 1);
  return {
    edition,
    level,
    lo,
    hi,
    frac: level === 10 ? 1 : Math.max(0, (pts - lo) / (hi - lo)),
    next:
      COLLECTIONS[edition] === undefined
        ? undefined
        : REWARDS.find((r) => r.edition === edition && r.level === level + 1),
    ready: level === 10 && COLLECTIONS[edition + 1] !== undefined,
  };
}

export function rewardFor(slot: Slot, id: string): Reward | undefined {
  return REWARDS.find((r) => r.slot === slot && r.id === id);
}

export function owns(
  slot: Slot,
  id: string,
  pts: number,
  prestige: number,
): boolean {
  if ((FREE as Partial<Record<Slot, readonly string[]>>)[slot]?.includes(id))
    return true;
  const r = rewardFor(slot, id);
  if (!r) return false;
  const edition = prestige + 1;
  return (
    r.edition < edition ||
    (r.edition === edition && pts >= need(edition, r.level))
  );
}

/** The current Edition's rewards that points `before` didn't reach and `after` do, lowest level first. */
export function newlyOwned(
  before: number,
  after: number,
  prestige: number,
): Reward[] {
  const edition = prestige + 1;
  return REWARDS.filter(
    (r) =>
      r.edition === edition &&
      before < need(edition, r.level) &&
      need(edition, r.level) <= after,
  ).sort((a, b) => a.level - b.level);
}
