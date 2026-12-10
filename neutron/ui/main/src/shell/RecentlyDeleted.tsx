/**
 * Settings → Data and storage: 30-day Recently Deleted section.
 *
 * Soft-deleted notes remain recoverable for 30 days (`TRASH_DAYS = 30`) before
 * automatic purge. Users can restore any deleted note back to the Inbox,
 * permanently delete a single deleted note (with inline confirmation), or
 * empty trash (with inline confirmation). Never uses `window.confirm` or red
 * chrome (Gallery tokens only).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeletedNote } from "@neutron/contracts";
import type { MainHost } from "../host.js";
import { Banner } from "./chrome.js";
import { dateSlot, rowText } from "./format.js";
import { Confirm, Section } from "./pane.js";

interface Props {
  host: MainHost;
  /** Notify the shell after a note is restored so Inbox & Undo state stay in sync. */
  onRestored?: (id: string) => void;
  /** Notify the shell after a note is purged (`id`) or trash is emptied (`null`). */
  onPurged?: (id: string | null) => void;
}

type ConfirmState =
  { kind: "one"; id: string; title: string } | { kind: "all" } | null;

function daysLeftLabel(days: number): string {
  if (days <= 0) return "Expires today";
  return days === 1 ? "1 day left" : `${String(days)} days left`;
}

function errDetail(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function RecentlyDeleted({
  host,
  onRestored,
  onPurged,
}: Props): React.JSX.Element {
  const [notes, setNotes] = useState<DeletedNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{
    label: string;
    cause: string;
    detail?: string;
  } | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<ConfirmState>(null);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  const load = useCallback(
    async (quiet = false) => {
      const my = ++seqRef.current;
      if (!quiet) setLoading(true);
      try {
        const res = await host.invoke("note.list_deleted", {});
        if (!mountedRef.current || my !== seqRef.current) return;
        setNotes(res.notes);
        setError(null);
      } catch (e) {
        if (!mountedRef.current || my !== seqRef.current) return;
        setError({
          label: "Couldn't load recently deleted notes.",
          cause: "Try again in a moment.",
          detail: errDetail(e),
        });
      } finally {
        if (mountedRef.current && my === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [host],
  );

  useEffect(() => {
    mountedRef.current = true;
    void load(false);
    const stop = host.onNoteChanged(() => {
      void load(true);
    });
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, [host, load]);

  const restoreOne = async (item: DeletedNote, displayTitle: string) => {
    if (busy !== null) return;
    setBusy(item.id);
    setError(null);
    setStatus(null);
    try {
      await host.invoke("note.restore", { id: item.id });
      if (!mountedRef.current) return;
      setConfirming((cur) =>
        cur?.kind === "one" && cur.id === item.id ? null : cur,
      );
      setNotes((prev) => prev.filter((n) => n.id !== item.id));
      onRestored?.(item.id);
      setStatus(`Restored '${displayTitle}'.`);
      void load(true);
    } catch (e) {
      if (!mountedRef.current) return;
      setError({
        label: `Couldn't restore '${displayTitle}'.`,
        cause: "It may have already been removed.",
        detail: errDetail(e),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const purgeOne = async (id: string, displayTitle: string) => {
    if (busy !== null) return;
    setBusy(id);
    setError(null);
    setStatus(null);
    try {
      await host.invoke("note.purge", { id });
      if (!mountedRef.current) return;
      setConfirming(null);
      setNotes((prev) => prev.filter((n) => n.id !== id));
      onPurged?.(id);
      setStatus(`Permanently deleted '${displayTitle}'.`);
      void load(true);
    } catch (e) {
      if (!mountedRef.current) return;
      setError({
        label: `Couldn't permanently delete '${displayTitle}'.`,
        cause: "Try again in a moment.",
        detail: errDetail(e),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const emptyTrash = async () => {
    if (busy !== null) return;
    setBusy("all");
    setError(null);
    setStatus(null);
    try {
      const res = await host.invoke("note.purge", { all: true });
      if (!mountedRef.current) return;
      setConfirming(null);
      setNotes([]);
      onPurged?.(null);
      setStatus(
        res.purged === 1
          ? "Emptied trash (1 note permanently deleted)."
          : `Emptied trash (${String(res.purged)} notes permanently deleted).`,
      );
      void load(true);
    } catch (e) {
      if (!mountedRef.current) return;
      setError({
        label: "Couldn't empty trash.",
        cause: "Try again in a moment.",
        detail: errDetail(e),
      });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const now = Date.now();
  const countLabel =
    notes.length === 1
      ? "1 deleted note"
      : `${String(notes.length)} deleted notes`;

  return (
    <Section
      id="data-trash"
      title="Recently Deleted"
      help="Deleted notes stay here for 30 days before they are permanently removed."
    >
      {loading ? (
        <p className="pane-note" role="status">
          Loading recently deleted notes…
        </p>
      ) : notes.length === 0 ? (
        <p className="pane-note">No recently deleted notes.</p>
      ) : (
        <>
          <div className="pane-trash-bar">
            <span className="pane-mono pane-trash-count">{countLabel}</span>
            {confirming?.kind === "all" ? (
              <Confirm
                question={`Permanently delete all ${countLabel}?`}
                confirmLabel="Empty trash"
                busy={busy === "all"}
                onConfirm={() => {
                  void emptyTrash();
                }}
                onCancel={() => {
                  setConfirming(null);
                }}
              />
            ) : (
              <button
                type="button"
                className="shell-link"
                disabled={busy !== null}
                onClick={() => {
                  setConfirming({ kind: "all" });
                }}
              >
                Empty trash
              </button>
            )}
          </div>
          <ul className="pane-rows" aria-label="Recently deleted notes">
            {notes.map((item) => {
              const { title, body } = rowText(item.title, item.snippet);
              const displayTitle = title || "Untitled";
              const deletedWhen = dateSlot(item.deletedAt, now);
              const metaLine = deletedWhen
                ? `Deleted ${deletedWhen} · ${daysLeftLabel(item.daysRemaining)}`
                : daysLeftLabel(item.daysRemaining);
              const isConfirming =
                confirming?.kind === "one" && confirming.id === item.id;
              return (
                <li key={item.id} className="pane-row">
                  <div className="pane-row-main">
                    <div className="pane-label">{displayTitle}</div>
                    {body !== "" && <p className="pane-desc">{body}</p>}
                    <p className="pane-desc pane-mono">{metaLine}</p>
                  </div>
                  <div className="pane-actions">
                    {isConfirming ? (
                      <Confirm
                        question="Delete permanently?"
                        confirmLabel="Delete permanently"
                        busy={busy === item.id}
                        onConfirm={() => {
                          void purgeOne(item.id, displayTitle);
                        }}
                        onCancel={() => {
                          setConfirming(null);
                        }}
                      />
                    ) : (
                      <>
                        <button
                          type="button"
                          className="shell-link"
                          aria-label={`Restore ${displayTitle}`}
                          disabled={busy !== null}
                          onClick={() => {
                            void restoreOne(item, displayTitle);
                          }}
                        >
                          Restore
                        </button>
                        <button
                          type="button"
                          className="shell-link"
                          aria-label={`Delete ${displayTitle} permanently`}
                          disabled={busy !== null}
                          onClick={() => {
                            setConfirming({
                              kind: "one",
                              id: item.id,
                              title: displayTitle,
                            });
                          }}
                        >
                          Delete permanently
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {status && (
        <p className="pane-note" role="status">
          {status}
        </p>
      )}
      {error && (
        <Banner
          alert
          label={error.label}
          cause={error.cause}
          {...(error.detail && { detail: error.detail })}
          action={{
            label: "Retry",
            disabled: busy !== null,
            run: () => {
              void load(false);
            },
          }}
        />
      )}
    </Section>
  );
}
