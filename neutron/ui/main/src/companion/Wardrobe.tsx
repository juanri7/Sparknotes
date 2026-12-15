/**
 * The wardrobe (Mur tab, right): ten slot tabs, the slot's tiles, and a line
 * saying what the tile you're on is. Pointing at or focusing a tile tries it
 * on Mur (locked ones too); clicking one you own wears it. The slot tabs take
 * `←` and `→`. Color shows Colors, then Finishes.
 */
import { useEffect, useRef, useState } from "react";
import {
  COLORS,
  FREE,
  MOODS,
  Mur,
  REWARDS,
  owns,
  rewardFor,
  type Look,
  type Reward,
  type Slot,
} from "@neutron/ui-companion";
import { isTextField } from "../keymap.js";
import { hintFor, whenText } from "./hints.js";

type Tab = Exclude<Slot, "finish">;
const TABS: readonly (readonly [Tab, string])[] = [
  ["color", "Color"],
  ["mood", "Mood"],
  ["head", "Head"],
  ["eyes", "Eyes"],
  ["face", "Face"],
  ["neck", "Neck"],
  ["back", "Back"],
  ["prop", "Prop"],
  ["bg", "Background"],
  ["fx", "Effects"],
];

export function LockIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <rect x="5" y="11" width="14" height="10" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

/**
 * Mur wearing one thing, in a 72px box. It's drawn at 190px, the size that
 * shows every slot (backgrounds and effects need it), and scaled down.
 */
export function Thumb({ look }: { look: Look }) {
  return (
    <span className="cp-thumb">
      <Mur size={190} look={look} />
    </span>
  );
}

/** Mur in Mur's colour and a good mood, wearing only `id` in `slot`. */
export const thumbLook = (
  saved: Look,
  slot: Slot,
  id: string | null,
): Look => ({
  color: saved.color ?? "red",
  mood: "happy",
  ...(id !== null && { [slot]: id }),
});

interface TileData {
  slot: Slot;
  /** `null`: the None tile. */
  id: string | null;
  name: string;
  mine: boolean;
  /** What the status line says for a free tile. */
  free?: string;
  reward?: Reward;
}

/**
 * Whether you can wear it. Without a points count (the stats didn't load),
 * what's free, an earlier Edition's and whatever is already saved count.
 */
export function isMine(
  slot: Slot,
  id: string | null,
  saved: Look,
  pts: number | null,
  prestige: number,
): boolean {
  return (
    id === null ||
    owns(slot, id, pts ?? 0, prestige) ||
    (pts === null && saved[slot] === id)
  );
}

/** Whether Mur has it on (a piece you can't wear never counts, even if a saved look names it). */
export function isWorn(
  slot: Slot,
  id: string | null,
  saved: Look,
  mine: boolean,
): boolean {
  if (!mine) return false;
  if (id === null) return saved[slot] === undefined;
  if (slot === "color") {
    return saved.finish === undefined && (saved.color ?? "red") === id;
  }
  return saved[slot] === id;
}

const byWhen = (a: Reward, b: Reward): number =>
  a.edition - b.edition || a.level - b.level;

function tilesFor(
  slot: Slot,
  saved: Look,
  pts: number | null,
  prestige: number,
  withNone: boolean,
): TileData[] {
  const names: Record<string, { name: string }> =
    slot === "color" ? COLORS : slot === "mood" ? MOODS : {};
  const free = (FREE as Partial<Record<Slot, readonly string[]>>)[slot] ?? [];
  return [
    ...(withNone
      ? [{ slot, id: null, name: "None", mine: true } satisfies TileData]
      : []),
    ...free.map((id): TileData => ({
      slot,
      id,
      name: names[id]?.name ?? id,
      mine: true,
      free: id === "red" ? "Default" : "Free",
    })),
    ...REWARDS.filter((r) => r.slot === slot)
      .sort(byWhen)
      .map((r): TileData => ({
        slot,
        id: r.id,
        name: r.name,
        mine: isMine(slot, r.id, saved, pts, prestige),
        reward: r,
      })),
  ];
}

export function Wardrobe({
  saved,
  pts,
  prestige,
  tryOn,
  untry,
  onPick,
}: {
  saved: Look;
  /** Null when the stats didn't load. */
  pts: number | null;
  prestige: number;
  tryOn: (slot: Slot, id: string | null) => void;
  untry: () => void;
  /** A tile was clicked or ↵'d; `mine` says whether it can be worn. */
  onPick: (slot: Slot, id: string | null, mine: boolean) => void;
}) {
  const [tab, setTab] = useState<Tab>("color");
  const [hot, setHot] = useState<TileData | null>(null);
  const wardrobeRef = useRef<HTMLElement>(null);
  const slotsRef = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);

  const go = (to: Tab) => {
    if (to === tab) return;
    // The tiles are replaced with the slot, so focus in the wardrobe moves to the slot tab.
    refocus.current =
      wardrobeRef.current?.contains(document.activeElement) ?? false;
    untry();
    setHot(null);
    setTab(to);
  };

  // ← and → walk the slots, wrapping, like 1 and 2 switch the page's tabs.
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
        (e.key !== "ArrowRight" && e.key !== "ArrowLeft")
      ) {
        return;
      }
      e.preventDefault();
      const i = TABS.findIndex(([k]) => k === tab);
      const step = e.key === "ArrowRight" ? 1 : TABS.length - 1;
      const next = TABS[(i + step) % TABS.length];
      if (next) go(next[0]);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
  useEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    slotsRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.focus();
  }, [tab]);

  const groups: readonly (readonly [string, TileData[]])[] =
    tab === "color"
      ? [
          ["Colors", tilesFor("color", saved, pts, prestige, false)],
          ["Finishes", tilesFor("finish", saved, pts, prestige, true)],
        ]
      : [["", tilesFor(tab, saved, pts, prestige, tab !== "mood")]];
  const all = groups.flatMap(([, t]) => t);
  const label = TABS.find(([k]) => k === tab)?.[1] ?? "";

  const wearing = (t: TileData): boolean => isWorn(t.slot, t.id, saved, t.mine);

  const hint = () => {
    if (!hot) {
      return "Hover anything to try it on. Click to wear it; it saves straight away.";
    }
    if (hot.id === null) {
      const what = hot.slot === "finish" ? "finish" : label.toLowerCase();
      return (
        <>
          <b>None.</b> Takes off Mur&apos;s {what}.
        </>
      );
    }
    const h = hintFor({
      name: hot.name,
      reward: hot.reward ?? rewardFor(hot.slot, hot.id),
      mine: hot.mine,
      worn: wearing(hot),
      pts,
      prestige,
    });
    return (
      <>
        <b>{h.bold}</b> {h.rest}
      </>
    );
  };

  const aim = (t: TileData) => {
    tryOn(t.slot, t.id);
    setHot(t);
  };
  const leave = () => {
    untry();
    setHot(null);
  };

  return (
    <section className="cp-wardrobe" aria-label="Wardrobe" ref={wardrobeRef}>
      <div
        className="cp-slots"
        role="tablist"
        aria-label="Wardrobe slots"
        ref={slotsRef}
      >
        {TABS.map(([k, name]) => (
          <button
            key={k}
            type="button"
            role="tab"
            id={`cp-slot-${k}`}
            className="cp-slot"
            aria-selected={k === tab}
            aria-controls="cp-tiles"
            tabIndex={k === tab ? 0 : -1}
            onClick={() => {
              go(k);
            }}
          >
            {name}
          </button>
        ))}
      </div>
      <div className="cp-slot-head">
        <h3>{label}</h3>
        <span>{`${String(all.filter((t) => t.mine).length)} of ${String(all.length)} yours`}</span>
      </div>
      <div
        key={tab}
        className="cp-tiles-wrap"
        id="cp-tiles"
        role="tabpanel"
        aria-labelledby={`cp-slot-${tab}`}
        onMouseLeave={leave}
      >
        {groups.map(([title, tiles]) => (
          <div key={title}>
            {title && <div className="cp-sub">{title}</div>}
            <div className="cp-tiles">
              {tiles.map((t) => {
                const on = wearing(t);
                const status = on
                  ? "Wearing"
                  : t.mine
                    ? (t.free ?? "Yours")
                    : t.reward
                      ? whenText(t.reward, prestige)
                      : "";
                return (
                  <button
                    key={`${t.slot}:${t.id ?? ""}`}
                    type="button"
                    className={`cp-tile${on ? " is-on" : ""}${t.mine ? "" : " is-locked"}`}
                    aria-pressed={on}
                    onMouseEnter={() => {
                      aim(t);
                    }}
                    onFocus={() => {
                      aim(t);
                    }}
                    onBlur={leave}
                    onClick={() => {
                      setHot(t);
                      onPick(t.slot, t.id, t.mine);
                    }}
                  >
                    <Thumb look={thumbLook(saved, t.slot, t.id)} />
                    <b>{t.name}</b> <small>{status}</small>
                    {!t.mine && <LockIcon className="cp-lock" />}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="cp-hint" aria-live="polite">
        {hint()}
      </div>
    </section>
  );
}
