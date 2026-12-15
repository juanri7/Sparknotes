/**
 * S20, Settings -> Companion. Where you are in the Collection (Edition, level
 * and points, from `capture.stats`), and the way to the Companion page, where
 * Mur is dressed.
 */
import { useEffect, useState } from "react";
import { points, progress, roman } from "@neutron/ui-companion";
import type { ShellHost } from "../host.js";
import { Banner } from "./chrome.js";
import { Section } from "./pane.js";

export function CompanionPane({
  host,
  prestige,
  onOpen,
}: {
  host: ShellHost;
  /** Finished Editions. */
  prestige: number;
  /** Go to the Companion page. */
  onOpen: () => void;
}): React.JSX.Element {
  const [stats, setStats] = useState<{
    notes: number;
    actionsDone: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError(null);
    host
      .invoke("capture.stats", {})
      .then((v) => {
        if (live) setStats(v);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [host, attempt]);

  const pts = stats ? points(stats) : 0;
  const now = progress(pts, prestige);

  return (
    <div className="pane">
      <Section
        id="companion-current"
        title="Your companion"
        help="Dress Mur and see every Edition on the Companion page."
      >
        <p className="shell-status-label" role="status">
          {stats === null
            ? "COUNTING POINTS…"
            : `EDITION ${roman(now.edition)} · LEVEL ${String(now.level)} · ${String(pts)} ${pts === 1 ? "POINT" : "POINTS"}`}
        </p>
        <button type="button" className="shell-button-primary" onClick={onOpen}>
          Open the Companion page
        </button>
      </Section>
      {error !== null && (
        <Banner
          alert
          label="Couldn't count your points."
          cause="Your companion is unchanged."
          detail={error}
          action={{
            label: "Retry",
            run: () => {
              setAttempt((a) => a + 1);
            },
          }}
        />
      )}
    </div>
  );
}
