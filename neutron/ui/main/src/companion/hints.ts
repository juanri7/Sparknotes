/**
 * What a reward says about itself, on the Mur tab's wardrobe and again on the
 * Collection tab: when it unlocks, how far off that is, whether it's yours.
 * Words people see: Edition, level, points ("pts" in tight spots).
 */
import { need, points, roman, type Reward } from "@neutron/ui-companion";

export const ptsText = (n: number): string =>
  `${String(n)} ${n === 1 ? "pt" : "pts"}`;

/** "Level 7 · 49 pts" in this Edition, "Edition II · Level 4" in a later one. */
export function whenText(r: Reward, prestige: number): string {
  const edition = prestige + 1;
  return r.edition === edition
    ? `Level ${String(r.level)} · ${ptsText(need(edition, r.level))}`
    : `Edition ${roman(r.edition)} · Level ${String(r.level)}`;
}

/** Shown as `<b>{bold}</b> {rest}`. */
export interface Hint {
  bold: string;
  rest: string;
}

/**
 * The line for one thing. `reward` is absent for what's always free (colours
 * and moods); `mine` is `owns(...)`; `worn` is whether Mur has it on.
 */
export function hintFor({
  name,
  reward,
  mine,
  worn,
  pts,
  prestige,
}: {
  name: string;
  reward: Reward | undefined;
  mine: boolean;
  worn: boolean;
  /** Null when the stats didn't load: no "to go" arithmetic then. */
  pts: number | null;
  prestige: number;
}): Hint {
  if (mine || !reward) {
    return {
      bold: `${name}.`,
      rest: worn ? "Mur is wearing it." : "Yours. Click to wear it.",
    };
  }
  const level = `level ${String(reward.level)}`;
  const edition = prestige + 1;
  if (reward.edition !== edition) {
    return {
      bold: name,
      rest: `comes in Edition ${roman(reward.edition)}, at ${level}.`,
    };
  }
  const when = `unlocks at ${level} (${ptsText(need(edition, reward.level))})`;
  if (pts === null) return { bold: name, rest: `${when}.` };
  const gap = need(edition, reward.level) - pts;
  const each = points({ notes: 0, actionsDone: 1 });
  const actions = Math.ceil(gap / each);
  return {
    bold: name,
    rest: `${when}. ${String(gap)} to go: about ${String(gap)} note${gap === 1 ? "" : "s"}, or ${String(actions)} finished action${actions === 1 ? "" : "s"}.`,
  };
}
