/**
 * What the Companion page counts: notes and finished actions, from
 * `capture.stats`. Loads on mount and again on every `note.changed` (a note
 * made, an action ticked), so points follow what you write. `MainRootV2` owns
 * the one copy; the page and the footer read it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { points, progress } from "@neutron/ui-companion";
import type { ShellHost } from "../host.js";

export interface CompanionStats {
  notes: number;
  actionsDone: number;
}

export interface CompanionCounts {
  /** Null until the first answer. */
  stats: CompanionStats | null;
  /** Why the last count failed; the old numbers stay on screen. */
  error: string | null;
  retry: () => void;
}

export function useCompanionStats(host: ShellHost): CompanionCounts {
  const [stats, setStats] = useState<CompanionStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Only the newest answer counts: a slow reply never overwrites a newer one.
  const latest = useRef(0);

  useEffect(() => {
    let live = true;
    const load = () => {
      const id = ++latest.current;
      host
        .invoke("capture.stats", {})
        .then((v) => {
          if (!live || id !== latest.current) return;
          // The same counts keep the same object: no re-render of the shell on every autosave.
          setStats((s) =>
            s?.notes === v.notes && s.actionsDone === v.actionsDone
              ? s
              : { notes: v.notes, actionsDone: v.actionsDone },
          );
          setError(null);
        })
        .catch((e: unknown) => {
          if (!live || id !== latest.current) return;
          setError(e instanceof Error ? e.message : String(e));
        });
    };
    load();
    const off = host.onNoteChanged(load);
    return () => {
      live = false;
      off();
    };
  }, [host, attempt]);

  const retry = useCallback(() => {
    setAttempt((a) => a + 1);
  }, []);
  return { stats, error, retry };
}

/** The level you're on (0..10) in your current Edition. */
export const levelNow = (stats: CompanionStats, prestige: number): number =>
  progress(points(stats), prestige).level;
