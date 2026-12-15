/**
 * The next-Edition dialog: what starting it brings, and the one button that
 * does it. Focus opens on Start; `Esc`, `Not yet` or a click on the veil
 * closes it, and focus goes back to where it came from (or, when that is
 * gone, to `fallbackFocus`). A refused Start (an older build is ahead, the
 * write failed) says so here, with the host's reason under Details, and
 * leaves the dialog open.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  COLLECTIONS,
  MedalIcon,
  Mur,
  EDITIONS,
  metal,
  need,
  roman,
  type Look,
} from "@neutron/ui-companion";
import { CommandError } from "@neutron/contracts/lite";
import { Banner } from "../shell/chrome.js";

const POINTS_A_LEVEL = 20;

const points = (n: number) => `${String(n)} ${n === 1 ? "point" : "points"}`;

export function EditionDialog({
  prestige,
  pts,
  look,
  onStart,
  onClose,
  fallbackFocus,
}: {
  /** Editions finished; the one starting is `prestige + 2`. */
  prestige: number;
  pts: number;
  /** What Mur wears. */
  look: Look;
  /** Saves `prestige + 1`; rejects with the host's message when refused. */
  onStart: () => Promise<void>;
  onClose: () => void;
  /** Where focus goes on close when the opener is gone (a card or button that left). */
  fallbackFocus?: () => HTMLElement | null;
}): React.JSX.Element {
  const current = prestige + 1;
  const next = current + 1;
  const extra = pts - need(current, 10);
  const name = (edition: number) => COLLECTIONS[edition] ?? "";
  const startRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  /** The host's reason, shown under Details. */
  const [error, setError] = useState<string | null>(null);
  const fallback = useRef(fallbackFocus);
  fallback.current = fallbackFocus;

  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    opener.current = document.activeElement;
    startRef.current?.focus();
  }, []);
  // A passive cleanup runs once the commit is done, so an opener that left in
  // the same commit (the Start button, once the Edition moved) is seen as gone.
  useEffect(
    () => () => {
      const o = opener.current;
      // `<body>` means the opener left in the commit that opened this.
      const back =
        o instanceof HTMLElement && o !== document.body && o.isConnected
          ? o
          : fallback.current?.();
      back?.focus();
    },
    [],
  );

  const start = async () => {
    // Not `disabled`: focus stays on Start, and Esc still closes.
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onStart();
    } catch (e) {
      setBusy(false);
      // The word the host uses is not the word the app uses.
      const why =
        e instanceof CommandError
          ? e.error.message
          : e instanceof Error
            ? e.message
            : String(e);
      setError((why ?? "").replace(/prestige/gi, "Edition"));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    // The dialog owns the keyboard: nothing behind it hears a key.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      // Focus stays inside: Tab wraps from the last button to the first.
      const buttons = [
        ...e.currentTarget.querySelectorAll<HTMLElement>(
          "button:not(:disabled)",
        ),
      ];
      const at = buttons.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      buttons[
        (at + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length
      ]?.focus();
    }
  };

  return (
    <div
      className="cp-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="cp-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cp-dialog-title"
        onKeyDown={onKeyDown}
      >
        <div className="cp-dialog-row">
          <span className="cp-dialog-art" aria-hidden="true">
            <Mur
              size={132}
              look={{ ...look, mood: "proud" }}
              prestige={current}
            />
          </span>
          <div>
            <div className="cp-dialog-kick">
              {`Edition ${roman(current)} · ${name(current)} complete`}
            </div>
            <h2 id="cp-dialog-title">{`Edition ${roman(next)}`}</h2>
          </div>
        </div>
        <p>
          {`Your level starts over with a new collection, ${name(next)}, and everything you've collected stays yours.`}
        </p>
        <ul>
          <li>
            {`A ${metal(current).name.toLowerCase()} medal stamped ${roman(current)}, pinned to Mur`}
          </li>
          <li>
            {extra > 0
              ? `${points(extra)} you earned past level 10 carry over`
              : `${points(POINTS_A_LEVEL)} a level from here`}
          </li>
        </ul>
        <div
          className="cp-medals"
          role="img"
          aria-label="Your medal upgrades as you go"
        >
          {Array.from({ length: EDITIONS }, (_, i) => (
            <MedalIcon
              key={i}
              n={i + 1}
              roomy
              className={
                i + 1 === current ? "now" : i + 1 < current ? "past" : ""
              }
            />
          ))}
        </div>
        <div className="cp-dialog-cap">
          One medal per Edition: bronze, then silver from IV, gold from VII,
          holo at X.
        </div>
        {error !== null && (
          <Banner
            alert
            label={`Couldn't start Edition ${roman(next)}.`}
            cause="Nothing was changed."
            detail={error}
            action={{ label: "Try again", run: () => void start() }}
          />
        )}
        <div className="cp-dialog-btns">
          <button
            ref={startRef}
            type="button"
            className="cp-dialog-go"
            aria-disabled={busy}
            onClick={() => void start()}
          >
            {`Start Edition ${roman(next)}`}
          </button>
          <button type="button" className="cp-dialog-later" onClick={onClose}>
            Not yet
          </button>
        </div>
      </div>
    </div>
  );
}
