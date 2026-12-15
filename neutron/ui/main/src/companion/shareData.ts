/**
 * The share card's facts: Mur's two chips (as the stage shows them) and the
 * numbers. Light on purpose: the painter that draws them (shareCard.ts) loads
 * only when you share.
 */
import type { Settings } from "@neutron/contracts";
import {
  COLORS,
  FINISHES,
  MOODS,
  points,
  progress,
  type Look,
} from "@neutron/ui-companion";
import type { CompanionStats } from "./useCompanionStats.js";

export type Swatch = { name: string; body: string };

export type ShareCard = {
  look: Look;
  prestige: number;
  edition: number;
  level: number;
  points: number;
  notes: number;
  actions: number;
  /** "Idle" when none is worn. */
  mood: string;
  color: Swatch;
};

/** The entry for a saved id, or nothing (unknown ids, and never Object's own keys). */
const known = <T>(rec: Record<string, T>, id: string | undefined) =>
  id !== undefined && Object.hasOwn(rec, id) ? rec[id] : undefined;

/** The mood's name (or "Idle") and the colour: a worn finish by its base, else the colour, else null for an id this build doesn't know. */
export function lookChips(look: Look): { mood: string; color: Swatch | null } {
  const finish = known(FINISHES, look.finish);
  const color = finish
    ? { name: finish.name, body: finish.base }
    : known(COLORS, look.color ?? "red");
  return {
    mood: known(MOODS, look.mood)?.name ?? "Idle",
    color: color ? { name: color.name, body: color.body } : null,
  };
}

/** Mur's own colour, for a saved colour this build doesn't know. */
const RED: Swatch = { name: "Red", body: COLORS["red"]?.body ?? "#E12B0E" };

export function cardFor(settings: Settings, stats: CompanionStats): ShareCard {
  const look = settings.murLook ?? {};
  const prestige = settings.prestige ?? 0;
  const pts = points(stats);
  const now = progress(pts, prestige);
  const { mood, color } = lookChips(look);
  return {
    look,
    prestige,
    edition: now.edition,
    level: now.level,
    points: pts,
    notes: stats.notes,
    actions: stats.actionsDone,
    mood,
    color: color ?? RED,
  };
}
