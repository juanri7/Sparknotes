/**
 * S8, Actions (task 19, CAP-11 / FR-23; Wave 2), a rail destination in the
 * Gallery.
 *
 * Action items live in their notes (`meta.actions`). The host groups the open
 * ones by due date against the local today and keeps every done one, newest
 * first, for the Completed tab. Open leads with Focus (late, and due today),
 * then Due soon, Later, No date; or, grouped by Color, Focus then a section per
 * colour and No color last. The colour chips filter both tabs. No counts.
 *
 * A row is one line: the box, the note's colour dot (left out under its own
 * colour's heading), the words (hover names the note), Snooze on hover or the
 * cursor row, and a plain due label. Snooze or `D` opens "Snooze until".
 *
 * - Space toggles done (ACT-02): on Open it is the completion moment, on
 *   Completed it reopens the item
 * - Alt+ArrowUp/ArrowDown reorders within the note (ACT-03)
 * - `/` brings out the filter (text or note title, ACT-04); Esc puts it away
 * - Enter or a double-click jumps to the source note (ACT-05)
 * - D snoozes the cursor row; if it leaves its section the cursor stays put
 *
 * The completion moment: the tick draws and square sparks pop, the shell plays
 * Mur's happy reaction and the "Done" toast with Undo (`onToggled`), then the
 * row folds away. Under reduced motion the item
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
import { flushSync } from "react-dom";
import type { ColorNames, CommandValue, NoteColor } from "@neutron/contracts";
import { Companion } from "@neutron/ui-companion";
import { isReducedMotion } from "@neutron/ui-motion";
import { murSizes } from "@neutron/ui-tokens";
import type { MainHost } from "./host.js";
import { isTextField } from "./keymap.js";
import { Banner, Icon } from "./shell/chrome.js";
import { DuePopover } from "./shell/DuePopover.js";
import { COLORS, ColorChips, Swatch, colorName } from "./shell/colors.js";
import { RadioGroup } from "./shell/controls.js";
import { dayOf, daysFrom, dueLabel, localDay } from "./shell/due.js";
import type { ActionSounds } from "./shell/sound.js";
import { SWEEP } from "./shell/sweep.js";
import "./shell/panes.css";

type ActionsList = CommandValue<"actions.list">;
type ActionItem = ActionsList["done"][number];
type Tab = "open" | "done";

const actionKey = (item: Pick<ActionItem, "noteId" | "id">): string =>
  `${item.noteId}:${item.id}`;

const OPEN_KEYS = ["overdue", "dueSoon", "later", "undated"] as const;
const DONE_GROUPS = [
  { key: "today", label: "Done today" },
  { key: "yesterday", label: "Done yesterday" },
  { key: "earlier", label: "Done earlier" },
] as const;

/** The completion moment: the pop, sparks and wave, the fold, then gone. */
const FOLD_MS = 600;
const GONE_MS = 840;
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

/** An open item's due label: how late or near. None when undated. */
function dueTag(due: string | undefined, today: Date) {
  if (due === undefined) return undefined;
  const n = daysFrom(today, dayOf(due));
  const tone = n < 0 ? "is-late" : n < 7 ? "is-soon" : "is-later";
  return { label: dueLabel(due, today), tone };
}

/** The local day an item was done; undefined when it has no `doneAt`. */
function doneDay(item: ActionItem): Date | undefined {
  if (item.doneAt === undefined) return undefined;
  const d = new Date(item.doneAt);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** The key of the section holding the row with key `k`. */
const sectionOf = (sections: Section[], k: string): string | undefined =>
  sections.find((s) => s.items.some((it) => actionKey(it) === k))?.key;

/** How Open groups (by due date or by colour) and the colour it filters to. */
export interface ActionsViewState {
  groupBy: "due" | "color";
  color: NoteColor | null;
}
const DEFAULT_VIEW: ActionsViewState = { groupBy: "due", color: null };

/** A heading and its rows; a colour section carries its colour. */
interface Section {
  key: string;
  label: string;
  color?: NoteColor;
  items: ActionItem[];
}

interface Props {
  host: MainHost;
  /** Jump to a note in the editor (ACT-05), with the action's lines to land on. */
  onJumpToNote: (noteId: string, lines?: readonly string[]) => void;
  /** An action was removed: the shell's toast, and what Undo does. */
  onToast?: (text: string, undo: () => void) => void;
  /**
   * An item was checked off (`done`) or reopened, and the host saved it. The
   * shell answers: Mur's happy reaction and the toast with Undo.
   */
  onToggled?: (item: ActionItem, done: boolean) => void;
  /** The user's colour names, for the chips and the colour headings. */
  colorNames?: ColorNames | undefined;
  /** Grouping and colour filter. The shell keeps them for the session. */
  view?: ActionsViewState;
  onView?: (view: ActionsViewState) => void;
  /** The click and the chime; null when Sounds is off. */
  sounds?: ActionSounds | null;
}

export function ActionsView({
  host,
  onJumpToNote,
  onToast,
  onToggled,
  colorNames,
  view,
  onView,
  sounds = null,
}: Props): React.JSX.Element {
  const [ownView, setOwnView] = useState<ActionsViewState>(
    view ?? DEFAULT_VIEW,
  );
  const current = view ?? ownView;
  const onViewRef = useRef(onView);
  onViewRef.current = onView;
  const setView = useCallback((next: ActionsViewState) => {
    setOwnView(next);
    onViewRef.current?.(next);
  }, []);
  /** The filter field shows after `/`, and while it holds text. */
  const [filterShown, setFilterShown] = useState(false);
  /** False while there is nothing at all, so `/` goes on to the Inbox. */
  const canFilterRef = useRef(true);
  const [list, setList] = useState<ActionsList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [tab, setTab] = useState<Tab>("open");
  // Track the cursor by stable (noteId, actionId) key so Alt+Arrow reorders
  // keep following the moved item cleanly.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  /** The row whose due date popover is open. */
  const [popKey, setPopKey] = useState<string | null>(null);
  /** The row whose "⋯" menu is open. */
  const [moreKey, setMoreKey] = useState<string | null>(null);
  /** Rows in the completion moment: ticked (with sparks), then folding. */
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [folding, setFolding] = useState<ReadonlySet<string>>(new Set());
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
  // Rows whose fold has ended but whose list hasn't landed: they stay folded
  // and busy, so they don't spring back open mid-run.
  const foldedRef = useRef(new Set<string>());
  const busyRef = useRef(new Set<string>());
  const onToggledRef = useRef(onToggled);
  onToggledRef.current = onToggled;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const soundsRef = useRef(sounds);
  soundsRef.current = sounds;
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
    ? OPEN_KEYS.reduce((n, k) => n + list.groups[k].length, 0)
    : 0;
  const doneCount = list ? list.done.length : 0;

  // The colours in use across both tabs, so the chips hold still between them.
  const inUse = useMemo((): NoteColor[] => {
    if (!list) return [];
    const all = [...OPEN_KEYS.flatMap((k) => list.groups[k]), ...list.done];
    return COLORS.map((c) => c.key).filter((k) =>
      all.some((it) => it.color === k),
    );
  }, [list]);
  const activeColor =
    current.color !== null && inUse.includes(current.color)
      ? current.color
      : null;
  // A filter on a colour nothing has any more goes back to All.
  useEffect(() => {
    if (list && current.color !== null && activeColor === null) {
      setView({ ...current, color: null });
    }
  }, [list, current, activeColor, setView]);

  const sections = useMemo((): Section[] => {
    if (!list) return [];
    const q = filter.trim().toLowerCase();
    const keep = (it: ActionItem) =>
      (activeColor === null || it.color === activeColor) &&
      (q === "" ||
        it.text.toLowerCase().includes(q) ||
        it.noteTitle.toLowerCase().includes(q));
    if (tab === "open") {
      const g = list.groups;
      // Focus: what is late and what is due today, by the day the labels use.
      const focus: Section = {
        key: "focus",
        label: "Focus",
        items: [
          ...g.overdue,
          ...g.dueSoon.filter((it) => it.due === todayIso),
        ].filter(keep),
      };
      const soon = g.dueSoon.filter((it) => it.due !== todayIso).filter(keep);
      const later = g.later.filter(keep);
      const undated = g.undated.filter(keep);
      if (current.groupBy === "due") {
        return [
          focus,
          { key: "dueSoon", label: "Due soon", items: soon },
          { key: "later", label: "Later", items: later },
          { key: "undated", label: "No date", items: undated },
        ];
      }
      // By colour: each section by due date (undated last), then order.
      const rest = [...soon, ...later, ...undated].sort(
        (a, b) =>
          (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.order - b.order,
      );
      return [
        focus,
        ...COLORS.map((c): Section => ({
          key: c.key,
          label: colorName(c.key, colorNames),
          color: c.key,
          items: rest.filter((it) => it.color === c.key),
        })),
        {
          key: "nocolor",
          label: "No color",
          items: rest.filter((it) => it.color === undefined),
        },
      ];
    }
    const by = { today: [], yesterday: [], earlier: [] } as Record<
      (typeof DONE_GROUPS)[number]["key"],
      ActionItem[]
    >;
    for (const it of list.done) {
      if (!keep(it)) continue;
      const day = doneDay(it);
      const n = day ? daysFrom(today, day) : -2;
      by[n === 0 ? "today" : n === -1 ? "yesterday" : "earlier"].push(it);
    }
    return DONE_GROUPS.map((g) => ({ ...g, items: by[g.key] }));
  }, [
    list,
    filter,
    tab,
    today,
    todayIso,
    activeColor,
    current.groupBy,
    colorNames,
  ]);

  const visible = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  /** Set by a snooze, read once the list comes back. */
  const snoozedRef = useRef<{
    key: string;
    from: string | undefined;
    next: string | undefined;
  } | null>(null);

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
    // Without preventScroll, a list taller than the pane scrolls its top to
    // the pane's top and the header (tabs, chips, grouping) goes out of sight.
    el.focus({ preventScroll: true });
  }, [visible.length]);

  // Keep the cursor row in view as it moves.
  useEffect(() => {
    listRef.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [focusKey, focusIdx, visible.length]);

  /** Bring out the filter field and put the keyboard in it. */
  const showFilter = useCallback(() => {
    flushSync(() => {
      setFilterShown(true);
    });
    filterRef.current?.focus();
  }, []);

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
      if (!canFilterRef.current) return;
      if (isTextField(e.target)) return;
      if (
        e.target instanceof Element &&
        e.target.closest('[role="dialog"]') !== null
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      showFilter();
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [showFilter]);

  /** A fold ended: the newest list lands once nothing else is folding, and
   *  every folded row lets go with it. */
  const release = useCallback(() => {
    holdRef.current -= 1;
    if (holdRef.current > 0) return;
    const held = heldRef.current;
    heldRef.current = null;
    const folded = [...foldedRef.current];
    foldedRef.current.clear();
    if (held) setList(held);
    const drop = (s: ReadonlySet<string>) =>
      folded.reduce((acc, k) => withKey(acc, k, false), s);
    setTicked(drop);
    setFolding(drop);
    for (const k of folded) busyRef.current.delete(k);
  }, []);

  /** `press`: Space, which clicks at the done (a box clicks on pointerdown). */
  const toggle = useCallback(
    async (item: ActionItem, press = false) => {
      const k = actionKey(item);
      if (busyRef.current.has(k)) return;
      busyRef.current.add(k);
      const done = !item.done;
      const moment = done && !isReducedMotion();
      if (done) {
        if (press) soundsRef.current?.click();
        soundsRef.current?.chime();
        // The cursor moves on at once, to the next row not mid-moment (else
        // the nearest above), so Space Space checks off two.
        const at = visible.findIndex((v) => actionKey(v) === k);
        const next = [
          ...visible.slice(at + 1),
          ...visible.slice(0, Math.max(at, 0)).reverse(),
        ].find((v) => !busyRef.current.has(actionKey(v)));
        if (next) setFocusKey(actionKey(next));
      }
      if (moment) {
        holdRef.current += 1;
        setTicked((s) => withKey(s, k, true));
      }
      let listed: Promise<void> | undefined;
      let saved = false;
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
        }
        // The list without the item is in hand before the row lets go.
        await listed;
        saved = true;
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
      if (moment && saved) {
        // Folded until the list without it lands (release lets it go).
        foldedRef.current.add(k);
        release();
        return;
      }
      if (moment) {
        setTicked((s) => withKey(s, k, false));
        setFolding((s) => withKey(s, k, false));
        release();
      }
      busyRef.current.delete(k);
    },
    [host, refresh, release, visible],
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
    setMoreKey(null);
    listRef.current?.focus({ preventScroll: true });
  }, []);

  /** Remove an action from the list; its note's line keeps its text. Undo brings it back. */
  const remove = useCallback(
    async (item: ActionItem) => {
      closePop();
      const k = actionKey(item);
      if (busyRef.current.has(k)) return;
      const at = visible.findIndex((v) => actionKey(v) === k);
      const near = visible[at + 1] ?? visible[at - 1];
      if (near) setFocusKey(actionKey(near));
      const send = (removed: boolean) =>
        host.invoke("actions.remove", {
          noteId: item.noteId,
          actionId: item.id,
          removed,
        });
      try {
        await send(true);
        onToastRef.current?.("Removed", () => {
          void send(false).then(
            () => refresh(),
            (e: unknown) => {
              if (mountedRef.current) {
                setError(e instanceof Error ? e.message : String(e));
              }
            },
          );
        });
        if (mountedRef.current) await refresh();
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [host, refresh, closePop, visible],
  );

  const setDue = useCallback(
    async (item: ActionItem, due: string | null) => {
      closePop();
      const k = actionKey(item);
      const at = visible.findIndex((v) => actionKey(v) === k);
      const near = visible[at + 1] ?? visible[at - 1];
      snoozedRef.current = {
        key: k,
        from: sectionOf(sections, k),
        next: near && actionKey(near),
      };
      try {
        await host.invoke("actions.set_due", {
          noteId: item.noteId,
          actionId: item.id,
          due,
        });
        if (mountedRef.current) await refresh();
      } catch (e) {
        snoozedRef.current = null;
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
    },
    [host, refresh, closePop, visible, sections],
  );

  // A snoozed row that moved to another section leaves the cursor in its old
  // place: on the row that was under it, else the one above.
  useLayoutEffect(() => {
    const m = snoozedRef.current;
    if (!m) return;
    snoozedRef.current = null;
    if (sectionOf(sections, m.key) !== m.from && m.next) setFocusKey(m.next);
  }, [sections]);

  const showTab = (next: Tab) => {
    setTab(next);
    setPopKey(null);
    setMoreKey(null);
  };

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // The filter is a text field: its keys are its own, except that `↓` and
      // Enter hand the keyboard to the list, and Esc clears it and does too.
      if (e.target === filterRef.current) {
        if (e.key === "ArrowDown" || e.key === "Enter") {
          e.preventDefault();
          listRef.current?.focus({ preventScroll: true });
        } else if (e.key === "Escape") {
          e.preventDefault();
          setFilter("");
          setFilterShown(false);
          listRef.current?.focus({ preventScroll: true });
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
          // Rows mid-moment are passed over.
          const n = visible.length;
          const base = focusIdx >= 0 ? focusIdx : 0;
          for (let i = 1; i <= n; i++) {
            const next = visible[(((base + d * i) % n) + n) % n];
            if (next && !busyRef.current.has(actionKey(next))) {
              setFocusKey(actionKey(next));
              break;
            }
          }
        }
      } else if (e.key === " " && cur) {
        // ACT-02: Space toggles done; held down, it toggles once.
        e.preventDefault();
        if (!e.repeat) {
          setFocusKey(actionKey(cur));
          void toggle(cur, true);
        }
      } else if (e.key === "Enter" && cur) {
        // ACT-05: jump to the source note.
        e.preventDefault();
        onJumpToNote(cur.noteId, cur.lines ?? [cur.text]);
      } else if (e.key === "Delete" && plain && cur) {
        // Held down, it removes once.
        e.preventDefault();
        if (!e.repeat) void remove(cur);
      } else if ((e.key === "d" || e.key === "D") && plain && cur) {
        if (tab !== "open") return;
        e.preventDefault();
        setFocusKey(actionKey(cur));
        setMoreKey(null);
        setPopKey(actionKey(cur));
      } else if (e.key === "/" && plain) {
        e.preventDefault();
        e.stopPropagation();
        showFilter();
      }
    },
    [visible, focusIdx, tab, toggle, reorder, remove, onJumpToNote, showFilter],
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
  canFilterRef.current = !nothing;

  let flat = 0;
  return (
    <div className="pane-view pane-actions-view">
      {!nothing && (
        <div className="pane-view-top pane-actions-top">
          <div
            className="shell-segmented pane-tabs"
            role="tablist"
            aria-label="Actions"
            onKeyDown={onTabsKeyDown}
          >
            {(
              [
                ["open", "Open", openTabRef],
                ["done", "Completed", doneTabRef],
              ] as const
            ).map(([key, label, ref]) => (
              <button
                key={key}
                ref={ref}
                type="button"
                role="tab"
                id={`${ids}-${key}`}
                className="shell-segment pane-tab"
                aria-selected={tab === key}
                aria-controls={`${ids}-panel`}
                tabIndex={tab === key ? 0 : -1}
                onClick={() => {
                  showTab(key);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="pane-actions-tools">
            {(filterShown || filter !== "") && (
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
              </div>
            )}
            <ColorChips
              inUse={inUse}
              active={activeColor}
              names={colorNames}
              onPick={(color) => {
                setView({ ...current, color });
              }}
            />
            {tab === "open" && (
              <RadioGroup
                label="Group by"
                value={current.groupBy}
                options={[
                  { value: "due", label: "Due date", content: "Due date" },
                  { value: "color", label: "Color", content: "Color" },
                ]}
                onChange={(groupBy) => {
                  setView({ ...current, groupBy });
                }}
                className="shell-segmented"
                optionClassName="shell-segment"
              />
            )}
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

          {noMatch &&
            (filter.trim() !== "" ? (
              <p className="shell-nomatch" role="status">
                No actions match “{filter.trim()}”.{" "}
                <span>Esc clears the filter.</span>
              </p>
            ) : (
              activeColor && (
                <p className="shell-nomatch" role="status">
                  Nothing {tab === "open" ? "open" : "completed"} in{" "}
                  {colorName(activeColor, colorNames)}.
                </p>
              )
            ))}

          {visible.length > 0 && (
            <div
              ref={listRef}
              className="pane-actions-list"
              style={
                {
                  "--wave-vivid": SWEEP.mur[1],
                  "--wave-light": SWEEP.mur[2],
                  "--wave-pale": SWEEP.mur[3],
                } as CSSProperties
              }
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
                          (s.key === "focus" ? " is-overdue" : "")
                        }
                      >
                        <span>
                          {s.color && <Swatch color={s.color} />}
                          {s.label}
                        </span>
                      </h2>
                      <ul className="pane-action-rows">
                        {s.items.map((it) => {
                          const k = actionKey(it);
                          const here = flat++ === focusIdx;
                          const checked = it.done || ticked.has(k);
                          const tag = dueTag(it.due, today);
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
                                if (busyRef.current.has(k)) return;
                                setFocusKey(k);
                                listRef.current?.focus({ preventScroll: true });
                              }}
                              onDoubleClick={() => {
                                onJumpToNote(it.noteId, it.lines ?? [it.text]);
                              }}
                            >
                              <button
                                type="button"
                                role="checkbox"
                                className="pane-check"
                                aria-checked={checked}
                                aria-label={`Mark "${it.text}" ${it.done ? "not done" : "done"}`}
                                tabIndex={-1}
                                onPointerDown={() => {
                                  if (!it.done && !busyRef.current.has(k)) {
                                    soundsRef.current?.click();
                                  }
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (busyRef.current.has(k)) return;
                                  setFocusKey(k);
                                  listRef.current?.focus({
                                    preventScroll: true,
                                  });
                                  void toggle(it);
                                }}
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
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
                              {it.color && !s.color && (
                                <Swatch color={it.color} />
                              )}
                              <span
                                className="pane-action-text"
                                title={`From ${it.noteTitle || "Untitled"}`}
                              >
                                {it.text}
                              </span>
                              {tab === "open" && (
                                <button
                                  type="button"
                                  className="pane-snooze"
                                  tabIndex={-1}
                                  aria-haspopup="dialog"
                                  aria-expanded={popKey === k}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setFocusKey(k);
                                    setMoreKey(null);
                                    setPopKey(k);
                                  }}
                                  onDoubleClick={(e) => {
                                    e.stopPropagation();
                                  }}
                                >
                                  Snooze
                                </button>
                              )}
                              {tab === "open" && tag && (
                                <span className={`pane-due ${tag.tone}`}>
                                  {tag.label}
                                </span>
                              )}
                              <button
                                type="button"
                                className="pane-more"
                                tabIndex={-1}
                                aria-label="More"
                                aria-haspopup="menu"
                                aria-expanded={moreKey === k}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setFocusKey(k);
                                  setPopKey(null);
                                  setMoreKey(k);
                                }}
                                onDoubleClick={(e) => {
                                  e.stopPropagation();
                                }}
                              >
                                ⋯
                              </button>
                              {moreKey === k && (
                                <RowMenu
                                  onRemove={() => {
                                    void remove(it);
                                  }}
                                  onClose={closePop}
                                />
                              )}
                              {popKey === k && tab === "open" && (
                                <DuePopover
                                  label="Snooze until"
                                  due={it.due}
                                  today={today}
                                  onPick={(due) => {
                                    void setDue(it, due);
                                  }}
                                  onClose={closePop}
                                />
                              )}
                              {ticked.has(k) && (
                                <span
                                  className="pane-wave"
                                  aria-hidden="true"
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

/** The "⋯" menu: Remove, by click, Enter or Del. Esc closes, and focus leaving closes it too. */
function RowMenu({
  onRemove,
  onClose,
}: {
  onRemove: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, []);
  return (
    <div
      ref={ref}
      className="pane-due-pop pane-row-menu"
      role="menu"
      aria-label="More"
      onKeyDown={(e) => {
        // The menu's keys are its own: nothing behind it hears them.
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        } else if (e.key === "Delete") {
          e.preventDefault();
          if (!e.repeat) onRemove();
        }
      }}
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
      <button
        type="button"
        role="menuitem"
        className="shell-context-item pane-due-pop-item"
        onClick={onRemove}
      >
        Remove <span className="pane-due-pop-hint">Del</span>
      </button>
    </div>
  );
}
