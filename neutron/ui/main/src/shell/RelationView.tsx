/**
 * The focused Project / Entity view (Wave 4A, Rich Input Phase 3).
 *
 * Clicking a `#tag` or `@mention` chip opens it in the list pane: the
 * bullets that carry the tag or mention (with their note), then every note
 * that does. A note target (`@note-handle`) lists its backlinks under an
 * "Open" row for the note itself. `Enter` opens the note with the caret on
 * that bullet; `Esc`, the "← Inbox" button or the rail's Inbox go back to
 * the inbox list. Nothing here is stored:
 * it is `relations.query` over the host's index of the notes' Markdown.
 */
import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import type { CommandValue } from "@neutron/contracts/lite";
import type { RelationTarget } from "../editor/mentions.js";
import type { MainHost } from "../host.js";
import { Banner } from "./chrome.js";
import { editedAgo } from "./format.js";

interface Row {
  id: string;
  noteId: string;
  /** Body line to put the caret on; null opens the note at its top. */
  line: number | null;
  title: string;
  meta: string;
}

interface Props {
  host: MainHost;
  target: RelationTarget;
  /** Open a note (at a body line, for a bullet). */
  onOpen: (noteId: string, line: number | null) => void;
  onClose: () => void;
  /** The shell's list focus target (`Mod+1`, `Esc` from the editor). */
  listRef: RefObject<HTMLDivElement | null>;
}

export function RelationView({
  host,
  target,
  onOpen,
  onClose,
  listRef,
}: Props): React.JSX.Element {
  const [data, setData] = useState<CommandValue<"relations.query"> | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    setCursor(0);
    host
      .invoke("relations.query", {
        targetKind: target.kind,
        targetKey: target.key,
      })
      .then((v) => {
        if (live) setData(v);
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      live = false;
    };
  }, [host, target.kind, target.key, attempt]);

  useEffect(() => {
    listRef.current?.focus();
  }, [listRef, target.kind, target.key]);

  const rows = useMemo<Row[]>(() => {
    if (!data) return [];
    const out: Row[] = [];
    if (target.kind === "note") {
      out.push({
        id: "self",
        noteId: target.key,
        line: null,
        title: `Open ${target.label || "Untitled"}`,
        meta: "Note",
      });
    }
    for (const b of data.blocks) {
      out.push({
        id: `b:${b.noteId}:${String(b.blockIndex)}`,
        noteId: b.noteId,
        line: b.blockIndex,
        title: b.blockSnippet,
        meta: b.noteTitle || "Untitled",
      });
    }
    for (const n of data.notes) {
      out.push({
        id: `n:${n.noteId}`,
        noteId: n.noteId,
        line: null,
        title: n.noteTitle || "Untitled",
        meta: editedAgo(n.updatedAt),
      });
    }
    return out;
  }, [data, target]);

  const active = rows[Math.min(cursor, rows.length - 1)];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return;
    let handled = true;
    if (e.key === "ArrowDown")
      setCursor((c) => Math.min(c + 1, rows.length - 1));
    else if (e.key === "ArrowUp") setCursor((c) => Math.max(c - 1, 0));
    else if (e.key === "Home") setCursor(0);
    else if (e.key === "End") setCursor(Math.max(rows.length - 1, 0));
    else if (e.key === "Enter" && active) onOpen(active.noteId, active.line);
    else if (e.key === "Escape") onClose();
    else handled = false;
    // The shell skips keys a view already handled.
    if (handled) e.preventDefault();
  };

  const blocks = data?.blocks.length ?? 0;
  const notes = data?.notes.length ?? 0;
  return (
    <section
      className="shell-relation"
      aria-label={`Notes for ${target.label}`}
    >
      <header className="shell-relation-head">
        <button
          type="button"
          className="shell-link shell-relation-back"
          aria-label="Back to Inbox"
          onClick={onClose}
        >
          ← Inbox
        </button>
        <h2>{target.label}</h2>
        {data && (
          <span className="shell-status-label">
            {`${String(notes)} ${notes === 1 ? "NOTE" : "NOTES"} · ${String(blocks)} ${blocks === 1 ? "BULLET" : "BULLETS"}`}
          </span>
        )}
      </header>
      {error !== null && (
        <Banner
          alert
          label="Couldn't read these notes."
          cause="Your notes are unchanged."
          detail={error}
          action={{
            label: "Retry",
            run: () => {
              setAttempt((a) => a + 1);
            },
          }}
        />
      )}
      <div
        ref={listRef}
        className="shell-list-scroll shell-relation-list"
        role="listbox"
        aria-label={`Bullets and notes for ${target.label}`}
        tabIndex={0}
        aria-activedescendant={active ? `shell-rel-${active.id}` : undefined}
        onKeyDown={onKeyDown}
      >
        {data && rows.length === 0 && (
          <p className="shell-nomatch" role="status">
            Nothing carries {target.label} yet.
            <span>Esc goes back to the inbox.</span>
          </p>
        )}
        {rows.map((row, i) => (
          <div
            key={row.id}
            id={`shell-rel-${row.id}`}
            role="option"
            aria-selected={row === active}
            className={`shell-row${row === active ? " shell-row-selected" : ""}`}
            onClick={() => {
              setCursor(i);
              onOpen(row.noteId, row.line);
            }}
          >
            <span className="shell-row-top">
              <span className="shell-row-title">{row.title}</span>
              <span className="shell-row-date">
                {row.line === null ? "" : `L${String(row.line + 1)}`}
              </span>
            </span>
            <span className="shell-row-preview">{row.meta}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
