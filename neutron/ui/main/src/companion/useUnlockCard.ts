/**
 * Watches the points and says what a save just unlocked. The first count only
 * sets the baseline (points earned before this window opened don't get a
 * card), and so does any count that follows a missing one (a failed load, then
 * Retry). A card appears only when points go up between two counts: one card
 * for the highest level that save reached.
 */
import { useEffect, useRef, useState } from "react";
import {
  COLLECTIONS,
  newlyOwned,
  points,
  type Reward,
} from "@neutron/ui-companion";
import type { CompanionStats } from "./useCompanionStats.js";

export interface Unlock {
  /** Tells a new card from an old one that earned the same reward. */
  id: number;
  reward: Reward;
  /** This level makes the next Edition ready. */
  ready: boolean;
}

export function useUnlockCard(
  stats: CompanionStats | null,
  prestige: number,
): { card: Unlock | null; dismiss: () => void } {
  const [shown, setShown] = useState<Unlock | null>(null);
  const before = useRef<number | null>(null);
  const seq = useRef(0);
  const pts = stats ? points(stats) : null;

  useEffect(() => {
    const was = before.current;
    before.current = pts;
    if (pts === null || was === null || pts <= was) return;
    const reward = newlyOwned(was, pts, prestige).at(-1);
    if (reward) {
      seq.current += 1;
      setShown({
        id: seq.current,
        reward,
        ready:
          reward.level === 10 && COLLECTIONS[reward.edition + 1] !== undefined,
      });
    }
  }, [pts, prestige]);

  // A card for an Edition you've since finished is stale.
  const card = shown && shown.reward.edition === prestige + 1 ? shown : null;
  return {
    card,
    dismiss: () => {
      setShown(null);
    },
  };
}
