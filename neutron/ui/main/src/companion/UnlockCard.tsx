/**
 * The unlock card: a save just earned you something. It sits at the bottom
 * wherever you are, never takes focus, and leaves after 8 s unless you're on
 * it. `Wear it` puts the thing on; the other button says `Not now`, or opens
 * the next Edition's dialog when this level made it ready.
 */
import { useEffect, useRef, useState } from "react";
import { roman, type Look, type Reward } from "@neutron/ui-companion";
import { Thumb, thumbLook } from "./Wardrobe.js";

/** How long the card waits, once nobody is on it. */
const CARD_MS = 8000;

export function UnlockCard({
  reward,
  ready,
  look,
  onWear,
  onLater,
}: {
  reward: Reward;
  /** This level made the next Edition ready: the second button opens it. */
  ready: boolean;
  /** What Mur wears now, for its colour. */
  look?: Look;
  onWear: () => void;
  onLater: () => void;
}): React.JSX.Element | null {
  const [gone, setGone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hold = () => {
    clearTimeout(timer.current);
  };
  const arm = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setGone(true);
    }, CARD_MS);
  };
  useEffect(() => {
    arm();
    return hold;
  }, []);
  if (gone) return null;

  return (
    <div className="cp-unlock-dock">
      <div
        className="cp-unlock"
        role="status"
        onMouseEnter={hold}
        onMouseLeave={arm}
        onFocus={hold}
        onBlur={arm}
      >
        <span className="cp-unlock-art" aria-hidden="true">
          <Thumb look={thumbLook(look ?? {}, reward.slot, reward.id)} />
        </span>
        <div className="cp-unlock-text">
          <small>{`Level ${String(reward.level)} unlocked`}</small>
          <b>{reward.name}</b>
        </div>
        <button type="button" className="cp-unlock-go" onClick={onWear}>
          Wear it
        </button>
        <button type="button" className="cp-unlock-later" onClick={onLater}>
          {ready ? `Edition ${roman(reward.edition + 1)}…` : "Not now"}
        </button>
      </div>
    </div>
  );
}
