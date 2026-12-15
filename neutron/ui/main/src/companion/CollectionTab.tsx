/**
 * The Collection tab (DESIGN.md > Companion): every Edition at a glance on the
 * left, the picked Edition's ten rewards on the right. Pointing at or focusing
 * a reward shows it on the small Mur without saving; clicking one that's yours
 * wears it. `↑` and `↓` move the pick; the tab opens on the Edition you're in.
 */
import { useEffect, useRef, useState } from "react";
import type { Settings } from "@neutron/contracts";
import {
  COLLECTIONS,
  EDITIONS,
  MedalIcon,
  Mur,
  REWARDS,
  metal,
  need,
  points,
  progress,
  roman,
  type Look,
  type Reward,
} from "@neutron/ui-companion";
import { useReducedMotion } from "@neutron/ui-motion";
import { isTextField } from "../keymap.js";
import type { SettingsPatch } from "../shell/appearance.js";
import { hintFor, ptsText } from "./hints.js";
import type { CompanionStats } from "./useCompanionStats.js";
import { useTryOn, wear } from "./useTryOn.js";
import { Thumb, isMine, isWorn, thumbLook } from "./Wardrobe.js";

const EMPTY: Look = {};
const SURPRISE = "Still a surprise";
const LEVELS = Array.from({ length: 10 }, (_, i) => i + 1);

type State = "done" | "now" | "ahead";
const stateOf = (c: number, current: number): State =>
  c < current ? "done" : c === current ? "now" : "ahead";

const ed = (c: number) => `Edition ${roman(c)}`;

export function CollectionTab({
  stats,
  settings,
  update,
  onStartEdition,
}: {
  /** Null until the first count lands, or if it never does: the tab still lists everything. */
  stats: CompanionStats | null;
  settings: Settings | null;
  update: (patch: SettingsPatch) => Promise<void> | void;
  /** The Start button: open the dialog for the next Edition. */
  onStartEdition: () => void;
}): React.JSX.Element {
  const prestige = settings?.prestige ?? 0;
  const saved: Look = settings?.murLook ?? EMPTY;
  const pts = stats ? points(stats) : null;
  const now = progress(pts ?? 0, prestige);
  const current = now.edition;
  const reduced = useReducedMotion();
  const { look, trying, tryOn, untry } = useTryOn(saved);
  const [hot, setHot] = useState<Reward | null>(null);

  // The pick: null follows the Edition you're in, so starting the next one moves it.
  const [picked, setPicked] = useState<number | null>(null);
  const shown = picked ?? current;
  const navRef = useRef<HTMLElement>(null);
  const refocus = useRef(false);
  const pick = (c: number) => {
    if (c === shown) return;
    untry();
    setHot(null);
    setPicked(c === current ? null : c);
  };

  // ↑ and ↓ walk the Editions, and focus follows the pick.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        isTextField(e.target) ||
        (e.key !== "ArrowDown" && e.key !== "ArrowUp")
      ) {
        return;
      }
      e.preventDefault();
      const to = Math.min(
        EDITIONS,
        Math.max(1, shown + (e.key === "ArrowDown" ? 1 : -1)),
      );
      refocus.current = to !== shown;
      pick(to);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    navRef.current
      ?.querySelector<HTMLElement>('[aria-current="true"]')
      ?.focus();
  }, [shown]);

  const state = stateOf(shown, current);
  const name = COLLECTIONS[shown] ?? SURPRISE;
  const level = pts === null ? null : now.level;
  const nextText = now.ready
    ? `${ed(current + 1)} is ready`
    : now.next && pts !== null
      ? `Next: ${now.next.name}, ${String(now.hi - pts)} to go`
      : "";

  const aim = (r: Reward) => {
    tryOn(r.slot, r.id);
    setHot(r);
  };
  const leave = () => {
    untry();
    setHot(null);
  };

  const hint = () => {
    if (!hot) {
      return "Hover a reward to try it on Mur. Click one that's yours to wear it.";
    }
    const mine = isMine(hot.slot, hot.id, saved, pts, prestige);
    const h = hintFor({
      name: hot.name,
      reward: hot,
      mine,
      worn: isWorn(hot.slot, hot.id, saved, mine),
      pts,
      prestige,
    });
    return (
      <>
        <b>{h.bold}</b> {h.rest}
      </>
    );
  };

  const card = (t: number) => {
    const r = REWARDS.find((x) => x.edition === shown && x.level === t);
    const tag = (
      <span className="cp-stk-lv">
        {`Level ${String(t)}`}
        {(t === 5 || t === 10) && <em>Big</em>}
      </span>
    );
    const cost = ptsText(need(shown, t));
    if (!r) {
      return (
        <div key={t} className="cp-stk unknown">
          {tag}
          <span className="cp-q" aria-hidden="true">
            ?
          </span>
          <b>Surprise</b>
          <small>{cost}</small>
        </div>
      );
    }
    const mine = isMine(r.slot, r.id, saved, pts, prestige);
    const on = isWorn(r.slot, r.id, saved, mine);
    const isNext = state === "now" && pts !== null && t === now.level + 1;
    const text = on
      ? "Wearing"
      : mine
        ? "Yours"
        : isNext
          ? `${String(need(shown, t) - pts)} to go`
          : cost;
    return (
      <button
        key={t}
        type="button"
        className={`cp-stk ${mine ? "owned" : isNext ? "next" : "locked"}${on ? " is-on" : ""}`}
        aria-pressed={on}
        onMouseEnter={() => {
          aim(r);
        }}
        onFocus={() => {
          aim(r);
        }}
        onMouseLeave={leave}
        onBlur={leave}
        onClick={() => {
          setHot(r);
          // No wear before the first read, or the write would wipe the look.
          if (!mine || !settings) return;
          untry();
          void update({ murLook: wear(saved, r.slot, r.id) });
        }}
      >
        {tag}
        <Thumb look={thumbLook(saved, r.slot, r.id)} />
        <b>{r.name}</b>
        <small>{text}</small>
      </button>
    );
  };

  const gets = `a ${metal(shown).name.toLowerCase()} medal stamped ${roman(shown)}`;
  const foot =
    state === "done" ? (
      <p>
        <b>{`${metal(shown).name} medal ${roman(shown)}.`}</b>{" "}
        {`Pinned to Mur when ${ed(shown)} was done.`}
      </p>
    ) : state === "now" && now.ready ? (
      <>
        <p>
          <b>{`${ed(shown + 1)} is ready.`}</b>{" "}
          {`Start it for ${gets}. Everything you've collected stays yours.`}
        </p>
        <button type="button" className="cp-go" onClick={onStartEdition}>
          {`Start ${ed(shown + 1)}`}
        </button>
      </>
    ) : state === "now" && now.level === 10 ? (
      <p>{`${ed(shown + 1)} comes in the next update. Your points keep counting.`}</p>
    ) : (
      <p>
        {`Reach Level 10 (${ptsText(need(shown, 10))}) ${shown < EDITIONS ? `to start ${ed(shown + 1)}: ${gets}.` : `for ${gets}. After that, the levels keep going.`}`}
      </p>
    );

  return (
    <>
      <nav className="cp-eds" aria-label="Editions" ref={navRef}>
        <div className="cp-eds-head">
          Editions
          <span>{`${String(prestige)} of ${String(EDITIONS)} done`}</span>
        </div>
        {Array.from({ length: EDITIONS }, (_, i) => {
          const c = i + 1;
          const st = stateOf(c, current);
          const got = st === "done" ? 10 : st === "now" ? level : 0;
          const title = COLLECTIONS[c] ?? SURPRISE;
          const sub =
            st === "done"
              ? `${title} · ${metal(c).name} medal`
              : st === "now" && level !== null
                ? `${title} · Level ${String(level)}`
                : title;
          return (
            <button
              key={c}
              type="button"
              className={`cp-ed-row ${st}${c === shown ? " sel" : ""}`}
              aria-current={c === shown}
              onClick={() => {
                pick(c);
              }}
            >
              <span className="cp-ed-node" aria-hidden="true">
                {roman(c)}
              </span>
              <span className="cp-ed-name">
                <b>{ed(c)}</b>
                <small>{sub}</small>
              </span>
              <span
                className="cp-dots"
                role="img"
                aria-label={
                  got === null
                    ? "Levels unknown"
                    : `${String(got)} of 10 levels`
                }
              >
                {LEVELS.map((t) => (
                  <i
                    key={t}
                    className={
                      got === null
                        ? ""
                        : t <= got
                          ? "got"
                          : st === "now" && t === got + 1
                            ? "next"
                            : ""
                    }
                  />
                ))}
              </span>
            </button>
          );
        })}
      </nav>
      <section className="cp-ed" aria-label={ed(shown)}>
        <div className="cp-ed-head">
          <div
            className={trying ? "cp-art cp-mini trying" : "cp-art cp-mini"}
            data-motion={reduced ? "reduced" : "full"}
          >
            <div className="cp-lift">
              {/* A new piece remounts this, which replays its fade-in. Drawn at 190, the size that shows backgrounds and effects, and scaled to 128. */}
              <span
                key={trying ? JSON.stringify(look) : ""}
                className="cp-art-in"
              >
                <Mur size={190} look={look} prestige={prestige} />
              </span>
            </div>
          </div>
          <div className="cp-ed-title">
            <div className="cp-kick">
              {`${ed(shown)} · ${state === "done" ? "Done" : state === "now" ? "Now" : "Ahead"}`}
            </div>
            <h2>{name}</h2>
            {state === "now" && pts !== null && (
              <>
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
                  <span className="cp-ed-next">{nextText}</span>
                </div>
              </>
            )}
            {state === "done" && (
              <p className="cp-ed-line">
                All 10 collected. They stay Mur&apos;s for good.
              </p>
            )}
            {state === "ahead" && (
              <p className="cp-ed-line">
                {`Opens after ${ed(shown - 1)}. 20 points a level, starting at ${String(need(shown, 1))} points.`}
              </p>
            )}
          </div>
        </div>
        <div className="cp-cgrid">{LEVELS.map(card)}</div>
        <div className="cp-hint" aria-live="polite">
          {hint()}
        </div>
        <div className="cp-ed-foot">
          <MedalIcon n={shown} roomy className="cp-mi" />
          {foot}
        </div>
      </section>
    </>
  );
}
