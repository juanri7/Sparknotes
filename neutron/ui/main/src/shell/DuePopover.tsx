import { useEffect, useRef, useState } from "react";
import { snoozeChips } from "./due.js";
import "./panes.css";

/**
 * A due date: Today (unless it is due today), Tomorrow, In 3 days, Next week
 * (Friday of next week), a date, and Remove date when one is set. ↑/↓ walk the choices, Esc
 * closes, and focus leaving closes it too. A date picked from the calendar
 * lands at once; a typed one lands on Enter, so a half-typed year never does.
 */
export function DuePopover({
  label,
  due,
  today,
  onPick,
  onClose,
}: {
  /** The heading: "Snooze until" in Actions, "Due" on a note's line. */
  label: string;
  due: string | undefined;
  today: Date;
  onPick: (due: string | null) => void;
  /** `back`: closed from the keyboard (Esc), not by focus moving away. */
  onClose: (back: boolean) => void;
}): React.JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null);
  const typed = useRef(false);
  const [picked, setPicked] = useState(due ?? "");
  useEffect(() => {
    ref.current?.querySelector("button")?.focus();
  }, []);

  const choices = snoozeChips(due, today);

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The popover's keys are its own: nothing behind it hears them.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose(true);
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
      aria-label={label}
      onKeyDown={onKeyDown}
      onClick={(e) => {
        e.stopPropagation();
      }}
      onDoubleClick={(e) => {
        e.stopPropagation();
      }}
      onBlur={(e) => {
        if (!ref.current?.contains(e.relatedTarget)) onClose(false);
      }}
    >
      <p className="pane-due-pop-label">{label}</p>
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
