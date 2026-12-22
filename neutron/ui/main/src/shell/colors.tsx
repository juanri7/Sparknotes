/**
 * Note colors (Wave 2, F): one of eight fixed keys in a note's `meta.color`,
 * each with a name the user can change in Settings → Colors. The dot is the
 * app's only multicolor element; its paint is the `--note-{key}` token.
 *
 * Here: the filter chips over the list, the note header's color button and
 * its menu (keys 1–8, 0 for none), and the Settings → Colors pane.
 */
import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { ColorNames, Note, NoteColor } from "@neutron/contracts";
import type { SettingsPatch } from "./appearance.js";
import { Section } from "./pane.js";

/** The eight colors, in menu order (keys 1–8), with their own names. */
export const COLORS: readonly { key: NoteColor; name: string }[] = [
  { key: "orange", name: "Orange" },
  { key: "yellow", name: "Yellow" },
  { key: "green", name: "Green" },
  { key: "teal", name: "Teal" },
  { key: "blue", name: "Blue" },
  { key: "violet", name: "Violet" },
  { key: "pink", name: "Pink" },
  { key: "gray", name: "Gray" },
];

/** A note's color, when it holds one of the eight keys. */
export function noteColor(note: Note): NoteColor | undefined {
  const c = note.meta?.color;
  return COLORS.find((x) => x.key === c)?.key;
}

/** The user's name for a color; an empty one falls back to its own ("Orange"). */
export function colorName(key: NoteColor, names?: ColorNames): string {
  return (
    names?.[key]?.trim() || (COLORS.find((x) => x.key === key)?.name ?? key)
  );
}

/** A color's paint, the design token. */
export const colorVar = (key: NoteColor): string => `var(--note-${key})`;

/** A colour's round dot, or a hollow ring for none. */
export function Swatch({ color }: { color?: NoteColor | undefined }) {
  return (
    <span
      className={`shell-swatch${color ? "" : " shell-swatch-none"}`}
      style={color ? { background: colorVar(color) } : undefined}
      aria-hidden="true"
    />
  );
}

/** "All", then one chip for each color in use, by its name. */
export function ColorChips({
  inUse,
  active,
  names,
  onPick,
}: {
  inUse: readonly NoteColor[];
  active: NoteColor | null;
  names: ColorNames | undefined;
  onPick: (color: NoteColor | null) => void;
}): React.JSX.Element | null {
  if (inUse.length === 0) return null;
  return (
    <div className="shell-chips" role="group" aria-label="Filter by color">
      <button
        type="button"
        className="shell-filter-chip"
        aria-pressed={active === null}
        onClick={() => {
          onPick(null);
        }}
      >
        All
      </button>
      {inUse.map((key) => (
        <button
          key={key}
          type="button"
          className="shell-filter-chip"
          aria-pressed={active === key}
          onClick={() => {
            onPick(key);
          }}
        >
          <Swatch color={key} />
          {colorName(key, names)}
        </button>
      ))}
    </div>
  );
}

/** What the reader's color button needs from the shell. */
export interface ReaderColor {
  color: NoteColor | undefined;
  names: ColorNames | undefined;
  /** Bumped by `C`: opens the menu, and focus goes back where it was. */
  open: number;
  onSet: (color: NoteColor | null) => void;
  /** "Rename colors…": Settings → Colors. */
  onRename: () => void;
}

const ITEMS = '[role^="menuitem"]';

/** "● {name} ▾", or "○ Color ▾": the open note's color and its menu. */
export function ColorButton({ c }: { c: ReaderColor }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const menuId = useId();

  const seen = useRef(c.open);
  useEffect(() => {
    if (c.open === seen.current) return;
    seen.current = c.open;
    const from = document.activeElement;
    opener.current = from instanceof HTMLElement ? from : button.current;
    setOpen(true);
  }, [c.open]);

  // The note's own color has the focus when the menu opens.
  useEffect(() => {
    if (!open) return;
    const items = [
      ...(menu.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []),
    ];
    (
      items.find((i) => i.getAttribute("aria-checked") === "true") ?? items[0]
    )?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    opener.current?.focus();
  };
  const pick = (color: NoteColor | null) => {
    close();
    c.onSet(color);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(ITEMS)];
    const at = items.findIndex((i) => i === document.activeElement);
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const digit = plain && /^[0-8]$/.test(e.key) ? Number(e.key) : -1;
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
    else if (e.key === "ArrowUp")
      items[(at - 1 + items.length) % items.length]?.focus();
    else if (e.key === "Home") items[0]?.focus();
    else if (e.key === "End") items[items.length - 1]?.focus();
    else if (digit >= 0) pick(COLORS[digit - 1]?.key ?? null);
    else {
      if (e.key === "Tab") setOpen(false);
      return;
    }
    // The shell's keys (Esc, the digits) stay out of it.
    e.preventDefault();
    e.stopPropagation();
  };

  const name = c.color && colorName(c.color, c.names);
  return (
    <span className="shell-color">
      <button
        ref={button}
        type="button"
        className="shell-chip shell-color-button"
        aria-label={name ? `Color: ${name}` : "Color"}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-keyshortcuts="C"
        onClick={(e) => {
          if (open) {
            close();
            return;
          }
          opener.current = e.currentTarget;
          setOpen(true);
        }}
      >
        <Swatch color={c.color} />
        <span className="shell-color-name">{name ?? "Color"}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-label="Color"
          className="shell-picker shell-color-menu"
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            const to = e.relatedTarget as Node | null;
            // The button toggles it itself; anywhere else closes it.
            if (!e.currentTarget.contains(to) && to !== button.current) {
              setOpen(false);
            }
          }}
        >
          {COLORS.map(({ key }, i) => (
            <button
              key={key}
              type="button"
              role="menuitemradio"
              aria-checked={c.color === key}
              aria-keyshortcuts={String(i + 1)}
              tabIndex={-1}
              className="shell-color-item"
              onClick={() => {
                pick(key);
              }}
            >
              <Swatch color={key} />
              <span className="shell-color-name">
                {colorName(key, c.names)}
              </span>
              <span className="shell-color-key" aria-hidden="true">
                {c.color === key ? "✓" : i + 1}
              </span>
            </button>
          ))}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={c.color === undefined}
            aria-keyshortcuts="0"
            tabIndex={-1}
            className="shell-color-item"
            onClick={() => {
              pick(null);
            }}
          >
            <Swatch />
            <span className="shell-color-name">No color</span>
            <span className="shell-color-key" aria-hidden="true">
              {c.color === undefined ? "✓" : 0}
            </span>
          </button>
          <hr className="shell-context-rule" />
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="shell-color-item"
            onClick={() => {
              setOpen(false);
              c.onRename();
            }}
          >
            Rename colors…
          </button>
        </div>
      )}
    </span>
  );
}

/** Settings → Colors: a swatch and a name field per color, saved as typed. */
export function ColorsPane({
  names,
  update,
}: {
  names: ColorNames | undefined;
  update: (patch: SettingsPatch) => void;
}): React.JSX.Element {
  return (
    <div className="pane">
      <Section
        id="colors"
        title="Colors"
        help="A note can have one color. Name each color for what it means to you; an empty name uses the color's own."
      >
        <ul className="pane-rows">
          {COLORS.map(({ key, name }) => (
            <li key={key} className="pane-row">
              <span className="pane-field">
                <span
                  className="shell-swatch shell-colors-swatch"
                  style={{ background: colorVar(key) }}
                  aria-hidden="true"
                />
                <input
                  type="text"
                  aria-label={`${name} name`}
                  placeholder={name}
                  value={names?.[key] ?? ""}
                  maxLength={40}
                  spellCheck={false}
                  onChange={(e) => {
                    update({ colorNames: { [key]: e.target.value } });
                  }}
                />
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}
