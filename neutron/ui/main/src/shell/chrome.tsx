/**
 * The shell's frame: icon rail, header pieces, key-hint footer, toast and
 * banner (DESIGN.md Components; EXPERIENCE.md Component Patterns). Visual
 * only: state lives in `MainRootV2`. Colour comes from tokens, and red is
 * never used here (Mur, the save period and the focus marker own it).
 */
import { memo, useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { PlatformInfo } from "@neutron/contracts";
import { Companion, type MurState } from "@neutron/ui-companion";

export type Dest = "inbox" | "actions" | "companion" | "settings";

/* ---- icons: 24px grid, 1.75 stroke, drawn at 22px on the rail ----------- */

const ICONS = {
  inbox: (
    <>
      <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
      <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
    </>
  ),
  actions: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  settings: (
    <path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4" />
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  share: <path d="M12 15V3M7 8l5-5 5 5M5 12v8h14v-8" />,
  copy: (
    <>
      <rect x="8" y="8" width="12" height="12" />
      <path d="M4 16V4h12" />
    </>
  ),
  trash: <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 10v6M14 10v6" />,
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size,
}: {
  name: IconName;
  size: number;
}): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}

/* ---- keycaps ---------------------------------------------------------- */

/**
 * `Mod+K` becomes `⌘K` on macOS and `Ctrl K` on Windows. The glyphs come from
 * the host's platform object (AD-13); the UI never sniffs the OS itself.
 */
export function keyLabel(spec: string, platform: PlatformInfo): string {
  const { mod, alt, shift } = platform.modGlyphs;
  const parts = spec.split("+");
  const key = parts.pop() ?? "";
  const glyphs = parts.map((p) =>
    p === "Mod" ? mod : p === "Alt" ? alt : p === "Shift" ? shift : p,
  );
  const sep = glyphs.some((g) => g.length > 1) ? " " : "";
  return [...glyphs, key].join(sep);
}

/** A keycap, or two for a chord (`G` `C`). Decorative: the control carries `aria-keyshortcuts`. */
export function Keycap({ keys }: { keys: readonly string[] }): ReactNode {
  return keys.map((k) => (
    <kbd key={k} className="shell-keycap">
      {k}
    </kbd>
  ));
}

/* ---- icon rail -------------------------------------------------------- */

const RAIL: readonly { id: Dest; label: string; icon: IconName }[] = [
  { id: "inbox", label: "Inbox", icon: "inbox" },
  { id: "actions", label: "Actions", icon: "actions" },
];

function RailItem({
  id,
  label,
  icon,
  active,
  dot,
  onGo,
}: {
  id: Dest;
  label: string;
  icon: IconName;
  active: boolean;
  /** Something is waiting here: a status dot, named for screen readers. */
  dot?: string | undefined;
  onGo: (d: Dest) => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="shell-rail-item"
      aria-current={active ? "page" : undefined}
      onClick={() => {
        onGo(id);
      }}
    >
      <Icon name={icon} size={22} />
      <span>{label}</span>
      {dot && <span className="shell-rail-dot" role="img" aria-label={dot} />}
    </button>
  );
}

const NO_DOTS: Partial<Record<Dest, string>> = {};

/**
 * Mur's slot (the Companion), Inbox and Actions, and Settings pinned to the
 * bottom. Mur's state is the caller's; `dots` names the destinations with
 * something waiting (an update, on Settings).
 */
export const Rail = memo(function Rail({
  active,
  onGo,
  mur = "idle",
  dots = NO_DOTS,
}: {
  active: Dest;
  onGo: (d: Dest) => void;
  mur?: MurState;
  dots?: Partial<Record<Dest, string>>;
}): React.JSX.Element {
  return (
    <nav className="shell-rail" aria-label="Main">
      <div className="shell-companion">
        <button
          type="button"
          className="shell-rail-mur"
          aria-label="Companion"
          aria-current={active === "companion" ? "page" : undefined}
          onClick={() => {
            onGo("companion");
          }}
        >
          <span aria-hidden="true">
            <Companion size={40} state={mur} />
          </span>
        </button>
      </div>
      {RAIL.map((r) => (
        <RailItem
          key={r.id}
          {...r}
          active={active === r.id}
          dot={dots[r.id]}
          onGo={onGo}
        />
      ))}
      <div className="shell-rail-end">
        <RailItem
          id="settings"
          label="Settings"
          icon="settings"
          active={active === "settings"}
          dot={dots.settings}
          onGo={onGo}
        />
      </div>
    </nav>
  );
});

/* ---- header ----------------------------------------------------------- */

export function Header({
  title,
  count,
  badges,
  search,
  right,
}: {
  title: string;
  /** A live number, never a control. Agrees with the footer counter. */
  count?: number;
  /** Static badges after the title (the Companion's level and Edition). */
  badges?: ReactNode;
  search?: ReactNode;
  right?: ReactNode;
}): React.JSX.Element {
  return (
    <header className="shell-header">
      <h1 className="shell-title">{title}</h1>
      {count !== undefined && (
        <span
          className="shell-count"
          role="status"
          aria-label={`${String(count)} ${count === 1 ? "note" : "notes"}`}
        >
          {count}
        </span>
      )}
      {badges}
      {search}
      <div className="shell-header-gap" />
      {right}
    </header>
  );
}

export function SearchField({
  value,
  onChange,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
}): React.JSX.Element {
  return (
    <div className="shell-search">
      <Icon name="search" size={16} />
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
        }}
        placeholder="Search notes"
        aria-label="Search notes"
        aria-keyshortcuts="/"
        autoComplete="off"
        spellCheck={false}
      />
      <span className="shell-search-hint" aria-hidden="true">
        /
      </span>
    </div>
  );
}

/** Button primary: ink fill, the shortcut as a trailing keycap. */
export function NewCaptureButton({
  hotkey,
  onClick,
}: {
  /** The bound capture hotkey, as saved (`F2`). */
  hotkey: string;
  onClick: () => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="shell-button-primary"
      aria-keyshortcuts={hotkey}
      onClick={onClick}
    >
      New capture
      <kbd className="shell-keycap">{hotkey}</kbd>
    </button>
  );
}

/* ---- key-hint footer -------------------------------------------------- */

export interface Hint {
  /** One keycap per entry: ["↑↓"], or ["G", "A"] for a chord. */
  keys: readonly string[];
  label: string;
}

/** Counter at the left, the hints that work on this surface, the storage line at the right. */
export const Footer = memo(function Footer({
  counter,
  hints,
  status = "Stored on this computer",
}: {
  counter: string;
  hints: readonly Hint[];
  /** The line at the right: the storage line, or the review promise. */
  status?: string;
}): React.JSX.Element {
  return (
    <footer className="shell-footer">
      {counter && <span className="shell-footer-counter">{counter}</span>}
      {hints.map((h) => (
        <span key={h.label} className="shell-hint">
          <Keycap keys={h.keys} />
          {h.label}
        </span>
      ))}
      <span className="shell-footer-gap" />
      <span className="shell-footer-status">
        <span className="shell-dot" aria-hidden="true" />
        {status}
      </span>
    </footer>
  );
});

/** A saved accelerator (`Ctrl+Shift+K`, `Cmd+F2`) as keycap text, with the platform's own modifier glyph. */
export function hotkeyLabel(keys: string, platform: PlatformInfo): string {
  return keys
    .split("+")
    .map((k) => (k === "Cmd" ? platform.modGlyphs.mod : k))
    .join(" ");
}

/* ---- toast and banner ---------------------------------------------------- */

export interface ToastState {
  /** A new id is a new toast: it replaces the old one and restarts the timer. */
  id: number;
  text: string;
  action?: { label: string; run: () => void };
  /**
   * Stays until dismissed (an Undo). Defaults to true when there is an
   * action; a toast whose action is only a shortcut (Review) can leave on
   * the 6 s timer.
   */
  sticky?: boolean;
}

/** Does this toast wait to be dismissed? */
export const isSticky = (t: ToastState | null): boolean =>
  t !== null && (t.sticky ?? t.action !== undefined);

export const TOAST_MS = 6000;

/**
 * One at a time, bottom centre. It leaves after 6 s unless it carries an
 * action (then it stays until dismissed), and hovering or focusing it pauses
 * the timer. Announced politely; it never takes focus.
 */
export function Toast({
  toast,
  onDismiss,
}: {
  toast: ToastState | null;
  onDismiss: () => void;
}): React.JSX.Element | null {
  const [paused, setPaused] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const sticky = isSticky(toast);
  useEffect(() => {
    if (!toast || sticky || paused) return;
    const t = setTimeout(() => {
      onDismissRef.current();
    }, TOAST_MS);
    return () => {
      clearTimeout(t);
    };
  }, [toast, sticky, paused]);

  if (!toast) return null;
  const pause = () => {
    setPaused(true);
  };
  const resume = () => {
    setPaused(false);
  };
  return (
    <div
      className="shell-toast"
      role="status"
      aria-live="polite"
      onMouseEnter={pause}
      onMouseLeave={resume}
      onFocus={pause}
      onBlur={resume}
    >
      <span>{toast.text}</span>
      {toast.action && (
        <button
          type="button"
          className="shell-toast-action"
          onClick={() => {
            toast.action?.run();
            onDismissRef.current();
          }}
        >
          {toast.action.label}
        </button>
      )}
    </div>
  );
}

/**
 * Inline and persistent until resolved: what happened, one next step, and the
 * raw error behind a "Details" disclosure. Type-led, no colour.
 */
export function Banner({
  label,
  cause,
  action,
  alt,
  detail,
  alert,
}: {
  label: string;
  cause: string;
  action: { label: string; run: () => void; disabled?: boolean };
  /** A second choice, only where the spec names two (the stale proposal). */
  alt?: { label: string; run: () => void };
  detail?: string | null;
  /** Announce at once (a failed write) instead of politely. */
  alert?: boolean;
}): React.JSX.Element {
  return (
    <div className="shell-banner" role={alert ? "alert" : "status"}>
      <div className="shell-banner-text">
        <strong>{label}</strong> {cause}
        {detail ? (
          <details>
            <summary>Details</summary>
            <code>{detail}</code>
          </details>
        ) : null}
      </div>
      <button
        type="button"
        className="shell-link"
        disabled={action.disabled}
        onClick={action.run}
      >
        {action.label}
      </button>
      {alt && (
        <button type="button" className="shell-link" onClick={alt.run}>
          {alt.label}
        </button>
      )}
    </div>
  );
}
