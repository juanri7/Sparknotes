/**
 * Gallery skin numbers that code needs (DESIGN.md frontmatter). Colours,
 * type and spacing stay in gallery.css; read them with `var(--name)`.
 * gallery.test.ts checks every value here against DESIGN.md.
 */

/** Spring tokens (mass 1). `settleMs` is the time to rest; absent where DESIGN.md gives none. */
export interface SpringToken {
  readonly stiffness: number;
  readonly damping: number;
  readonly settleMs?: number;
}

export const motionSprings = {
  snap: { settleMs: 120, stiffness: 640, damping: 40 },
  settle: { settleMs: 220, stiffness: 400, damping: 32 },
  travel: { settleMs: 360, stiffness: 220, damping: 22 },
  exit: { settleMs: 150, stiffness: 1300, damping: 74 },
} as const satisfies Record<string, SpringToken>;

/** Reduced-motion replacement for every spring: a fade this long. */
export const motionReducedMs = 80;

export const motionStagger = { startMs: 60, stepMs: 55 } as const;

/** Mur's peek: rises `rise` px from the ledge on this spring. */
export const companionPeek = {
  rise: 44,
  stiffness: 300,
  damping: 19,
} as const satisfies SpringToken & {
  rise: number;
};

/** Gallery "Saved" moment, ms from the cut-in (EXPERIENCE.md > Save moments). */
export const saveGallery = {
  cutInMs: 120,
  dropMs: 220,
  holdUntilMs: 1100,
  fadeOutMs: 120,
  totalMs: 1220,
  reduced: { fadeInMs: 80, holdMs: 600, fadeOutMs: 80, totalMs: 760 },
} as const;

/** Mur's peel carries the mood: degrees of curl. */
export const murPeelCurl = {
  asleep: 30,
  rest: 66,
  listening: 78,
  happy: 96,
} as const;

/** Where Mur is drawn, in px (the SVG box). Stage I only; stages show at 190px and up. */
export const murSizes = {
  tray: 24,
  railSlot: 40,
  capture: 72,
  period: 46,
  emptyState: 190,
  starter: 230,
} as const;

/**
 * Wave 3A milestones, in lifetime captures. Evolution stages II-IV unlock at
 * `stages[1..3]`: OQ-13 leaves the numbers open, so these are provisional and
 * live only here.
 */
export const companionMilestones = {
  stages: [0, 25, 100, 500],
} as const;

/** The stage (1-4) a lifetime capture count has reached. */
export function companionStage(lifetimeCaptures: number): 1 | 2 | 3 | 4 {
  const [, ii, iii, iv] = companionMilestones.stages;
  if (lifetimeCaptures >= iv) return 4;
  if (lifetimeCaptures >= iii) return 3;
  if (lifetimeCaptures >= ii) return 2;
  return 1;
}
