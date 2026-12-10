/**
 * S20, Settings -> Companion (Wave 3A; EXPERIENCE.md Starter Pick &
 * Re-pick). Mur with its evolution stage and the lifetime capture count
 * (`capture.stats`). Stable draws Mur only, so there is nothing to pick, even
 * when stored settings name another companion.
 */
import { useEffect, useState } from "react";
import { companionMilestones, companionStage } from "@neutron/ui-tokens";
import type { ShellHost } from "../host.js";
import { Banner } from "./chrome.js";
import { Section } from "./pane.js";

const ROMAN = ["I", "II", "III", "IV"] as const;
/** DESIGN.md: Mur's stage names. */
const STAGES = ["Sticker", "Foil edge", "Layered", "Holo"] as const;

export function CompanionPane({
  host,
}: {
  host: ShellHost;
}): React.JSX.Element {
  const [lifetime, setLifetime] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setError(null);
    host
      .invoke("capture.stats", {})
      .then((v) => {
        if (live) setLifetime(v.lifetimeCaptures);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [host, attempt]);

  const count = lifetime ?? 0;
  const stage = companionStage(count);
  const nextAt: number | undefined = (
    companionMilestones.stages as readonly number[]
  )[stage];

  return (
    <div className="pane">
      <Section
        id="companion-current"
        title="Your companion"
        help="Mur lives in your tray and reacts when you capture. It changes a little as your captures add up."
      >
        <p className="shell-status-label" role="status">
          {lifetime === null
            ? "COUNTING CAPTURES…"
            : `${String(count)} ${count === 1 ? "CAPTURE" : "CAPTURES"} · STAGE ${ROMAN[stage - 1] ?? "I"} · ${(STAGES[stage - 1] ?? "").toUpperCase()}`}
        </p>
        {lifetime !== null && nextAt !== undefined && (
          <p className="shell-help">
            The next stage comes at {String(nextAt)} captures.
          </p>
        )}
      </Section>
      {error !== null && (
        <Banner
          alert
          label="Couldn't count your captures."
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
