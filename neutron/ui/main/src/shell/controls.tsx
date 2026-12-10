/**
 * A radio group for the settings controls (EXPERIENCE.md: the text-size
 * control and the segmented controls). `←/→` move and select in one step,
 * one option is always selected, only the selected one is in the tab order,
 * and a change applies at once (there is no confirm).
 */
import { useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";

export interface RadioOption<T extends string | number> {
  value: T;
  /** Accessible name of the option. */
  label: string;
  /** What the option looks like. */
  content: ReactNode;
}

export function RadioGroup<T extends string | number>({
  label,
  value,
  options,
  onChange,
  className,
  optionClassName,
}: {
  label: string;
  value: T;
  options: readonly RadioOption<T>[];
  onChange: (value: T) => void;
  className: string;
  optionClassName: string;
}): React.JSX.Element {
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  const at = options.findIndex((o) => o.value === value);

  const move = (e: KeyboardEvent) => {
    const to =
      e.key === "ArrowRight"
        ? at + 1
        : e.key === "ArrowLeft"
          ? at - 1
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? options.length - 1
              : at;
    const target = Math.min(options.length - 1, Math.max(0, to));
    const next = options[target];
    // Already there (an arrow at either end): nothing to change or write.
    if (target === at || !next) return;
    e.preventDefault();
    buttons.current[options.indexOf(next)]?.focus();
    onChange(next.value);
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={className}
      onKeyDown={move}
    >
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            buttons.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          aria-label={o.label}
          tabIndex={o.value === value ? 0 : -1}
          className={optionClassName}
          onClick={() => {
            onChange(o.value);
          }}
        >
          {o.content}
        </button>
      ))}
    </div>
  );
}
