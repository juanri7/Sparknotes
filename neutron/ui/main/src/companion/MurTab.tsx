/**
 * The Mur tab (DESIGN.md > Companion): who Mur is and how far along, on the
 * left, and the wardrobe on the right. Pointing at or focusing a tile in the
 * wardrobe shows it on the big Mur without saving; wearing one saves at once
 * and Mur hops.
 */
import { useEffect, useRef, useState } from "react";
import type { Settings } from "@neutron/contracts";
import {
  Mur,
  points,
  progress,
  roman,
  rewardFor,
  type Look,
} from "@neutron/ui-companion";
import { useReducedMotion } from "@neutron/ui-motion";
import type { SettingsPatch } from "../shell/appearance.js";
import { Icon, Keycap } from "../shell/chrome.js";
import { ptsText, whenText } from "./hints.js";
import { lookChips } from "./shareData.js";
import type { CompanionStats } from "./useCompanionStats.js";
import { useTryOn, wear } from "./useTryOn.js";
import { Wardrobe, isMine, isWorn } from "./Wardrobe.js";

const EMPTY: Look = {};

/** How long Mur stays happy after you put something on. */
const HOP_MS = 700;

export function MurTab({
  stats,
  settings,
  update,
  onCollection,
  onShare,
  onSharePrepare,
}: {
  /** Null until the first count lands, or if it never does: the page still works. */
  stats: CompanionStats | null;
  settings: Settings | null;
  update: (patch: SettingsPatch) => Promise<void> | void;
  /** The Next button: open the Collection. */
  onCollection: () => void;
  /** Opens the Share preview. Absent where there's no clipboard path yet (macOS): no button. */
  onShare?: (() => void) | undefined;
  /** Hovering or focusing Share starts the card, so the preview is ready sooner. */
  onSharePrepare?: (() => void) | undefined;
}): React.JSX.Element {
  const prestige = settings?.prestige ?? 0;
  const saved: Look = settings?.murLook ?? EMPTY;
  const pts = stats ? points(stats) : null;
  const now = progress(pts ?? 0, prestige);
  const { look, trying, tried, tryOn, untry } = useTryOn(saved);
  const reduced = useReducedMotion();

  const [happy, setHappy] = useState(false);
  const hopTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(hopTimer.current);
    },
    [],
  );
  const hop = () => {
    if (reduced) return;
    clearTimeout(hopTimer.current);
    setHappy(true);
    hopTimer.current = setTimeout(() => {
      setHappy(false);
    }, HOP_MS);
  };

  const { mood, color } = lookChips(saved);
  // The dark chip: what you're trying on, unless it's what Mur already wears.
  const tryMine = tried && isMine(tried.slot, tried.id, saved, pts, prestige);
  const tryReward = tried?.id ? rewardFor(tried.slot, tried.id) : undefined;
  const tryChip =
    !tried || (tryMine && isWorn(tried.slot, tried.id, saved, true))
      ? null
      : !tryMine && tryReward
        ? `Trying on · ${whenText(tryReward, prestige)}`
        : "Trying on";
  const next = now.ready
    ? `Edition ${roman(now.edition + 1)} is ready`
    : now.next
      ? `Next: ${now.next.name}, ${String(now.hi - (pts ?? 0))} to go`
      : "See the Collection";

  return (
    <>
      <section className="cp-stage" aria-label="Your companion">
        <div className="cp-chips">
          <span className="cp-chip">{mood}</span>
          {color && (
            <span className="cp-chip">
              <i style={{ background: color.body }} />
              {color.name}
            </span>
          )}
          {tryChip && <span className="cp-chip try">{tryChip}</span>}
          {/* The card is the saved look, never a try-on, and the row has no room for both. */}
          {onShare && !tryChip && (
            <button
              type="button"
              className="cp-share-btn"
              aria-keyshortcuts="C"
              // The card shows the stats, so it waits for them.
              disabled={!stats}
              onClick={onShare}
              onPointerEnter={onSharePrepare}
              onFocus={onSharePrepare}
            >
              <Icon name="share" size={16} />
              Share
              <Keycap keys={["C"]} />
            </button>
          )}
        </div>
        <div
          className={trying ? "cp-art trying" : "cp-art"}
          data-motion={reduced ? "reduced" : "full"}
        >
          <div className="cp-lift">
            {/* A new piece remounts this, which replays its fade-in. */}
            <span
              key={trying ? JSON.stringify(look) : ""}
              className="cp-art-in"
            >
              <Mur
                size={288}
                look={look}
                prestige={prestige}
                state={happy ? "happy" : "idle"}
              />
            </span>
          </div>
        </div>
        <div className="cp-who">
          <h2>Mur</h2>
          <span>
            {stats
              ? `Edition ${roman(now.edition)} · Level ${String(now.level)} of 10`
              : `Edition ${roman(now.edition)}`}
          </span>
        </div>
        {pts !== null && (
          <div className="cp-prog">
            <div
              className="cp-meter"
              role="progressbar"
              aria-label="Progress to the next level"
              aria-valuemin={now.lo}
              aria-valuemax={now.hi}
              aria-valuenow={pts}
            >
              <i style={{ transform: `scaleX(${String(now.frac)})` }} />
            </div>
            <div className="cp-meta">
              <span>
                {now.level === 10
                  ? ptsText(pts)
                  : `${String(pts)} / ${ptsText(now.hi)}`}
              </span>
              <button type="button" className="cp-next" onClick={onCollection}>
                {`${next} →`}
              </button>
            </div>
          </div>
        )}
        <div className="cp-stats">
          <div>
            <b>{pts ?? "–"}</b>
            <span>Points</span>
          </div>
          <div>
            <b>{stats?.notes ?? "–"}</b>
            <span>Notes all time</span>
          </div>
          <div>
            <b>{stats?.actionsDone ?? "–"}</b>
            <span>Actions done</span>
          </div>
        </div>
      </section>
      <Wardrobe
        saved={saved}
        pts={pts}
        prestige={prestige}
        tryOn={tryOn}
        untry={untry}
        onPick={(slot, id, mine) => {
          hop();
          // No wear before the first read: `saved` would be empty, and the
          // write would wipe the look on the host.
          if (!mine || !settings) return;
          untry();
          void update({ murLook: wear(saved, slot, id) });
        }}
      />
    </>
  );
}
