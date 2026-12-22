/**
 * S2, the notes list of the rebuilt shell (EXPERIENCE.md Note row).
 *
 * Kept from the old list: the `@tanstack/react-virtual` window (10,000+ rows
 * at NFR-7), dynamic row measurement, keyset paging when the last row renders,
 * and the listbox a11y (`role="listbox"`, `aria-activedescendant`).
 *
 * New: rows hug their content, so density (comfortable two-line, compact
 * 36px one-line) and the text step change the real height through CSS and the
 * virtualizer re-measures; `rowHeight` is only the estimate it starts from. The
 * selected row is inverted and a single cadmium marker slides to it on the snap
 * spring (transform only, jumps under reduced motion). Tags show on the
 * selected row only; a just-captured note says `now`. Selection follows the
 * keyboard at once: `scrollToIndex` is instant, never animated.
 *
 * Wave 2: rows sit under a header for the local day each note was created
 * (Today, Yesterday, Sat, Dec 5), with a count; the row's date is that
 * created time too, so an edit never moves a row or a header. The list is in
 * creation order, so each day is one run. Search results keep their
 * relevance order and have no headers. Headers are items of the same
 * window; the one over the top row stays rendered and sticks. They are
 * `aria-hidden` (the listbox owns options only; each row already says its
 * date), and ↑/↓ move over notes, never headers.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, RefObject } from "react";
import {
  defaultRangeExtractor,
  useVirtualizer,
  type Range,
} from "@tanstack/react-virtual";
import type { ColorNames, Note, NoteColor } from "@neutron/contracts";
import { springCss, useReducedMotion } from "@neutron/ui-motion";
import { motionSprings } from "@neutron/ui-tokens";
import { Icon } from "./chrome.js";
import { COLORS, colorName, colorVar, noteColor } from "./colors.js";
import { dateSlot, dayHeader, dayOf, rowText, tagLabel } from "./format.js";
import { dayHeight, rowHeight, type Density } from "./rows.js";

const snap = springCss(motionSprings.snap);

/** One row's content. The preview list in Settings → Appearance reuses it. */
export const RowContent = memo(function RowContent({
  title,
  body,
  date,
  tags,
  selected,
  color,
  onDelete,
}: {
  title: string;
  body: string;
  date: string;
  tags: readonly string[];
  selected: boolean;
  /** Wave 2: the note's color, with the name the row says it by. */
  color?: { key: NoteColor; name: string } | undefined;
  /** Subtle hover/selected delete affordance (omitted in Appearance preview). */
  onDelete?: () => void;
}): React.JSX.Element {
  const displayTitle = title || "Untitled";
  return (
    <>
      <span className="shell-row-top">
        <span className="shell-row-title">
          {color && (
            <span
              className="shell-row-dot"
              aria-hidden="true"
              style={{ background: colorVar(color.key) }}
            />
          )}
          {displayTitle}
          {color && <span className="shell-sr">, {color.name}</span>}
        </span>
        <span className="shell-row-meta">
          <span className="shell-row-date">{date}</span>
          {onDelete && (
            <button
              type="button"
              className="shell-row-delete"
              tabIndex={-1}
              aria-label={`Delete ${displayTitle}`}
              title="Delete note"
              onMouseDown={(e) => {
                e.stopPropagation();
              }}
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
            >
              <Icon name="trash" size={14} />
            </button>
          )}
        </span>
      </span>
      <span className="shell-row-preview">{body}</span>
      {selected && tags.length > 0 && (
        <span className="shell-row-tags">
          {tags.slice(0, 5).map((t) => (
            <span key={t}>{tagLabel(t)}</span>
          ))}
        </span>
      )}
    </>
  );
});

const InboxRow = memo(function InboxRow({
  note,
  index,
  start,
  date,
  selected,
  colorLabel,
  measure,
  onSelect,
  onOpen,
  onDelete,
  onContextMenu,
}: {
  note: Note;
  index: number;
  start: number;
  date: string;
  selected: boolean;
  /** The color's name, when the note has one. */
  colorLabel: string | undefined;
  measure: (el: HTMLDivElement | null) => void;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onDelete?: (id: string) => void;
  onContextMenu: (
    e: MouseEvent<HTMLDivElement>,
    id: string,
    title: string,
  ) => void;
}): React.JSX.Element {
  const { title, body } = rowText(note.title, note.body);
  const key = noteColor(note);
  const handleDelete = useCallback(() => {
    onDelete?.(note.id);
  }, [onDelete, note.id]);
  return (
    <div
      ref={measure}
      id={`shell-note-${note.id}`}
      role="option"
      aria-selected={selected}
      data-index={index}
      className={`shell-row${selected ? " shell-row-selected" : ""}`}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        transform: `translateY(${String(start)}px)`,
      }}
      onClick={() => {
        onSelect(note.id);
      }}
      onDoubleClick={() => {
        onOpen(note.id);
      }}
      onContextMenu={(e) => {
        onContextMenu(e, note.id, title || "Untitled");
      }}
    >
      <RowContent
        title={title}
        body={body}
        date={date}
        tags={note.tags}
        selected={selected}
        color={key && colorLabel ? { key, name: colorLabel } : undefined}
        {...(onDelete && { onDelete: handleDelete })}
      />
    </div>
  );
});

/** What the window holds: a day's header, or a note's row. */
type Item =
  | {
      kind: "day";
      /** The first note's id: keys the header (a day can start two runs). */
      id: string;
      day: number;
      label: string;
      count: number;
    }
  | { kind: "note"; note: Note };

/**
 * A header before each run of notes created on one local day, counting the run.
 * A folded day keeps its header and its count but drops its rows.
 */
function withDays(
  notes: readonly Note[],
  now: number,
  folded: ReadonlySet<number>,
): Item[] {
  const items: Item[] = [];
  let head: (Item & { kind: "day" }) | undefined;
  for (const note of notes) {
    const day = dayOf(note.createdAt);
    if (head?.day !== day) {
      head = {
        kind: "day",
        id: note.id,
        day,
        label: dayHeader(note.createdAt, now),
        count: 0,
      };
      items.push(head);
    }
    head.count += 1;
    if (!folded.has(day)) items.push({ kind: "note", note });
  }
  return items;
}

/** The cold-launch list: row placeholders on the plinth, in the frame's first paint. */
export function ListSkeleton(): React.JSX.Element {
  return (
    <div className="shell-skeleton" role="status" aria-label="Loading notes">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="shell-row" aria-hidden="true">
          <span className="shell-skeleton-bar" />
          <span className="shell-skeleton-bar shell-skeleton-short" />
        </div>
      ))}
    </div>
  );
}

interface Props {
  notes: Note[];
  selectedId: string | null;
  density: Density;
  /** 1..5, the text step. */
  step: number;
  hasMore: boolean;
  loadingMore: boolean;
  /** Search results, in relevance order: no day headers. */
  ranked?: boolean;
  /** Whether the inbox list is currently visible (not hidden behind another destination). */
  visible?: boolean;
  /** Days (`dayOf` keys) whose rows are hidden under their header; search results ignore them. */
  folded: ReadonlySet<number>;
  /** A header was clicked: fold or unfold its day. */
  onFold: (day: number) => void;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onDelete?: (id: string) => void;
  /** Wave 2: set (a key) or clear (null) a note's color from the row menu. */
  onColor?: (id: string, color: NoteColor | null) => void;
  /** The user's names for the colors (Settings → Colors). */
  colorNames?: ColorNames | undefined;
  loadMore: () => void;
  listRef: RefObject<HTMLDivElement | null>;
}

const MENU_EST_W = 272;
const MENU_EST_H = 236;

export const InboxList = memo(function InboxList({
  notes,
  selectedId,
  density,
  step,
  hasMore,
  loadingMore,
  ranked = false,
  visible = true,
  folded,
  onFold,
  onSelect,
  onOpen,
  onDelete,
  onColor,
  colorNames,
  loadMore,
  listRef,
}: Props): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{
    noteId: string;
    title: string;
    color: NoteColor | undefined;
    x: number;
    y: number;
  } | null>(null);
  const reduced = useReducedMotion();
  // Re-grouped when the notes change or the day turns over.
  const today = new Date().setHours(0, 0, 0, 0);
  const items = useMemo(
    () =>
      ranked
        ? notes.map((note): Item => ({ kind: "note", note }))
        : withDays(notes, today, folded),
    [notes, today, ranked, folded],
  );
  const selectedIndex = useMemo(
    () =>
      selectedId
        ? items.findIndex(
            (it) => it.kind === "note" && it.note.id === selectedId,
          )
        : -1,
    [items, selectedId],
  );
  const prevLayout = useRef({ density, step });
  const needsMeasure = useRef(!visible);
  const prevSelection = useRef<{ id: string | null; index: number }>({
    id: null,
    index: -1,
  });
  const pendingScroll = useRef(false);

  const estimate = (i: number): number => {
    const it = items[i];
    if (it?.kind === "day") return dayHeight(step);
    const withTags = it?.note.id === selectedId && it.note.tags.length > 0;
    return rowHeight(density, step, withTags);
  };

  // The header over the top row stays in the window, so it can stick.
  const dayIndexes = useMemo(
    () => items.flatMap((it, i) => (it.kind === "day" ? [i] : [])),
    [items],
  );
  const stuck = useRef(-1);
  const rangeExtractor = useCallback(
    (range: Range) => {
      stuck.current = -1;
      for (const i of dayIndexes) {
        if (i > range.startIndex) break;
        stuck.current = i;
      }
      const window = defaultRangeExtractor(range);
      return stuck.current < 0 || window.includes(stuck.current)
        ? window
        : [stuck.current, ...window];
    },
    [dayIndexes],
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: estimate,
    // jsdom reports offsetHeight 0 (no layout engine): fall back to the
    // estimate there so tests keep realistic row heights.
    measureElement: (el) =>
      (el as HTMLElement).offsetHeight ||
      estimate(Number((el as HTMLElement).dataset.index)),
    getItemKey: (index) => {
      const it = items[index];
      return it ? (it.kind === "day" ? `day-${it.id}` : it.note.id) : index;
    },
    rangeExtractor,
    // Scrolling up to a row keeps it clear of the stuck header.
    scrollPaddingStart: ranked ? 0 : dayHeight(step),
    overscan: 8,
  });
  const windowed = virtualizer.getVirtualItems();
  const measureRef = useRef(virtualizer.measureElement);
  measureRef.current = virtualizer.measureElement;
  const measureRow = useCallback((el: HTMLDivElement | null) => {
    measureRef.current(el);
  }, []);
  const setScrollEl = useCallback(
    (el: HTMLDivElement | null) => {
      scrollRef.current = el;
      listRef.current = el;
    },
    [listRef],
  );

  // A density or text step change resizes every row: forget measured sizes
  // and keep the selected row in view, so the scroll anchor stays on it.
  // While hidden (`display: none`), defer re-measurement until visible again
  // so measurements run against live layout instead of 0px boxes.
  useEffect(() => {
    const layoutChanged =
      prevLayout.current.density !== density ||
      prevLayout.current.step !== step;
    prevLayout.current = { density, step };

    if (!visible) {
      if (layoutChanged) needsMeasure.current = true;
      return;
    }

    if (layoutChanged || needsMeasure.current) {
      needsMeasure.current = false;
      virtualizer.measure();
      scrollRef.current
        ?.querySelectorAll<HTMLElement>("[data-index]")
        .forEach((el) => {
          virtualizer.measureElement(el);
        });
      if (selectedIndex >= 0) virtualizer.scrollToIndex(selectedIndex);
    }
  }, [density, step, visible]);

  // Infinite scroll: when the last row is rendered and more pages exist,
  // fetch the next keyset page.
  useEffect(() => {
    if (
      visible &&
      hasMore &&
      !loadingMore &&
      windowed.length > 0 &&
      (windowed[windowed.length - 1]?.index ?? -1) >= items.length - 1
    ) {
      loadMore();
    }
  }, [visible, hasMore, loadingMore, windowed, items.length, loadMore]);

  // Keep the selected row visible when selection moves by keyboard or when
  // an arriving note lands in `notes` (`selectedIndex` transitions -1 → >=0).
  useEffect(() => {
    const prev = prevSelection.current;
    const changed = prev.id !== selectedId;
    const arrived = prev.index < 0 && selectedIndex >= 0;
    prevSelection.current = { id: selectedId, index: selectedIndex };

    if (!visible) {
      if ((changed || arrived) && selectedIndex >= 0) {
        pendingScroll.current = true;
      }
      return;
    }

    if ((changed || arrived || pendingScroll.current) && selectedIndex >= 0) {
      pendingScroll.current = false;
      virtualizer.scrollToIndex(selectedIndex);
    }
  }, [selectedId, selectedIndex, visible]);

  const closeMenu = useCallback((refocusList = false) => {
    setMenu(null);
    if (refocusList) scrollRef.current?.focus();
  }, []);

  const openContextMenu = useCallback(
    (e: MouseEvent<HTMLDivElement>, noteId: string, title: string) => {
      e.preventDefault();
      const maxX = Math.max(8, window.innerWidth - MENU_EST_W - 8);
      const maxY = Math.max(8, window.innerHeight - MENU_EST_H - 8);
      const note = notes.find((n) => n.id === noteId);
      setMenu({
        noteId,
        title,
        color: note && noteColor(note),
        x: Math.min(Math.max(8, e.clientX), maxX),
        y: Math.min(Math.max(8, e.clientY), maxY),
      });
    },
    [notes],
  );

  // Close the context menu if the list hides or the target note disappears.
  useEffect(() => {
    if (!menu) return;
    if (!visible || !notes.some((n) => n.id === menu.noteId)) {
      setMenu(null);
    }
  }, [menu, visible, notes]);

  // Focus first item on open; close on outside click, Escape, blur, or resize.
  useEffect(() => {
    if (!menu) return;
    menuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]')
      ?.focus();
    const onPointerDown = (e: globalThis.MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };
    const onDismiss = () => {
      setMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
    };
  }, [menu, closeMenu]);

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [
      ...(menuRef.current?.querySelectorAll<HTMLButtonElement>(
        '[role^="menuitem"]',
      ) ?? []),
    ];
    if (buttons.length === 0) return;
    const cur = buttons.findIndex((b) => b === document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      buttons[(cur + 1) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      buttons[(cur - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  };

  const sel = windowed.find((v) => v.index === selectedIndex);
  const colorOf = (note: Note): string | undefined => {
    const key = noteColor(note);
    return key && colorName(key, colorNames);
  };
  const now = Date.now();

  return (
    <div
      ref={setScrollEl}
      className="shell-list-scroll"
      role="listbox"
      aria-label="Notes"
      aria-activedescendant={
        selectedId ? `shell-note-${selectedId}` : undefined
      }
      tabIndex={0}
      onScroll={() => {
        if (menu) setMenu(null);
      }}
      style={
        {
          "--snap-ms": reduced ? "0ms" : `${String(snap.durationMs)}ms`,
          "--snap-ease": snap.easing,
        } as React.CSSProperties
      }
    >
      <div
        style={{
          height: virtualizer.getTotalSize(),
          position: "relative",
          width: "100%",
        }}
      >
        {sel && (
          <span
            className="shell-marker"
            aria-hidden="true"
            data-testid="row-marker"
            style={{
              transform: `translateY(${String(sel.start)}px)`,
              height: sel.size,
            }}
          />
        )}
        {windowed.map((v) => {
          const it = items[v.index];
          if (!it) return null;
          if (it.kind === "day") {
            const sticks = v.index === stuck.current;
            return (
              <div
                key={v.key}
                ref={measureRow}
                data-index={v.index}
                className={`shell-day${folded.has(it.day) ? " shell-day-folded" : ""}`}
                aria-hidden="true"
                // The arrows fold from the keyboard; a click must not pull focus off the list.
                onMouseDown={(e) => {
                  e.preventDefault();
                }}
                onClick={() => {
                  onFold(it.day);
                }}
                style={
                  sticks
                    ? { position: "sticky", top: 0 }
                    : {
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${String(v.start)}px)`,
                      }
                }
              >
                <span className="shell-day-label">
                  <span className="shell-day-chevron" />
                  {it.label}
                </span>
                <span className="shell-day-count">{it.count}</span>
              </div>
            );
          }
          const { note } = it;
          const selected = note.id === selectedId;
          return (
            <InboxRow
              key={note.id}
              note={note}
              index={v.index}
              start={v.start}
              date={dateSlot(note.createdAt, now)}
              selected={selected}
              colorLabel={colorOf(note)}
              measure={measureRow}
              onSelect={onSelect}
              onOpen={onOpen}
              {...(onDelete && { onDelete })}
              onContextMenu={openContextMenu}
            />
          );
        })}
      </div>
      {loadingMore && (
        <div className="shell-list-loading" role="status">
          Loading more…
        </div>
      )}
      {menu && (
        <div
          ref={menuRef}
          className="shell-context-menu"
          role="menu"
          aria-label={`Actions for ${menu.title}`}
          style={{ left: menu.x, top: menu.y }}
          onKeyDown={onMenuKeyDown}
        >
          {onColor && (
            <>
              <div
                className="shell-context-colors"
                role="group"
                aria-label="Color"
              >
                <span className="shell-context-head" aria-hidden="true">
                  Color
                </span>
                <span className="shell-context-swatches">
                  {COLORS.map(({ key }) => {
                    const name = colorName(key, colorNames);
                    return (
                      <button
                        key={key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={menu.color === key}
                        aria-label={name}
                        title={name}
                        tabIndex={-1}
                        className="shell-context-swatch"
                        style={{ background: colorVar(key) }}
                        onClick={() => {
                          const id = menu.noteId;
                          closeMenu(true);
                          onColor(id, key);
                        }}
                      />
                    );
                  })}
                </span>
              </div>
              {menu.color && (
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className="shell-context-item"
                  onClick={() => {
                    const id = menu.noteId;
                    closeMenu(true);
                    onColor(id, null);
                  }}
                >
                  Remove color
                </button>
              )}
              <hr className="shell-context-rule" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="shell-context-item"
            onClick={() => {
              const id = menu.noteId;
              closeMenu(false);
              onOpen(id);
            }}
          >
            Open
          </button>
          {onDelete && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="shell-context-item"
              onClick={() => {
                const id = menu.noteId;
                closeMenu(true);
                onDelete(id);
              }}
            >
              Delete
            </button>
          )}
        </div>
      )}
    </div>
  );
});
