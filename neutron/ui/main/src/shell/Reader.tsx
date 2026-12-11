/**
 * S3, the reader and editor of the rebuilt shell (EXPERIENCE.md Editor).
 *
 * The autosave is `useNoteEditor` (800 ms, stale-rev retry, flush on blur,
 * hide and note switch). This is only the view: no "Title" or "Body" labels,
 * no save button and no unsaved indicator (the status line reads "Saved"
 * and changes only when a write fails), and the body column is capped at
 * the 68-character measure at every text step. The title is the first field
 * and `Tab` (or `Enter`) moves into the body.
 *
 * Wave 3B (Rich Input Phase 2) makes the body a TipTap / ProseMirror editor
 * (`editor/RichEditor.tsx`) over the same canonical Markdown: lists, tasks
 * and marks render in place, pasted or dropped images go through
 * `attachment.put` and show inline, and the flat Gallery strip below the body
 * still lists the note's images with Remove.
 *
 * Wave 2 E (line to action): "+ Action" on a body line opens a popover that
 * adds the line to the note's actions (`actions.create`); the body is never
 * edited. An action's line shows its checkbox (`actions.toggle`) and due
 * chip.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { AttachmentMime, Note, PlatformInfo } from "@neutron/contracts";
import { stripAttachmentMarkdown } from "@neutron/core";
import type { MentionChar } from "../editor/extensions.js";
import { lineActionsOf } from "../editor/lineActions.js";
import {
  chipTarget,
  suggestMentions,
  type RelationTarget,
} from "../editor/mentions.js";
import { RichEditor, type ImageFile } from "../editor/RichEditor.js";
import type { MainHost } from "../host.js";
import { useNoteEditor } from "../useNoteEditor.js";
import { resolveAssetUrl } from "./assetUrl.js";
import { Banner, Icon } from "./chrome.js";
import { ColorButton, type ReaderColor } from "./colors.js";
import { editedAgo, tagLabel } from "./format.js";
import { LineActionPopover } from "./LineActionPopover.js";

/** Encode a Blob to standard base64 in chunks (avoids call-stack overflow on multi-MB images). */
async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

interface AttachmentItem {
  id: string;
  url: string;
  mime: AttachmentMime;
  byteSize: number;
}

interface Props {
  host: MainHost;
  noteId: string | null;
  getCached: (id: string) => Note | undefined;
  cacheNote: (note: Note) => void;
  titleRef: RefObject<HTMLInputElement | null>;
  bodyRef: RefObject<HTMLElement | null>;
  /** OS for resolving `neutron-asset://` URLs (macOS WebKit vs Windows WebView2). */
  platformOs?: PlatformInfo["os"];
  /**
   * Where the editor's flush is published, for the shell: a delete or an
   * update restart saves what is typed first, whichever pane is up.
   */
  flushRef?: { current: () => Promise<void> };
  /** Soft-delete the open note (same flush-first + Undo flow as list Delete). */
  onDelete?: (id: string) => void;
  /** Wave 4A: a `#tag` / `@mention` chip was clicked. */
  onOpenRelation?: (target: RelationTarget) => void;
  /** Wave 4A: put the caret on a body line of this note (a relation's bullet). */
  jumpTo?: { noteId: string; line: number; seq: number } | null;
  /** A line became an action (the shell's toast). */
  onActionAdded?: () => void;
  /** Where "Turn line into action" on the caret's line is published. */
  lineActionRef?: { current: (() => void) | null };
  /** Wave 2: the note's color button, first in the header's actions. */
  color?: ReaderColor;
}

export const Reader = memo(function Reader({
  host,
  noteId,
  getCached,
  cacheNote,
  titleRef,
  bodyRef,
  platformOs = "macos",
  flushRef,
  onDelete,
  onOpenRelation,
  jumpTo = null,
  onActionAdded,
  lineActionRef,
  color,
}: Props): React.JSX.Element {
  const ed = useNoteEditor(host, noteId, getCached, cacheNote);

  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const activeNoteIdRef = useRef<string | null>(noteId);
  activeNoteIdRef.current = noteId;
  const bodyValueRef = useRef(ed.body);
  bodyValueRef.current = ed.body;

  // Load persisted attachments whenever the active note changes.
  useEffect(() => {
    setAttachmentError(null);
    if (!noteId) {
      setAttachments([]);
      return;
    }
    let cancelled = false;
    void host
      .invoke("attachment.list", { noteId })
      .then((res) => {
        if (cancelled || activeNoteIdRef.current !== noteId) return;
        setAttachments(
          res.attachments.map((a) => ({
            id: a.id,
            url: a.url,
            mime: a.mime,
            byteSize: a.byteSize,
          })),
        );
      })
      .catch(() => {
        if (!cancelled && activeNoteIdRef.current === noteId) {
          setAttachments([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [host, noteId]);

  const { flush, setBody } = ed;
  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = async () => {
      await flush();
    };
    return () => {
      flushRef.current = () => Promise.resolve();
    };
  }, [flushRef, flush]);

  /** A pasted or dropped image: stored for this note, then shown inline. */
  const storeImage = useCallback(
    async ({ file, mime }: ImageFile): Promise<string | null> => {
      const targetNoteId = activeNoteIdRef.current;
      if (!targetNoteId) return null;
      setAttachmentError(null);
      try {
        const saved = await host.invoke("attachment.put", {
          noteId: targetNoteId,
          mime,
          dataBase64: await blobToBase64(file),
        });
        if (activeNoteIdRef.current !== targetNoteId) return null;
        setAttachments((prev) => [
          ...prev,
          {
            id: saved.id,
            url: saved.url,
            mime: saved.mime,
            byteSize: saved.byteSize,
          },
        ]);
        return saved.url;
      } catch (err: unknown) {
        if (activeNoteIdRef.current === targetNoteId) {
          setAttachmentError(err instanceof Error ? err.message : String(err));
        }
        return null;
      }
    },
    [host],
  );

  const suggest = useCallback(
    (char: MentionChar, query: string) => suggestMentions(host, char, query),
    [host],
  );
  const openMention = useCallback(
    (char: MentionChar, id: string) => {
      if (!onOpenRelation) return;
      void chipTarget(host, char, id).then(onOpenRelation);
    },
    [host, onOpenRelation],
  );

  const removeAttachment = useCallback(
    async (attachmentId: string) => {
      const targetNoteId = activeNoteIdRef.current;
      if (!targetNoteId) return;
      setAttachmentError(null);
      try {
        await host.invoke("attachment.delete", { id: attachmentId });
        if (activeNoteIdRef.current !== targetNoteId) return;
        setAttachments((prev) => prev.filter((a) => a.id !== attachmentId));
        const curValue = bodyValueRef.current;
        const stripped = stripAttachmentMarkdown(curValue, attachmentId);
        if (stripped !== curValue) {
          setBody(stripped);
        }
      } catch (err: unknown) {
        if (activeNoteIdRef.current !== targetNoteId) return;
        setAttachmentError(err instanceof Error ? err.message : String(err));
      }
    },
    [host, setBody],
  );

  // A tag × that failed: what didn't happen, what's true.
  const [failure, setFailure] = useState<{
    label: string;
    cause: string;
    detail: string;
  } | null>(null);
  useEffect(() => {
    setFailure(null);
  }, [noteId]);

  const removeTag = async (tag: string) => {
    const target = noteId;
    if (!target) return;
    setFailure(null);
    try {
      await flush();
      const fresh = await host.invoke("note.get", { id: target });
      await host.invoke("note.update", {
        id: target,
        rev: fresh.rev,
        tags: fresh.tags.filter((t) => t !== tag),
      });
    } catch (err: unknown) {
      if (activeNoteIdRef.current === target) {
        setFailure({
          label: `Couldn't remove ${tagLabel(tag)}.`,
          cause: "It's still on this note.",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  // ---- Line to action ---------------------------------------------------------
  const rawActions = ed.note?.meta?.["actions"];
  const actions = useMemo(() => lineActionsOf(rawActions), [rawActions]);
  const [pick, setPick] = useState<{ text: string; anchor: DOMRect } | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    setPick(null);
    setActionError(null);
  }, [noteId]);
  const closePick = useCallback(
    (back: boolean) => {
      setPick(null);
      if (back) bodyRef.current?.focus();
    },
    [bodyRef],
  );
  const actionFailed = (err: unknown) => {
    setActionError(err instanceof Error ? err.message : String(err));
  };
  // A line sent to actions.create offers no "+ Action" until the note
  // reloads, so a second click can't send it again.
  const [sent, setSent] = useState<readonly string[]>([]);
  useEffect(() => {
    setSent([]);
  }, [rawActions]);
  const addAction = (text: string, due?: string) => {
    const line = pick?.text ?? text;
    closePick(true);
    if (!noteId) return;
    setSent((s) => [...s, line]);
    void host
      .invoke("actions.create", {
        noteId,
        text,
        ...(due !== undefined && { due }),
      })
      .then(
        () => onActionAdded?.(),
        (err: unknown) => {
          setSent((s) => s.filter((t) => t !== line));
          actionFailed(err);
        },
      );
  };
  const toggleAction = (actionId: string, done: boolean) => {
    if (!noteId) return;
    void host
      .invoke("actions.toggle", { noteId, actionId, done })
      .catch(actionFailed);
  };

  if (!noteId) return <section className="shell-reader" aria-label="Note" />;
  if (!ed.note) {
    return (
      <section
        className="shell-reader"
        aria-label="Note"
        aria-busy={ed.loading}
      >
        {ed.error && (
          <p className="shell-reader-empty" role="alert">
            Couldn&apos;t open this note.
          </p>
        )}
      </section>
    );
  }

  const failed = ed.saveState === "error";
  // A summary beside the user's text (`meta.summary`, written by a beta's
  // Enrich), shown above the body only when there is one. Never edited here.
  const raw = ed.note.meta?.["summary"];
  const summary = typeof raw === "string" ? raw.trim() : "";
  const tags = ed.note.tags;
  return (
    <section className="shell-reader" aria-label="Note" aria-busy={ed.loading}>
      <div className="shell-reader-top">
        <div className="shell-reader-status" role="status">
          {failed ? (
            <strong>Not saved</strong>
          ) : (
            <>
              <Icon name="check" size={16} />
              <strong>Saved</strong>
              <span>· {editedAgo(ed.note.updatedAt)}</span>
            </>
          )}
        </div>
        {(onDelete !== undefined || color !== undefined) && (
          <div className="shell-reader-actions">
            {color && <ColorButton c={color} />}
            {onDelete && (
              <button
                type="button"
                className="shell-link shell-reader-delete"
                aria-label="Delete note"
                onClick={() => {
                  onDelete(noteId);
                }}
              >
                <Icon name="trash" size={16} />
                Delete
              </button>
            )}
          </div>
        )}
      </div>
      {failed && (
        <Banner
          alert
          label="Couldn't save."
          cause="Your text is still here."
          detail={ed.error}
          action={{
            label: "Retry",
            run: () => {
              void ed.flush();
            },
          }}
        />
      )}
      {attachmentError !== null && (
        <Banner
          alert
          label="Couldn't update image attachment."
          cause="Your note text was not lost."
          detail={attachmentError}
          action={{
            label: "Dismiss",
            run: () => {
              setAttachmentError(null);
            },
          }}
        />
      )}
      {failure && (
        <Banner
          alert
          label={failure.label}
          cause={failure.cause}
          detail={failure.detail}
          action={{
            label: "Dismiss",
            run: () => {
              setFailure(null);
            },
          }}
        />
      )}
      {actionError !== null && (
        <Banner
          alert
          label="Couldn't update Actions."
          cause="Your note is unchanged."
          detail={actionError}
          action={{
            label: "Dismiss",
            run: () => {
              setActionError(null);
            },
          }}
        />
      )}
      {pick && (
        <LineActionPopover
          text={pick.text}
          anchor={pick.anchor}
          onAdd={addAction}
          onClose={closePick}
        />
      )}
      <div className="shell-reader-scroll">
        <input
          ref={titleRef}
          className="shell-title-input"
          value={ed.title}
          readOnly={ed.loading}
          onChange={(e) => {
            ed.setTitle(e.target.value);
          }}
          onKeyDown={(e) => {
            // Mod+Enter is left to the shell, not a line break.
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              !e.ctrlKey &&
              !e.metaKey
            ) {
              e.preventDefault();
              bodyRef.current?.focus();
            }
          }}
          placeholder="Add a title"
          aria-label="Note title"
          autoComplete="off"
          spellCheck={false}
        />
        {tags.length > 0 && (
          <div className="shell-reader-tags">
            {tags.map((t) => (
              <span key={t} className="shell-tag">
                <span>{tagLabel(t)}</span>
                {/* ponytail: no × on the last tag. note.update's tags wire
                    can't send an empty list (empty = no change), so a lone
                    tag stays. */}
                {tags.length > 1 && (
                  <button
                    type="button"
                    className="shell-tag-remove"
                    aria-label={`Remove tag ${t}`}
                    onClick={() => {
                      void removeTag(t);
                    }}
                  >
                    ×
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        {summary !== "" && (
          <section className="shell-reader-summary" aria-label="Summary">
            <span className="shell-status-label">SUMMARY</span>
            <p>{summary}</p>
          </section>
        )}
        <RichEditor
          docKey={noteId}
          value={ed.body}
          editable={!ed.loading}
          platformOs={platformOs}
          onChange={setBody}
          onImage={storeImage}
          domRef={bodyRef}
          onSuggest={suggest}
          onOpenMention={openMention}
          jumpTo={
            jumpTo?.noteId === noteId
              ? { line: jumpTo.line, seq: jumpTo.seq }
              : null
          }
          actions={actions}
          sent={sent}
          onToggleAction={toggleAction}
          onLineAction={setPick}
          {...(lineActionRef && { lineActionRef })}
        />
        {attachments.length > 0 && (
          <div className="shell-attachments" aria-label="Attachments">
            {attachments.map((att) => {
              const src = resolveAssetUrl(att.url, platformOs);
              return (
                <figure key={att.id} className="shell-attachment-card">
                  {src !== "" && (
                    <img
                      src={src}
                      alt="Attached image"
                      className="shell-attachment-thumb"
                      loading="lazy"
                    />
                  )}
                  <button
                    type="button"
                    className="shell-link shell-attachment-remove"
                    aria-label="Remove attachment"
                    onClick={() => {
                      void removeAttachment(att.id);
                    }}
                  >
                    <Icon name="trash" size={14} />
                    Remove
                  </button>
                </figure>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
});
