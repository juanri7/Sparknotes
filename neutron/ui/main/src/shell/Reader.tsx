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
 * Wave 2 E (line to action): the flag in a body line's margin adds the line
 * to the note's actions (`actions.create`; the host reads its date), or,
 * pressed, removes it (`actions.remove`); the body is never edited. An
 * action's line shows its checkbox (`actions.toggle`) and due chip, whose
 * menu sets the date (`actions.set_due`). None of it shows in Original.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { DuePopover } from "./DuePopover.js";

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
  /** Put the caret on a body line of this note (a relation's bullet), or on an action's lines (and flash them). */
  jumpTo?: {
    noteId: string;
    seq: number;
    line?: number;
    lines?: readonly string[];
  } | null;
  /** The jump `seq` was used (it landed or found nothing): the shell lets go of it. */
  onJumped?: (seq: number) => void;
  /** A line became an action (the shell's toast). */
  onActionAdded?: () => void;
  /** Where "Turn line into action" on the caret's line is published. */
  lineActionRef?: { current: (() => void) | null };
  /** Where "Remove action" on the caret's line is published; null off an action's line and in Original. */
  removeActionRef?: { current: (() => void) | null };
  /** Where "Clear actions" is published; null unless an action is open, and in Original. */
  clearActionsRef?: { current: (() => void) | null };
  /** Where "Find actions" is published; null unless only removed actions are left, and in Original. */
  findActionsRef?: { current: (() => void) | null };
  /** A remove, clear or find happened (the shell's toast); `undo` puts it back. */
  onToast?: (text: string, undo: () => void) => void;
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
  onJumped,
  onActionAdded,
  lineActionRef,
  removeActionRef,
  clearActionsRef,
  findActionsRef,
  onToast,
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
  // The date menu of the due chip that was clicked.
  const [dueFor, setDueFor] = useState<{
    id: string;
    due?: string;
    anchor: DOMRect;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    setDueFor(null);
    setActionError(null);
  }, [noteId]);
  const actionFailed = (err: unknown) => {
    setActionError(err instanceof Error ? err.message : String(err));
  };
  // A line sent to actions.create shows no flag until the note reloads, so
  // a second click can't send it again.
  const [sent, setSent] = useState<readonly string[]>([]);
  useEffect(() => {
    setSent([]);
  }, [rawActions]);
  // The flag on a line, or As one on several (titled by the first, its
  // header colon dropped). The host reads the date from the words.
  const addAction = (text: string, lines?: readonly string[]) => {
    const mine = lines ?? [text];
    if (!noteId) return;
    setSent((s) => [...s, ...mine]);
    void host
      .invoke("actions.create", {
        noteId,
        text,
        ...(lines && { lines: [...lines] }),
      })
      .then(
        () => onActionAdded?.(),
        (err: unknown) => {
          setSent((s) => s.filter((t) => !mine.includes(t)));
          actionFailed(err);
        },
      );
  };
  // "Each line": one action per line, in order, one create at a time (each
  // rewrites the note). All are marked sent first; a failure frees the rest.
  const eachLine = (lines: readonly string[]) => {
    if (!noteId) return;
    setSent((s) => [...s, ...lines]);
    void (async () => {
      let made = 0;
      try {
        await flush();
        for (const line of lines) {
          await host.invoke("actions.create", {
            noteId,
            text: line,
          });
          made += 1;
        }
        onActionAdded?.();
      } catch (err) {
        const left = lines.slice(made);
        setSent((s) => s.filter((t) => !left.includes(t)));
        actionFailed(err);
      }
    })();
  };
  const asOne = (lines: readonly string[]) => {
    addAction((lines[0] ?? "").replace(/:$/, "").trim(), lines);
  };
  // The chip's menu closes back to writing (focus left alone when it moved away).
  const closeDue = (back = true) => {
    setDueFor(null);
    if (back) bodyRef.current?.focus();
  };
  // Below the chip, or above it when the window ends first; always whole
  // inside the window, 8px in.
  const duePop = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = duePop.current;
    const menu = el?.firstElementChild;
    if (!el || !menu || !dueFor) return;
    const { anchor } = dueFor;
    const { width, height } = menu.getBoundingClientRect();
    const fit = (at: number, size: number, room: number) =>
      Math.max(8, Math.min(at, room - 8 - size));
    const below = anchor.bottom + 4;
    const top =
      below + height > window.innerHeight ? anchor.top - 4 - height : below;
    el.style.top = `${String(fit(top, height, window.innerHeight))}px`;
    el.style.left = `${String(fit(anchor.left, width, window.innerWidth))}px`;
  }, [dueFor]);
  const setDue = (due: string | null) => {
    const at = dueFor;
    closeDue();
    if (!noteId || !at) return;
    void host
      .invoke("actions.set_due", { noteId, actionId: at.id, due })
      .catch(actionFailed);
  };
  const toggleAction = (actionId: string, done: boolean) => {
    if (!noteId) return;
    void host
      .invoke("actions.toggle", { noteId, actionId, done })
      .catch(actionFailed);
  };
  const removeAction = (actionId: string) => {
    if (!noteId) return;
    const send = (removed: boolean) =>
      host.invoke("actions.remove", { noteId, actionId, removed });
    void flush()
      .then(() => send(true))
      .then(
        () =>
          onToast?.("Removed", () => {
            void send(false).catch(actionFailed);
          }),
        actionFailed,
      );
  };
  // Clear removes every open action; Find brings them back (a reset). Each
  // flushes first, and the toast's Undo restores the snapshot.
  const changeActions = (clear: boolean, text: string) => {
    if (!noteId) return;
    void flush()
      .then(() =>
        host.invoke("actions.reset", { noteId, ...(clear && { clear }) }),
      )
      .then(
        ({ snapshot }) =>
          onToast?.(text, () => {
            void host
              .invoke("actions.reset", { noteId, restore: snapshot })
              .catch(actionFailed);
          }),
        actionFailed,
      );
  };
  const clearActions = () => {
    changeActions(true, "Actions cleared");
  };
  const findActions = () => {
    changeActions(false, "Actions found");
  };
  // Clear needs an open action, Find a removed one and none open; both wait
  // for the editable view. The palette reaches them through the refs.
  const items: readonly { done?: boolean; removed?: boolean }[] = Array.isArray(
    rawActions,
  )
    ? rawActions
    : [];
  const hasOpen = items.some((a) => a.done !== true && a.removed !== true);
  const canClear = hasOpen;
  const canFind = !hasOpen && items.some((a) => a.removed === true);
  const latestClear = useRef(clearActions);
  latestClear.current = clearActions;
  const latestFind = useRef(findActions);
  latestFind.current = findActions;
  useEffect(() => {
    if (!clearActionsRef || !canClear) return;
    clearActionsRef.current = () => {
      latestClear.current();
    };
    return () => {
      clearActionsRef.current = null;
    };
  }, [clearActionsRef, canClear]);
  useEffect(() => {
    if (!findActionsRef || !canFind) return;
    findActionsRef.current = () => {
      latestFind.current();
    };
    return () => {
      findActionsRef.current = null;
    };
  }, [findActionsRef, canFind]);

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
        {(onDelete !== undefined ||
          canClear ||
          canFind ||
          color !== undefined) && (
          <div className="shell-reader-actions">
            {color && <ColorButton c={color} />}
            {canClear && (
              <button
                type="button"
                className="shell-link shell-reader-delete"
                onClick={clearActions}
              >
                Clear actions
              </button>
            )}
            {canFind && (
              <button
                type="button"
                className="shell-link shell-reader-delete"
                onClick={findActions}
              >
                Find actions
              </button>
            )}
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
      {dueFor && (
        <div ref={duePop} className="shell-line-due-pop">
          <DuePopover
            label="Due"
            due={dueFor.due}
            today={new Date()}
            onPick={setDue}
            onClose={closeDue}
          />
        </div>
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
          {...(onJumped && { onJumped })}
          jumpTo={
            // Only once this note's own text is in the editor.
            jumpTo?.noteId === noteId && ed.note.id === noteId
              ? {
                  seq: jumpTo.seq,
                  ...(jumpTo.line !== undefined && { line: jumpTo.line }),
                  ...(jumpTo.lines && { lines: jumpTo.lines }),
                }
              : null
          }
          actions={actions}
          sent={sent}
          onToggleAction={toggleAction}
          onFlag={addAction}
          onAsOne={asOne}
          onEachLine={eachLine}
          onDue={(id: string, due: string | undefined, anchor: DOMRect) => {
            setDueFor({ id, anchor, ...(due !== undefined && { due }) });
          }}
          {...(lineActionRef && { lineActionRef })}
          onRemoveAction={removeAction}
          {...(removeActionRef && { removeActionRef })}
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
