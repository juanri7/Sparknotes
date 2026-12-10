/**
 * The small controls the settings panes and the rail views share (DESIGN.md
 * Components: toggles, fields, the key field, the inline confirm). Visual
 * rules live in `panes.css`; behaviour is here. Square corners, no colour,
 * and red only where the focus marker puts it.
 */
import { useEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import "./panes.css";

/**
 * A switch: a flat square track with a square thumb, and the state in words
 * beside it (On, Off), so it never rests on position or fill alone.
 */
export function Switch({
  label,
  checked,
  disabled,
  onChange,
}: {
  /** Accessible name; the row's visible label says the same. */
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="pane-switch"
      onClick={() => {
        onChange(!checked);
      }}
    >
      <span className="pane-switch-track" aria-hidden="true">
        <span className="pane-switch-thumb" />
      </span>
      <span className="shell-status-label pane-switch-state" aria-hidden="true">
        {checked ? "On" : "Off"}
      </span>
    </button>
  );
}

/**
 * The key field (FR-38): write-only. Paste, then Save: the value is sent and
 * the input clears at once, and nothing ever reads it back. A password input
 * with autocomplete and spellcheck off, so the browser keeps no copy either.
 */
export function KeyField({
  label,
  placeholder,
  value,
  onChange,
  onSave,
  onCancel,
  saveLabel = "Save",
  primary = false,
  busy = false,
  focus = false,
  inputRef,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel?: () => void;
  saveLabel?: string;
  /** The action of its region: an ink button instead of a link. */
  primary?: boolean;
  busy?: boolean;
  /** Focus the field when it appears (Replace puts the caret in it). */
  focus?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  const own = useRef<HTMLInputElement | null>(null);
  const ref = inputRef ?? own;
  useEffect(() => {
    if (focus) ref.current?.focus();
  }, [focus, ref]);
  return (
    <form
      className="pane-keyfield"
      onSubmit={(e) => {
        e.preventDefault();
        if (value && !busy) onSave();
      }}
      onKeyDown={(e) => {
        // Esc leaves the field first (the shell's Esc then leaves the page).
        if (e.key === "Escape" && onCancel) {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <span className="pane-field">
        <input
          ref={ref}
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={placeholder}
          aria-label={label}
          value={value}
          disabled={busy}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      </span>
      <button
        type="submit"
        className={primary ? "shell-button-primary" : "shell-link"}
        disabled={!value || busy}
      >
        {busy ? "Saving…" : saveLabel}
      </button>
      {onCancel && (
        <button
          type="button"
          className="shell-link"
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
      )}
    </form>
  );
}

/**
 * A destructive action asks inline, in the row it belongs to (never a dialog):
 * the question, the confirm and Cancel. Focus lands on Cancel, so a stray
 * Enter keeps things as they are; Esc cancels too.
 */
export function Confirm({
  question,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: {
  question: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  const cancel = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <span
      className="pane-confirm"
      role="group"
      aria-label={question}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <span>{question}</span>
      <button
        type="button"
        className="shell-link"
        disabled={busy}
        onClick={onConfirm}
      >
        {busy ? "Working…" : confirmLabel}
      </button>
      <button
        ref={cancel}
        type="button"
        className="shell-link"
        disabled={busy}
        onClick={onCancel}
      >
        Cancel
      </button>
    </span>
  );
}

/** A labelled field on the 2px underline (name, URL, path). */
export function TextField({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  disabled,
  describedBy,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: "text" | "url";
  disabled?: boolean;
  describedBy?: string;
}): React.JSX.Element {
  return (
    <label className="pane-labelled">
      <span className="pane-flabel">{label}</span>
      <span className="pane-field">
        <input
          type={type}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          aria-describedby={describedBy}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            onChange(e.target.value);
          }}
        />
      </span>
    </label>
  );
}

/** A titled block of a pane: the section title, one line of help, then the content. */
export function Section({
  title,
  help,
  children,
  id,
}: {
  title: string;
  help?: ReactNode;
  children: ReactNode;
  id?: string;
}): React.JSX.Element {
  const heading = id ? `${id}-title` : undefined;
  return (
    <section className="pane-section" aria-labelledby={heading}>
      <h2 id={heading} className="shell-section-title">
        {title}
      </h2>
      {help && <p className="shell-help">{help}</p>}
      {children}
    </section>
  );
}
