/**
 * S5, the command palette (EXPERIENCE.md Command palette; DESIGN.md Components).
 *
 * `Mod+K` from any main-window surface. It is the only floating layer: 640 wide
 * over a flat 72% veil (no blur), anchored 92px from the top. Groups: Commands
 * (the registry, scoped to the open note), Notes (`note.search`), Settings and
 * Actions (the open action items from `actions.list`; "Action:" filters to
 * them). `↑/↓` move, `Tab` jumps between groups, `Enter` runs, `Esc` closes.
 * Every command row shows its keycap; the contiguous match is bold.
 *
 * Kept from the old palette: the combobox and listbox a11y (`role="combobox"`
 * with `aria-activedescendant`, a modal dialog that traps focus in its input).
 * The app owns what a row does: this component only finds and chooses.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { CommandValue } from "@neutron/contracts";
import { springCss, useReducedMotion } from "@neutron/ui-motion";
import { motionReducedMs, motionSprings } from "@neutron/ui-tokens";
import { bindingMatches } from "../keymap.js";
import type { MainHost } from "../host.js";
import { Icon, Keycap, type IconName } from "./chrome.js";
import type { CommandIcon } from "./commands.js";
import { dateSlot, rowText } from "./format.js";
import { matchLabel, parseQuery, rank, type Match } from "./paletteMatch.js";
import "./palette.css";

const travel = springCss(motionSprings.travel);

type ActionItem = CommandValue<"actions.list">["done"][number];
type NoteHit = CommandValue<"note.search">["results"][number];
const NO_ACTIONS: readonly ActionItem[] = [];

/** A row the app hands in: a command or a settings pane, already filtered for what applies now. */
export interface PaletteEntry {
  id: string;
  label: string;
  keys?: readonly string[];
  /** `aria-keyshortcuts` for the row. */
  aria?: string;
  icon: CommandIcon;
  run: () => void;
}

export interface PaletteProps {
  host: MainHost;
  commands: readonly PaletteEntry[];
  settings: readonly { id: string; label: string; run: () => void }[];
  /** Open a note (from the Notes group, or an action's source note). */
  openNote: (noteId: string) => void;
  /** What the box starts with: empty, or `Action: ` from `Mod+.`. */
  initialQuery?: string;
  /** Esc, a click on the veil, or `Mod+K` again. */
  onClose: () => void;
  /** Enter or a click on a row: the app closes the palette and runs it. */
  onRun: (run: () => void) => void;
  /** The footer's counter: `at` of `total` (0 of 0 when nothing matches). */
  onPosition: (position: { at: number; total: number }) => void;
}

interface Item {
  key: string;
  group: "commands" | "notes" | "settings" | "actions";
  label: string;
  match: Match | null;
  aside?: string;
  keys?: readonly string[];
  aria?: string;
  icon: CommandIcon;
  run: () => void;
}

const GROUPS = [
  { id: "commands", label: "Commands" },
  { id: "notes", label: "Notes" },
  { id: "settings", label: "Settings" },
  { id: "actions", label: "Actions" },
] as const;

/** The group sizes: a typed query keeps each short; "Action:" lists them all. */
const CAP = { notes: 6, actions: 4 } as const;
const ACTIONS_ONLY_CAP = 30;

/** The open items, in the order the Actions view lists them (done ones are apart). */
function flatten(groups: CommandValue<"actions.list">["groups"]): ActionItem[] {
  return [
    ...groups.overdue,
    ...groups.dueSoon,
    ...groups.later,
    ...groups.undated,
  ];
}

const EXTRA: Record<string, ReactNode> = {
  plus: <path d="M12 5v14M5 12h14" />,
  note: (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h6" />
    </>
  ),
  spark: (
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M18 6l-2.5 2.5M8.5 15.5 6 18" />
  ),
  trash: <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6" />,
  close: <path d="M18 6 6 18M6 6l12 12" />,
};

function RowIcon({ name }: { name: CommandIcon }): React.JSX.Element {
  const extra = EXTRA[name];
  if (!extra) return <Icon name={name as IconName} size={20} />;
  return (
    <svg
      width={20}
      height={20}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {extra}
    </svg>
  );
}

/** The label with its contiguous match in bold. */
function Label({
  text,
  match,
}: {
  text: string;
  match: Match | null;
}): React.JSX.Element {
  if (!match || match.to <= match.from) return <>{text}</>;
  return (
    <>
      {text.slice(0, match.from)}
      <b className="shell-palette-hit">{text.slice(match.from, match.to)}</b>
      {text.slice(match.to)}
    </>
  );
}

export function Palette({
  host,
  commands,
  settings,
  openNote,
  initialQuery = "",
  onClose,
  onRun,
  onPosition,
}: PaletteProps): React.JSX.Element {
  const [raw, setRaw] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const reduced = useReducedMotion();
  const { actionsOnly, query } = parseQuery(raw);
  const needle = query.trim();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Open action items: read once when the palette opens (null until they land).
  const [actionList, setActionList] = useState<ActionItem[] | null>(null);
  useEffect(() => {
    let live = true;
    host.invoke("actions.list", {}).then(
      (v) => {
        if (live) setActionList(flatten(v.groups));
      },
      () => {
        // The Actions group stays empty; the rest of the palette works.
        if (live) setActionList([]);
      },
    );
    return () => {
      live = false;
    };
  }, [host]);
  const actionItems = actionList ?? NO_ACTIONS;

  // Notes: `note.search` as the user types, briefly debounced. The last hits
  // stay up until the next ones land, so the list does not flash empty.
  const [found, setFound] = useState<{ query: string; hits: NoteHit[] }>({
    query: "",
    hits: [],
  });
  useEffect(() => {
    if (actionsOnly || needle === "") return;
    let live = true;
    const t = setTimeout(() => {
      host.invoke("note.search", { query: needle, limit: CAP.notes }).then(
        (r) => {
          if (live) setFound({ query: needle, hits: r.results });
        },
        () => {
          if (live) setFound({ query: needle, hits: [] });
        },
      );
    }, 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [host, needle, actionsOnly]);
  // Something is still on its way: do not say "nothing matches" yet.
  const searching = actionsOnly
    ? actionList === null
    : needle !== "" && found.query !== needle;

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (!actionsOnly) {
      for (const { item: c, match } of rank(commands, needle, (c) => c.label)) {
        out.push({
          key: `cmd-${c.id}`,
          group: "commands",
          label: c.label,
          match,
          ...(c.keys && { keys: c.keys }),
          ...(c.aria && { aria: c.aria }),
          icon: c.icon,
          run: c.run,
        });
      }
      if (needle !== "") {
        const now = Date.now();
        for (const hit of found.hits) {
          const label = rowText(hit.title, hit.snippet).title;
          out.push({
            key: `note-${hit.id}`,
            group: "notes",
            label,
            match: matchLabel(label, needle, { loose: false }),
            aside: dateSlot(hit.updatedAt, now),
            icon: "note",
            run: () => {
              openNote(hit.id);
            },
          });
        }
      }
      for (const { item: s, match } of rank(settings, needle, (s) => s.label)) {
        out.push({
          key: `set-${s.id}`,
          group: "settings",
          label: s.label,
          match,
          icon: "settings",
          run: s.run,
        });
      }
    }
    if (actionsOnly || needle !== "") {
      const cap = actionsOnly ? ACTIONS_ONLY_CAP : CAP.actions;
      for (const { item: a, match } of rank(
        actionItems,
        needle,
        (a) => a.text,
      ).slice(0, cap)) {
        out.push({
          key: `act-${a.noteId}-${a.id}`,
          group: "actions",
          label: a.text,
          match,
          aside: a.noteTitle,
          icon: "actions",
          run: () => {
            openNote(a.noteId);
          },
        });
      }
    }
    return out;
  }, [actionsOnly, needle, commands, settings, found, actionItems, openNote]);

  const at = items.length === 0 ? 0 : Math.min(active, items.length - 1);
  const activeItem = items[at];
  const total = items.length;
  useEffect(() => {
    onPosition({ at: total === 0 ? 0 : at + 1, total });
  }, [onPosition, at, total]);
  const activeKey = activeItem?.key;
  useEffect(() => {
    if (!activeKey) return;
    const row = document.getElementById(`shell-palette-${activeKey}`);
    // jsdom has no layout, and no scrollIntoView.
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [activeKey]);

  const groups = GROUPS.map((g) => ({
    ...g,
    items: items.filter((i) => i.group === g.id),
  })).filter((g) => g.items.length > 0);

  /** `Tab` and `Shift+Tab`: the first row of the next (or previous) group. */
  const jumpGroup = (dir: 1 | -1) => {
    const starts: number[] = [];
    let n = 0;
    for (const g of groups) {
      starts.push(n);
      n += g.items.length;
    }
    if (starts.length === 0) return;
    const here = starts.filter((s) => s <= at).length - 1;
    setActive(starts[(here + dir + starts.length) % starts.length] ?? 0);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (
      bindingMatches({ label: "Mod+K", key: "k", mod: true }, e.nativeEvent)
    ) {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (total === 0) return;
      setActive((at + (e.key === "ArrowDown" ? 1 : -1) + total) % total);
    } else if (e.key === "Tab") {
      // Focus stays in the box: Tab moves between groups instead.
      e.preventDefault();
      jumpGroup(e.shiftKey ? -1 : 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeItem) onRun(activeItem.run);
    }
  };

  const vars = {
    "--travel-ms": `${String(reduced ? motionReducedMs : travel.durationMs)}ms`,
    "--travel-ease": reduced ? "linear" : travel.easing,
  } as React.CSSProperties;
  const activeId = activeItem ? `shell-palette-${activeItem.key}` : undefined;

  return (
    <div
      className={`shell-palette-veil${reduced ? " is-reduced" : ""}`}
      style={vars}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="shell-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onMouseDown={(e) => {
          // Clicking non-input chrome or rows inside the dialog keeps focus in
          // the combobox so Esc / Mod+K / arrow keys never get stranded.
          if (e.target !== inputRef.current) {
            e.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        <div className="shell-palette-input">
          <Icon name="search" size={20} />
          <input
            ref={inputRef}
            value={raw}
            onChange={(e) => {
              setRaw(e.target.value);
              // Typing starts the list over at the top.
              setActive(0);
            }}
            role="combobox"
            aria-expanded="true"
            aria-controls="shell-palette-list"
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-label="Command palette"
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div
          id="shell-palette-list"
          ref={listRef}
          className="shell-palette-list"
          role="listbox"
          aria-label="Results"
        >
          {groups.map((g) => (
            <div
              key={g.id}
              role="group"
              aria-labelledby={`shell-palette-group-${g.id}`}
            >
              <div
                id={`shell-palette-group-${g.id}`}
                className="shell-palette-group"
              >
                {g.label}
              </div>
              {g.items.map((item) => {
                const selected = item === activeItem;
                return (
                  <div
                    key={item.key}
                    id={`shell-palette-${item.key}`}
                    role="option"
                    aria-selected={selected}
                    aria-keyshortcuts={item.aria}
                    className={`shell-palette-row${selected ? " is-active" : ""}`}
                    onMouseMove={() => {
                      const i = items.indexOf(item);
                      if (i !== at) setActive(i);
                    }}
                    onClick={() => {
                      onRun(item.run);
                    }}
                  >
                    <RowIcon name={item.icon} />
                    <span className="shell-palette-label">
                      <Label text={item.label} match={item.match} />
                    </span>
                    {item.aside && (
                      <span className="shell-palette-aside">{item.aside}</span>
                    )}
                    {item.keys && (
                      <span className="shell-palette-keys" aria-hidden="true">
                        <Keycap keys={item.keys} />
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <p
          role="status"
          className={
            total === 0 && !searching
              ? "shell-palette-empty"
              : "shell-palette-status"
          }
        >
          {total === 0
            ? searching
              ? ""
              : actionsOnly && needle === ""
                ? "No open Actions."
                : `Nothing matches '${needle}'.`
            : `${String(total)} ${total === 1 ? "result" : "results"}`}
        </p>
      </div>
    </div>
  );
}
