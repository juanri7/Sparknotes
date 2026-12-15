/**
 * Share: a preview of the card that gets copied, the GitHub box, and Copy GIF.
 * The card is made when the dialog opens and again on each toggle (unless the
 * view's card cache has it: hovering Share starts it), and the preview shows
 * that very GIF, so Copy hands the host exactly what you see.
 * The painter (and gifenc with it) loads on the first share only.
 *
 * Focus opens on Copy GIF, so Enter copies. `Esc`, ✕ or a click on the veil
 * closes; focus goes back to where it came from. A refused copy leaves the
 * dialog open and says so here (a toast would sit under the veil), with the
 * host's reason under Details.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CommandError } from "@neutron/contracts/lite";
import type { ShellHost } from "../host.js";
import { Banner, Icon } from "../shell/chrome.js";
import type { ShareCard } from "./shareData.js";

/** "0" when the box was last unticked; ticked otherwise. */
export const GITHUB_KEY = "spark.share.github";

export type Paint = (
  card: ShareCard,
  github: boolean,
) => Promise<{ gif: Uint8Array; png: Uint8Array }>;

export const paintCard: Paint = async (card, github) => {
  const { makeShareGif } = await import("./shareCard.js");
  return makeShareGif(card, github);
};

/**
 * Remembers the newest two cards (with and without the strip), so a head
 * start from hovering Share, a toggle back, or reopening costs nothing. A
 * failed card is forgotten, so asking again tries again.
 */
export function cardCache(make: Paint): Paint {
  const made = new Map<string, ReturnType<Paint>>();
  return (card, github) => {
    const key = JSON.stringify([card, github]);
    const hit = made.get(key);
    if (hit) return hit;
    const fresh = make(card, github);
    made.set(key, fresh);
    fresh.catch(() => {
      if (made.get(key) === fresh) made.delete(key);
    });
    const oldest = made.keys().next().value;
    if (made.size > 2 && oldest !== undefined) made.delete(oldest);
    return fresh;
  };
}

/** Standard base64, in chunks so a big file can't overflow the call stack. */
function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function githubRemembered(): boolean {
  try {
    return localStorage.getItem(GITHUB_KEY) !== "0";
  } catch {
    return true;
  }
}

function remember(on: boolean): void {
  try {
    localStorage.setItem(GITHUB_KEY, on ? "1" : "0");
  } catch {
    // Storage off: the box still works, it just won't be remembered.
  }
}

type Made = { github: boolean; gif64: string; png: Uint8Array };

export function ShareDialog({
  host,
  card,
  onCopied,
  onClose,
  paint = paintCard,
}: {
  host: ShellHost;
  card: ShareCard;
  /** Copied: the parent closes the dialog and says so. */
  onCopied: () => void;
  onClose: () => void;
  /** The view passes its card cache; tests a fake, so jsdom needs no canvas. */
  paint?: Paint;
}): React.JSX.Element {
  const [github, setGithub] = useState(githubRemembered);
  const [made, setMade] = useState<Made | null>(null);
  const [failed, setFailed] = useState<boolean | null>(null);
  const [copying, setCopying] = useState(false);
  /** The host's reason for the last refused copy; null when none. */
  const [refused, setRefused] = useState<string | null>(null);
  const busy = useRef(false);
  // The card and painter as of the latest render; a repaint happens on a toggle only.
  const latest = useRef({ card, paint });
  latest.current = { card, paint };

  useEffect(() => {
    // A paint that a toggle (or closing) overtook never lands.
    let live = true;
    latest.current.paint(latest.current.card, github).then(
      ({ gif, png }) => {
        if (live) setMade({ github, gif64: toBase64(gif), png });
      },
      () => {
        if (live) setFailed(github);
      },
    );
    return () => {
      live = false;
    };
  }, [github]);

  const copyRef = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    opener.current = document.activeElement;
    copyRef.current?.focus();
  }, []);
  useEffect(
    () => () => {
      const o = opener.current;
      if (o instanceof HTMLElement && o !== document.body && o.isConnected) {
        o.focus();
      }
    },
    [],
  );

  const ready = made?.github === github ? made : null;
  const copy = () => {
    if (!ready || busy.current) return;
    busy.current = true;
    setCopying(true);
    setRefused(null);
    host
      .invoke("companion.copy_gif", {
        gifBase64: ready.gif64,
        pngBase64: toBase64(ready.png),
      })
      .then(
        () => {
          busy.current = false;
          setCopying(false);
          onCopied();
        },
        (e: unknown) => {
          busy.current = false;
          setCopying(false);
          setRefused(
            e instanceof CommandError
              ? (e.error.message ?? "")
              : e instanceof Error
                ? e.message
                : String(e),
          );
        },
      );
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    // The dialog owns the keyboard: nothing behind it hears a key.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      // Focus stays inside: Tab wraps from the last control to the first.
      const stops = [
        ...e.currentTarget.querySelectorAll<HTMLElement>(
          "button:not(:disabled), input:not(:disabled)",
        ),
      ];
      const at = stops.indexOf(document.activeElement as HTMLElement);
      e.preventDefault();
      stops[
        (at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length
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
        className="cp-dialog cp-share"
        role="dialog"
        aria-modal="true"
        aria-labelledby="cp-share-title"
        // A click on the card focuses the dialog, not the page behind it.
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="cp-share-head">
          <h2 id="cp-share-title">Share Mur</h2>
          <button
            type="button"
            className="cp-share-x"
            aria-label="Close"
            onClick={onClose}
          >
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="cp-share-card">
          {ready ? (
            <img
              // A data: URL: the app's CSP allows data: images, not blob:.
              src={`data:image/gif;base64,${ready.gif64}`}
              width={460}
              height={260}
              alt="Your share card"
            />
          ) : (
            <span role="status">
              {failed === github
                ? "Couldn't make the card."
                : "Making your card…"}
            </span>
          )}
        </div>
        {refused !== null && (
          <Banner
            alert
            label="Couldn't copy the GIF."
            cause="Nothing was copied."
            detail={refused}
            action={{ label: "Try again", run: copy }}
          />
        )}
        <div className="cp-share-row">
          <label className="cp-share-box">
            <input
              type="checkbox"
              checked={github}
              onChange={(e) => {
                setGithub(e.target.checked);
                remember(e.target.checked);
              }}
            />
            Include GitHub link
          </label>
          <button
            ref={copyRef}
            type="button"
            className="shell-button-primary"
            aria-disabled={!ready || copying}
            onClick={copy}
          >
            <Icon name="copy" size={18} />
            {copying ? "Copying…" : "Copy GIF"}
          </button>
        </div>
      </div>
    </div>
  );
}
