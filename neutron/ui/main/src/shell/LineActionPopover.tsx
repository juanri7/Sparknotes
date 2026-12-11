/**
 * Line to action's popover (wave 2 E): the action's text, prefilled with the
 * line and editable; when it is due (Today, Tomorrow, Next week, No date, or
 * a date); **Add to Actions** (Enter) and Cancel (Esc). It never edits the
 * note's body: the Reader sends `actions.create`.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { dueChips } from "./due.js";

interface Props {
  text: string;
  /** The "+ Action" button or the line it opened from. */
  anchor: DOMRect;
  onAdd: (text: string, due?: string) => void;
  /** `back`: Esc or Cancel, so the editor takes focus again. */
  onClose: (back: boolean) => void;
}

export function LineActionPopover({
  text: line,
  anchor,
  onAdd,
  onClose,
}: Props): React.JSX.Element {
  const [text, setText] = useState(line);
  // A chip's label, or "" for a typed date.
  const [when, setWhen] = useState<{ label: string; due?: string }>({
    label: "No date",
  });
  const chips = useMemo(() => [...dueChips(), { label: "No date" }], []);
  const id = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    field.current?.focus();
  }, []);
  // Below the anchor, or above it when the window ends first; right-aligned
  // to it. Always whole inside the window, 8px in.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const fit = (at: number, size: number, room: number) =>
      Math.max(8, Math.min(at, room - 8 - size));
    const below = anchor.bottom + 6;
    const top =
      below + height > window.innerHeight ? anchor.top - 6 - height : below;
    el.style.top = `${String(fit(top, height, window.innerHeight))}px`;
    el.style.left = `${String(fit(anchor.right - width, width, window.innerWidth))}px`;
  }, [anchor]);
  // A press anywhere else closes it, like the row menu.
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target)) {
        onClose(false);
      }
    };
    document.addEventListener("mousedown", away, true);
    return () => {
      document.removeEventListener("mousedown", away, true);
    };
  }, [onClose]);

  const add = () => {
    if (text.trim() !== "") onAdd(text.trim(), when.due);
  };
  return (
    <div
      ref={box}
      role="dialog"
      aria-labelledby={`${id}-t`}
      className="shell-line-pop"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
        } else if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          add();
        }
      }}
    >
      <span id={`${id}-t`} className="shell-status-label">
        Turn into action
      </span>
      <input
        ref={field}
        type="text"
        aria-label="Action"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
        autoComplete="off"
        spellCheck={false}
      />
      <span id={`${id}-d`} className="shell-status-label">
        Due
      </span>
      <div
        role="radiogroup"
        aria-labelledby={`${id}-d`}
        className="shell-line-pop-chips"
      >
        {chips.map((c) => (
          <button
            key={c.label}
            type="button"
            role="radio"
            aria-checked={when.label === c.label}
            className="shell-line-pop-chip"
            onClick={() => {
              setWhen(c);
            }}
          >
            {c.label}
          </button>
        ))}
      </div>
      <input
        type="date"
        aria-label="Due date"
        value={when.due ?? ""}
        onChange={(e) => {
          const due = e.target.value;
          setWhen(due === "" ? { label: "No date" } : { label: "", due });
        }}
      />
      <div className="shell-line-pop-row">
        <button
          type="button"
          className="shell-button-primary"
          disabled={text.trim() === ""}
          onClick={add}
        >
          Add to Actions
          <span className="shell-keycap" aria-hidden="true">
            ↵
          </span>
        </button>
        <button
          type="button"
          className="shell-link"
          onClick={() => {
            onClose(true);
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
