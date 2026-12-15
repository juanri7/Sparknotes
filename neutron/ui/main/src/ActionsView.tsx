/**
 * S8, Actions (task 19, CAP-11 / FR-23; Wave 2), a rail destination in the
 * Gallery.
 *
 * Action items live in their notes (`meta.actions`). The host groups the open
 * ones by due date against the local today (Overdue, Due soon, Later, No date)
 * and keeps every done one, newest first, for the Completed tab. A row shows
 * its due chip, the note it came from (a click opens it) and the day it was
 * created. The chip, "+ Date" or `D` open the due date popover.
 *
 * - Space toggles done (ACT-02): on Open it is the completion moment, on
 *   Completed it reopens the item
 * - Alt+ArrowUp/ArrowDown reorders within the note (ACT-03)
 * - `/` focuses the filter, which filters by text or note title (ACT-04)
 * - Enter jumps to the source note (ACT-05)
 * - D sets the cursor row's due date
 *
 * The completion moment: the tick draws and square sparks pop, the shell plays
 * Mur's happy reaction and the "Done" toast with Undo (`onToggled`), then the
 * row folds away and the Completed count bumps. Under reduced motion the item
 * simply moves. The list is one tab stop with a cursor (the inverted row, the
 * cadmium bar when it has focus); Space and Enter are the list's, never the
 * filter's, so typing a space in the filter toggles nothing.
 *
 * States: rows on the plinth tone while it loads, Mur and a line when there is
 * nothing, all done when nothing is open, a banner (cause and Retry) when the
 * host can't answer.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type { CommandValue } from "@neutron/contracts";
import { Companion } from "@neutron/ui-companion";
import { isReducedMotion } from "@neutron/ui-motion";
import { murSizes } from "@neutron/ui-tokens";
import type { MainHost } from "./host.js";
import { isTextField } from "./keymap.js";
import { Banner, Icon } from "./shell/chrome.js";
import {
  dayOf,
  daysFrom,
  dueChips,
  dueLabel,
  localDay,
  weekday,
} from "./shell/due.js";
import { dayLabel } from "./shell/format.js";
import "./shell/panes.css";

type ActionsList = CommandValue<"actions.list">;
type ActionItem = ActionsList["done"][number];
type Tab = "open" | "done";

const actionKey = (item: Pick<ActionItem, "noteId" | "id">): string =>
  `${item.noteId}:${item.id}`;

const OPEN_GROUPS = [
  { key: "overdue", label: "Overdue" },
  { key: "dueSoon", label: "Due soon" },
  { key: "later", label: "Later" },
  { key: "undated", label: "No date" },
] as const;
const DONE_GROUPS = [
  { key: "today", label: "Done today" },
  { key: "yesterday", label: "Done yesterday" },
  { key: "earlier", label: "Done earlier" },
] as const;

/** The completion moment: the tick and sparks, the fold, then gone. */
const FOLD_MS = 380;
const GONE_MS = 620;
/** Eight square sparks round the box, as [dx, dy] in px. */
const SPARKS = Array.from({ length: 8 }, (_, i) => {
  const a = (i * Math.PI) / 4;
  const r = i % 2 === 0 ? 22 : 30;
  return [Math.round(Math.cos(a) * r), Math.round(Math.sin(a) * r)] as const;
});

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const withKey = (
  s: ReadonlySet<string>,
  k: string,
  on: boolean,
): ReadonlySet<string> => {
  const next = new Set(s);
  if (on) next.add(k);
  else next.delete(k);
  return next;
};

// ---- local calendar days -------------------------------------------------

/** The due chip of an open item: how late or near, in the host's groups. */
function dueChip(due: string | undefined, today: Date) {
  if (due === undefined) return { label: "+ Date", tone: "is-none" };
  const n = daysFrom(today, dayOf(due));
  const tone = n < 0 ? "is-late" : n < 7 ? "is-soon" : "is-later";
  return { label: dueLabel(due, today), tone };
}

/** "today", "yesterday" or the date: for "Created …" and the done day. */
function dayWord(day: Date, today: Date): string {
  const n = daysFrom(today, day);
  if (n === 0) return "today";
  if (n === -1) return "yesterday";
  return dayLabel(day.getTime(), today.getTime());
}
const capitalized = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

/** The local day an item was done; undefined when it has no `doneAt`. */
function doneDay(item: ActionItem): Date | undefined {
  if (item.doneAt === undefined) return undefined;
  const d = new Date(item.doneAt);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

interface Props {
  host: MainHost;
  /** Jump to a note in the editor (ACT-05). */
  onJumpToNote: (noteId: string) => void;
  /**
   * An item was checked off (`done`) or reopened, and the host saved it. The
   * shell answers: Mur's happy reaction and the toast with Undo.
   */
  onToggled?: (item: ActionItem, done: boolean) => void;
}

export function ActionsView({
  host,
  onJumpToNote,
  onToggled,
}: Props): React.JSX.Element {
  const [list, setList] = useState<ActionsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState<Tab>("open");
  // Track the cursor by stable (noteId, actionId) key so Alt+Arrow reorders
  // keep following the moved item cleanly.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  /** The row whose due date popover is open. */
  const [popKey, setPopKey] = useState<string | null>(null);
  /** Rows in the completion moment: ticked (with sparks), then folding. */
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [folding, setFolding] = useState<ReadonlySet<string>>(new Set());
  /** Bumps the Completed count; 0 until something is checked off. */
  const [bump, setBump] = useState(0);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const openTabRef = useRef<HTMLButtonElement | null>(null);
  const doneTabRef = useRef<HTMLButtonElement | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const initialHostRef = useRef<MainHost | null>(null);
  const initialFocusedRef = useRef(false);
  // While a row folds away the list on screen holds still; a fresh list
  // waits here and lands when the last fold ends.
  const holdRef = useRef(0);
  const heldRef = useRef<ActionsList | null>(null);
  const busyRef = useRef(new Set<string>());
  const onToggledRef = useRef(onToggled);
  onToggledRef.current = onToggled;
  const ids = useId();

  // The host groups against the local day it listed on.
  const listedDayRef = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const day = localDay();
    try {
      const v = await host.invoke("actions.list", {});
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      listedDayRef.current = day;
      if (holdRef.current > 0) heldRef.current = v;
      else setList(v);
      setError(null);
    } catch (e) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [host]);

  // Load once per host instance (deduped across StrictMode double-mount) and
  // re-list when any note changes (toggle/reorder from elsewhere, or a fresh
  // enrichment landing new items).
  useEffect(() => {
    mountedRef.current = true;
    if (initialHostRef.current !== host) {
      initialHostRef.current = host;
      void refresh();
    }
    const stop = host.onNoteChanged(() => {
      void refresh();
    });
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, [host, refresh]);

  // Spark stays open for days: when the local day turns (past midnight, or
  // brought to the front the next morning), list again so Due soon items
  // become Overdue.
  useEffect(() => {
    const check = () => {
      const listed = listedDayRef.current;
      if (listed !== null && listed !== localDay()) void refresh();
    };
    const timer = setInterval(check, 60_000);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [refresh]);

  const todayIso = localDay();
  const today = useMemo(() => dayOf(todayIso), [todayIso]);

  const openCount = list
    ? OPEN_GROUPS.reduce((n, g) => n + list.groups[g.key].length, 0)
    : 0;
  const doneCount = list ? list.done.length : 0;

  const sections = useMemo(() => {
    if (!list) return [];
    const q = filter.trim().toLowerCase();
    const match = (it: ActionItem) =>
      q === "" ||
      it.text.toLowerCase().includes(q) ||
      it.noteTitle.toLowerCase().includes(q);
    if (tab === "open") {
      return OPEN_GROUPS.map((g) => ({
        ...g,
        items: list.groups[g.key].filter(match),
      }));
    }
    const by = { today: [], yesterday: [], earlier: [] } as Record<
      (typeof DONE_GROUPS)[number]["key"],
      ActionItem[]
    >;
    for (const it of list.done) {
      if (!match(it)) continue;
      const day = doneDay(it);
      const n = day ? daysFrom(today, day) : -2;
      by[n === 0 ? "today" : n === -1 ? "yesterday" : "earlier"].push(it);
    }
    return DONE_GROUPS.map((g) => ({ ...g, items: by[g.key] }));
  }, [list, filter, tab, today]);

  const visible = useMemo(() => sections.flatMap((s) => s.items), [sections]);

  const focusIdx = useMemo(() => {
    if (visible.length === 0) return -1;
    if (focusKey === null) return 0;
    const found = visible.findIndex((v) => actionKey(v) === focusKey);
    return found >= 0 ? found : 0;
  }, [visible, focusKey]);
  // No effect syncs `focusKey` to the first row: `focusIdx` already falls back
  // to it, and an effect could land after an early key and undo the move.

  // Focus the list once items land on mount, without stealing focus from an
  // explicit filter interaction or an open modal dialog.
  useEffect(() => {
    if (initialFocusedRef.current || visible.length === 0) return;
    const el = listRef.current;
    if (!el) return;
    initialFocusedRef.current = true;
    const active = document.activeElement;
    if (
      active === filterRef.current ||
      (active instanceof HTMLElement &&
        (active.closest('[role="dialog"]') !== null ||
          active.closest(".pane-actions-view") !== null))
    ) {
      return;
    }
    el.focus();
  }, [visible.length]);

  // Keep the cursor row in view as it moves.
  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [focusKey, focusIdx, visible.length]);

  // Intercept `/` in Actions before `MainRootV2`'s window handler can kick
  // back to Inbox search, even when focus is outside `listRef`.
  useLayoutEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.key !== "/" ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey
      ) {
        return;
      }
      if (!filterRef.current) return;
      if (isTextField(e.target)) return;
      if (
        e.target instanceof Element &&
        e.target.closest('[role="dialog"]') !== null
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      filterRef.current.focus();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, []);

  /** A fold ended: the newest list lands once nothing else is folding. */
  const release = useCallback(() => {
    holdRef.current -= 1;
    const held = heldRef.current;
    if (holdRef.current === 0 && held) {
      heldRef.current = null;
      setList(held);
    }
  }, []);

  const toggle = useCallback(
    async (item: ActionItem) => {
      const k = actionKey(item);
      if (busyRef.current.has(k)) return;
      busyRef.current.add(k);
      const done = !item.done;
      const moment = done && !isReducedMotion();
      if (moment) {
        holdRef.current += 1;
        setTicked((s) => withKey(s, k, true));
      }
      let listed: Promise<void> | undefined;
      try {
        await host.invoke("actions.toggle", {
          noteId: item.noteId,
          actionId: item.id,
          done,
        });
        onToggledRef.current?.(item, done);
        listed = refresh();
        if (moment) {
          await sleep(FOLD_MS);
          const row = [
            ...(listRef.current?.querySelectorAll<HTMLElement>("[data-key]") ??
              []),
          ].find((el) => el.dataset.key === k);
          row?.style.setProperty(
            "--pane-fold-h",
            `${String(row.offsetHeight)}px`,
          );
          setFolding((s) => withKey(s, k, true));
          await sleep(GONE_MS - FOLD_MS);
          setBump((b) => b + 1);
        }
        // The list without the item is in hand before the row lets go.
        await listed;
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
      if (moment) {
        setTicked((s) => withKey(s, k, false));
        setFolding((s) => withKey(s, k, false));
        release();
      }
      busyRef.current.delete(k);
    },
    [host, refresh, release],
  );

  const reorder = useCallback(
    async (item: ActionItem, direction: "up" | "down") => {
      try {
        await host.invoke("actions.reorder", {
          noteId: item.noteId,
          actionId: item.id,
          direction,
        });
        if (mountedRef.current) await refresh();
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [host, refresh],
  );

  const closePop = useCallback(() => {
    setPopKey(null);
    listRef.current?.focus();
  }, []);

  const setDue = useCallback(
    async (item: ActionItem, due: string | null) => {
      closePop();
      try {
        await host.invoke("actions.set_due", {
          noteId: item.noteId,
          actionId: item.id,
          due,
        });
        if (mountedRef.current) await refresh();
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [host, refresh, closePop],
  );

  const showTab = (next: Tab) => {
    setTab(next);
    setPopKey(null);
  };

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // The filter is a text field: its keys are its own, except that `↓` and
      // Enter hand the keyboard to the list, and Esc clears it and does too.
      if (e.target === filterRef.current) {
        if (e.key === "ArrowDown" || e.key === "Enter") {
          e.preventDefault();
          listRef.current?.focus();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setFilter("");
          listRef.current?.focus();
        }
        return;
      }
      const cur = focusIdx >= 0 ? visible[focusIdx] : undefined;
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const d = e.key === "ArrowDown" ? 1 : -1;
        if (e.altKey && cur) {
          // ACT-03: Alt+Arrow reorders within the note; keep focus on the moved item.
          if (tab !== "open") return;
          setFocusKey(actionKey(cur));
          void reorder(cur, d === 1 ? "down" : "up");
        } else {
          const n = visible.length;
          if (n === 0) return;
          const base = focusIdx >= 0 ? focusIdx : 0;
          const next = visible[(base + d + n) % n];
          if (next) setFocusKey(actionKey(next));
        }
      } else if (e.key === " " && cur) {
        // ACT-02: Space toggles done.
        e.preventDefault();
        setFocusKey(actionKey(cur));
        void toggle(cur);
      } else if (e.key === "Enter" && cur) {
        // ACT-05: jump to the source note.
        e.preventDefault();
        onJumpToNote(cur.noteId);
      } else if ((e.key === "d" || e.key === "D") && plain && cur) {
        if (tab !== "open") return;
        e.preventDefault();
        setFocusKey(actionKey(cur));
        setPopKey(actionKey(cur));
      } else if (e.key === "/" && plain) {
        e.preventDefault();
        e.stopPropagation();
        filterRef.current?.focus();
      }
    },
    [visible, focusIdx, tab, toggle, reorder, onJumpToNote],
  );

  const onTabsKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = tab === "open" ? "done" : "open";
    showTab(next);
    (next === "open" ? openTabRef : doneTabRef).current?.focus();
  };

  const nothing = list !== null && openCount + doneCount === 0;
  const tabTotal = tab === "open" ? openCount : doneCount;
  const allDone =
    list !== null && !nothing && tab === "open" && openCount === 0;
  const noneDone =
    list !== null && !nothing && tab === "done" && doneCount === 0;
  const noMatch = tabTotal > 0 && visible.length === 0;

  let flat = 0;
  return (
    <div className="pane-view pane-actions-view">
      {!nothing && (
        <div className="pane-view-top pane-actions-top">
          <div
            className="pane-tabs"
            role="tablist"
            aria-label="Actions"
            onKeyDown={onTabsKeyDown}
          >
            <button
              ref={openTabRef}
              type="button"
              role="tab"
              id={`${ids}-open`}
              className="pane-tab"
              aria-selected={tab === "open"}
              aria-controls={`${ids}-panel`}
              tabIndex={tab === "open" ? 0 : -1}
              onClick={() => {
                showTab("open");
              }}
            >
              Open <span className="pane-tab-count">{openCount}</span>
            </button>
            <button
              ref={doneTabRef}
              type="button"
              role="tab"
              id={`${ids}-done`}
              className="pane-tab"
              aria-selected={tab === "done"}
              aria-controls={`${ids}-panel`}
              tabIndex={tab === "done" ? 0 : -1}
              onClick={() => {
                showTab("done");
              }}
            >
              Completed{" "}
              <span
                key={bump}
                className={"pane-tab-count" + (bump > 0 ? " is-bump" : "")}
              >
                {doneCount}
              </span>
            </button>
          </div>
          <div className="shell-search pane-filter">
            <Icon name="search" size={16} />
            <input
              ref={filterRef}
              type="search"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
              }}
              onKeyDown={onKeyDown}
              placeholder="Filter actions"
              aria-label="Filter action items"
              aria-keyshortcuts="/"
              autoComplete="off"
              spellCheck={false}
            />
            <span className="shell-search-hint" aria-hidden="true">
              /
            </span>
          </div>
        </div>
      )}

      {error && (
        <Banner
          alert
          label="Couldn't read your actions."
          cause={
            list
              ? "What you see may be out of date."
              : "They are still in your notes."
          }
          detail={error}
          action={{
            label: "Retry",
            run: () => {
              void refresh();
            },
          }}
        />
      )}

      {!list && !error && (
        <div className="pane-skeleton" aria-busy="true" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="pane-skeleton-row">
              <span className="shell-skeleton-bar" />
              <span className="shell-skeleton-bar shell-skeleton-short" />
            </div>
          ))}
        </div>
      )}

      {nothing && (
        <div className="shell-empty pane-empty">
          <Companion size={murSizes.emptyState} />
          <h2 className="shell-empty-title">No actions yet.</h2>
          <p className="shell-empty-line">
            Press + Action on any line of a note, and it lands here.
          </p>
        </div>
      )}

      {!nothing && list && (
        <div
          role="tabpanel"
          id={`${ids}-panel`}
          aria-labelledby={`${ids}-${tab}`}
          className="pane-actions-panel"
        >
          {allDone && (
            <div className="pane-alldone">
              <Companion size={56} state="celebrate" />
              <p>All done.</p>
            </div>
          )}

          {noneDone && <p className="shell-nomatch">Nothing completed yet.</p>}

          {noMatch && (
            <p className="shell-nomatch" role="status">
              No actions match “{filter.trim()}”.{" "}
              <span>Esc clears the filter.</span>
            </p>
          )}

          {visible.length > 0 && (
            <div
              ref={listRef}
              className="pane-actions-list"
              tabIndex={0}
              aria-label="Action items"
              onKeyDown={onKeyDown}
            >
              {sections.map(
                (s) =>
                  s.items.length > 0 && (
                    <section key={s.key} aria-label={s.label}>
                      <h2
                        className={
                          "pane-group" +
                          (s.key === "overdue" ? " is-overdue" : "")
                        }
                      >
                        <span>{s.label}</span>
                        <span className="pane-group-count">
                          {s.items.length}
                        </span>
                      </h2>
                      <ul className="pane-action-rows">
                        {s.items.map((it) => {
                          const k = actionKey(it);
                          const here = flat++ === focusIdx;
                          const checked = it.done || ticked.has(k);
                          const chip = dueChip(it.due, today);
                          const doneOn = doneDay(it);
                          return (
                            <li
                              key={k}
                              data-key={k}
                              className={
                                "pane-action" +
                                (it.done ? " is-done" : "") +
                                (here ? " is-cursor" : "") +
                                (ticked.has(k) ? " is-ticked" : "") +
                                (folding.has(k) ? " is-folding" : "")
                              }
                              aria-current={here ? "true" : undefined}
                              onClick={() => {
                                setFocusKey(k);
                                listRef.current?.focus();
                              }}
                              onDoubleClick={() => {
                                void toggle(it);
                              }}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                className="pane-check"
                                aria-checked={checked}
                                aria-label={`Mark "${it.text}" ${it.done ? "not done" : "done"}`}
                                tabIndex={-1}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setFocusKey(k);
                                  listRef.current?.focus();
                                  void toggle(it);
                                }}
                              >
                                <svg
                                  className="pane-tick"
                                  viewBox="0 0 18 18"
                                  aria-hidden="true"
                                >
                                  <path d="M4 9.5l3.2 3.2L14 6" />
                                </svg>
                                {ticked.has(k) &&
                                  SPARKS.map(([dx, dy], i) => (
                                    <span
                                      key={i}
                                      className="pane-spark"
                                      aria-hidden="true"
                                      style={
                                        {
                                          "--dx": `${String(dx)}px`,
                                          "--dy": `${String(dy)}px`,
                                        } as CSSProperties
                                      }
                                    />
                                  ))}
                              </button>
                              <span className="pane-action-text">
                                {it.text}
                              </span>
                              {tab === "open" ? (
                                <button
                                  type="button"
                                  className={`pane-due ${chip.tone}`}
                                  tabIndex={-1}
                                  aria-haspopup="dialog"
                                  aria-expanded={popKey === k}
                                  aria-label={
                                    it.due === undefined
                                      ? "Add a due date"
                                      : `Due ${chip.label}`
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setFocusKey(k);
                                    setPopKey(k);
                                  }}
                                >
                                  {chip.label}
                                </button>
                              ) : (
                                <span className="pane-due">
                                  {doneOn
                                    ? capitalized(dayWord(doneOn, today))
                                    : ""}
                                </span>
                              )}
                              <span className="pane-action-meta">
                                <button
                                  type="button"
                                  className="pane-action-note"
                                  tabIndex={-1}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onJumpToNote(it.noteId);
                                  }}
                                  title={`Open note: ${it.noteTitle}`}
                                >
                                  {it.noteTitle || "Untitled"}
                                </button>
                                <span aria-hidden="true">·</span>
                                <span>
                                  Created {dayWord(dayOf(it.createdAt), today)}
                                </span>
                              </span>
                              {popKey === k && tab === "open" && (
                                <DuePopover
                                  due={it.due}
                                  today={today}
                                  onPick={(due) => {
                                    void setDue(it, due);
                                  }}
                                  onClose={closePop}
                                />
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  ),
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The due date popover: Today, Tomorrow, Next week (next Monday), a date, and
 * Remove date when one is set. ↑/↓ walk the choices, Esc closes, and focus
 * leaving closes it too. A date picked from the calendar lands at once; a
 * typed one lands on Enter, so a half-typed year never does.
 */
function DuePopover({
  due,
  today,
  onPick,
  onClose,
}: {
  due: string | undefined;
  today: Date;
  onPick: (due: string | null) => void;
  onClose: () => void;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const typed = useRef(false);
  const [picked, setPicked] = useState(due ?? "");
  useEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, []);

  // Next week's hint also names the date: "Mon Dec 14".
  const choices = dueChips(today).map((c) => {
    const day = dayOf(c.due);
    const date =
      c.label === "Next week"
        ? ` ${dayLabel(day.getTime(), today.getTime())}`
        : "";
    return { ...c, hint: `${weekday(day)}${date}` };
  });

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The popover's keys are its own: nothing behind it hears them.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (
      (e.key === "ArrowDown" || e.key === "ArrowUp") &&
      e.target instanceof HTMLButtonElement
    ) {
      e.preventDefault();
      const items = [
        ...(ref.current?.querySelectorAll<HTMLElement>("button, input") ?? []),
      ];
      const n = items.length;
      const at = items.indexOf(e.target);
      items[(at + (e.key === "ArrowDown" ? 1 : -1) + n) % n]?.focus();
    }
  };

  return (
    <div
      ref={ref}
      className="pane-due-pop"
      role="dialog"
      aria-label="Due date"
      onKeyDown={onKeyDown}
      onClick={(e) => {
        e.stopPropagation();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
      }}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget)) onClose();
      }}
    >
      <p className="pane-due-pop-label">Due</p>
      {choices.map((c) => (
        <button
          key={c.label}
          type="button"
          className="shell-context-item pane-due-pop-item"
          onClick={() => {
            onPick(c.due);
          }}
        >
          {c.label} <span className="pane-due-pop-hint">{c.hint}</span>
        </button>
      ))}
      <label className="pane-due-pop-date">
        <span className="pane-due-pop-label">Pick a date</span>
        <span className="pane-field">
          <input
            type="date"
            value={picked}
            onChange={(e) => {
              setPicked(e.target.value);
              if (!typed.current && e.target.value) onPick(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (picked) onPick(picked);
              } else if (e.key !== "Tab" && e.key !== "Escape") {
                typed.current = true;
              }
            }}
          />
        </span>
      </label>
      {due !== undefined && (
        <button
          type="button"
          className="shell-context-item pane-due-pop-item"
          onClick={() => {
            onPick(null);
          }}
        >
          Remove date
        </button>
      )}
    </div>
  );
}
