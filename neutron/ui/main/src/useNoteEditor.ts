/**
 * Note editing with durable autosave, as a hook (S3, FR-11, AD-9).
 *
 * - Every keystroke updates local state at once (zero loss: the DOM is the
 *   source of truth between saves).
 * - A save is scheduled 800 ms after the last keystroke, inside the one
 *   second durability window, so a force-quit keeps everything older than ~1 s.
 * - Blur, hide (`visibilitychange`) and switching notes flush immediately:
 *   leaving never waits for the debounce.
 * - `note.update` is rev-checked. On `stale_proposal` the host says what the
 *   note's rev actually is (`actualRev`; `expectedRev` echoes the rev we
 *   sent), so the save retries once with it and keeps the user's text. A
 *   second failure surfaces and the text stays on screen.
 * - The view cache (`getCached`/`cacheNote`) is the single copy of note
 *   bodies; a clean editor reloads on `note.changed`, a dirty one keeps its
 *   draft and lets the stale-rev retry settle the conflict.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CommandError, type Note } from "@neutron/contracts/lite";
import type { MainHost } from "./host.js";

export const AUTOSAVE_DEBOUNCE_MS = 800;

export type SaveState = "clean" | "dirty" | "saving" | "error";

export interface FlushError {
  noteId: string;
  title: string;
  body: string;
  error: string;
}

export interface NoteEditorOptions {
  /** Called when a note's save fails while switching away from it. */
  onFlushError?: (failure: FlushError) => void;
}

export interface NoteEditor {
  /** The last saved copy of the note (null: nothing selected or still loading). */
  note: Note | null;
  title: string;
  body: string;
  setTitle: (value: string) => void;
  setBody: (value: string) => void;
  saveState: SaveState;
  error: string | null;
  loading: boolean;
  /** Save now if there is anything unsaved. Also the Retry after a failed save. */
  flush: () => Promise<boolean>;
}

function isStale(e: unknown): e is CommandError {
  return e instanceof CommandError && e.error.class === "stale_proposal";
}

function describe(e: unknown): string {
  return e instanceof CommandError
    ? `[${e.error.class}]${e.error.message ? ` ${e.error.message}` : ""}`
    : e instanceof Error
      ? e.message
      : String(e);
}

export function useNoteEditor(
  host: MainHost,
  noteId: string | null,
  getCached: (id: string) => Note | undefined,
  cacheNote: (note: Note) => void,
  options?: NoteEditorOptions,
): NoteEditor {
  const [note, setNote] = useState<Note | null>(null);
  const [title, setTitleState] = useState("");
  const [body, setBodyState] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("clean");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const dirty = useRef<boolean>(false);
  // Monotonic edit counter: lets saves and external reloads detect keystrokes
  // that landed while an async host call was in flight.
  const editSeq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateRef = useRef<{ title: string; body: string; note: Note | null }>({
    title: "",
    body: "",
    note: null,
  });
  const loadSeqRef = useRef(0);
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const inFlightSaveRef = useRef<{
    noteId: string;
    expectedRev: number;
  } | null>(null);
  const lastSavedRef = useRef<{ noteId: string; rev: number } | null>(null);
  const lastFailureRef = useRef<FlushError | null>(null);

  const getCachedRef = useRef(getCached);
  getCachedRef.current = getCached;
  const cacheNoteRef = useRef(cacheNote);
  cacheNoteRef.current = cacheNote;
  const onFlushErrorRef = useRef(options?.onFlushError);
  onFlushErrorRef.current = options?.onFlushError;

  const clearTimer = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const flush = useCallback((): Promise<boolean> => {
    if (inFlightRef.current) return inFlightRef.current;
    if (!stateRef.current.note || !dirty.current) {
      return Promise.resolve(true);
    }

    let run: Promise<boolean> | null = null;
    run = (async (): Promise<boolean> => {
      let ok = true;
      try {
        while (stateRef.current.note && dirty.current) {
          const { title: t, body: b, note: n } = stateRef.current;
          clearTimer();
          dirty.current = false;
          const seqAtStart = editSeq.current;
          setSaveState("saving");
          setError(null);
          const attempt = async (rev: number): Promise<Note> => {
            inFlightSaveRef.current = { noteId: n.id, expectedRev: rev + 1 };
            // An untouched title is left out, so a title set elsewhere in
            // the meantime isn't overwritten by the draft's stale copy.
            return host.invoke("note.update", {
              id: n.id,
              rev,
              ...(t !== n.title && { title: t }),
              body: b,
            });
          };
          try {
            let saved: Note;
            try {
              saved = await attempt(n.rev);
            } catch (e) {
              if (!isStale(e)) throw e;
              // Someone else bumped the rev: retry once with the rev the host
              // reports, keeping the user's pending text. A second stale
              // failure surfaces and keeps the content on screen.
              saved = await attempt(
                e.error.class === "stale_proposal" ? e.error.actualRev : n.rev,
              );
            }
            lastSavedRef.current = { noteId: saved.id, rev: saved.rev };
            lastFailureRef.current = null;
            cacheNoteRef.current(saved);
            const cur = stateRef.current;
            if (cur.note && cur.note.id === saved.id) {
              // Still untouched: show the title the host kept.
              const title = cur.title === n.title ? saved.title : cur.title;
              stateRef.current = { ...cur, note: saved, title };
              setNote(saved);
              setTitleState(title);
              // A keystroke that landed mid-save bumps editSeq past the
              // snapshot: stay "dirty" so the loop persists it next.
              setSaveState(editSeq.current === seqAtStart ? "clean" : "dirty");
            }
          } catch (e) {
            ok = false;
            const message = describe(e);
            const failure: FlushError = {
              noteId: n.id,
              title: t,
              body: b,
              error: message,
            };
            if (stateRef.current.note?.id === n.id) {
              lastFailureRef.current = failure;
              dirty.current = true;
              setSaveState("error");
              setError(message);
            } else {
              lastFailureRef.current = null;
              onFlushErrorRef.current?.(failure);
            }
            break;
          } finally {
            inFlightSaveRef.current = null;
          }
        }
        return ok;
      } finally {
        if (inFlightRef.current === run) inFlightRef.current = null;
      }
    })();

    inFlightRef.current = run;
    return run;
  }, [host]);

  const scheduleSave = useCallback(() => {
    dirty.current = true;
    editSeq.current += 1;
    setSaveState("dirty");
    clearTimer();
    timer.current = setTimeout(() => {
      void flush();
    }, AUTOSAVE_DEBOUNCE_MS);
  }, [flush]);

  // Blur / hide flushes immediately: switching apps never waits out the
  // debounce. Quit or kill is covered by the 800 ms autosave.
  useEffect(() => {
    const onBlur = () => {
      void flush();
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") void flush();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [flush]);

  // Load the selected note. A pending dirty save for the previous note is
  // flushed first so switching notes never drops keystrokes.
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    const isCancelled = () => seq !== loadSeqRef.current;
    setLoading(true);
    setError(null);
    void (async () => {
      const flushed = await flush();
      if (isCancelled()) return;
      if (!flushed) {
        if (stateRef.current.note?.id === noteId) {
          setLoading(false);
          return;
        }
        const failure = lastFailureRef.current;
        lastFailureRef.current = null;
        if (failure) onFlushErrorRef.current?.(failure);
        clearTimer();
        dirty.current = false;
        setSaveState("clean");
        setError(null);
      }
      if (!noteId) {
        clearTimer();
        dirty.current = false;
        stateRef.current = { note: null, title: "", body: "" };
        setNote(null);
        setTitleState("");
        setBodyState("");
        setSaveState("clean");
        setLoading(false);
        return;
      }
      try {
        const cached = getCachedRef.current(noteId);
        const fresh = cached ?? (await host.invoke("note.get", { id: noteId }));
        if (isCancelled()) return;
        if (!cached) cacheNoteRef.current(fresh);
        clearTimer();
        dirty.current = false;
        stateRef.current = {
          note: fresh,
          title: fresh.title,
          body: fresh.body,
        };
        setNote(fresh);
        setTitleState(fresh.title);
        setBodyState(fresh.body);
        setSaveState("clean");
      } catch (e) {
        if (!isCancelled()) {
          setError(e instanceof Error ? e.message : String(e));
          setSaveState("error");
        }
      } finally {
        if (!isCancelled()) setLoading(false);
      }
    })();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [noteId, host, flush]);

  // External updates (`note.changed`, e.g. capture saved over this note): a
  // clean editor reloads the fresh content; a dirty editor keeps the user's
  // draft and the stale-revision retry settles the conflict.
  useEffect(() => {
    if (!noteId) return;
    let live = true;
    const stop = host.onNoteChanged((p) => {
      if (p.noteId !== noteId || p.change === "deleted") return;
      if (dirty.current) return;
      const curNote = stateRef.current.note;
      if (curNote && curNote.id === noteId && p.rev <= curNote.rev) return;
      const inFlight = inFlightSaveRef.current;
      if (
        inFlight &&
        inFlight.noteId === noteId &&
        p.rev <= inFlight.expectedRev
      ) {
        return;
      }
      const lastSaved = lastSavedRef.current;
      if (lastSaved && lastSaved.noteId === noteId && p.rev <= lastSaved.rev) {
        return;
      }
      const seqBefore = editSeq.current;
      void (async () => {
        try {
          const fresh = await host.invoke("note.get", { id: noteId });
          const current = stateRef.current.note;
          if (
            !live ||
            dirty.current ||
            editSeq.current !== seqBefore ||
            !current ||
            current.id !== noteId ||
            inFlightSaveRef.current?.noteId === noteId ||
            fresh.rev <= current.rev
          ) {
            return;
          }
          cacheNoteRef.current(fresh);
          clearTimer();
          stateRef.current = {
            note: fresh,
            title: fresh.title,
            body: fresh.body,
          };
          setNote(fresh);
          setTitleState(fresh.title);
          setBodyState(fresh.body);
          setSaveState("clean");
        } catch {
          // Keep the current content; the list still shows the update.
        }
      })();
    });
    return () => {
      live = false;
      stop();
    };
  }, [host, noteId]);

  // Unmount (window teardown): best-effort final flush.
  useEffect(() => {
    return () => {
      clearTimer();
      if (stateRef.current.note && dirty.current) void flush();
    };
  }, [flush]);

  const setTitle = useCallback(
    (v: string) => {
      stateRef.current = { ...stateRef.current, title: v };
      setTitleState(v);
      scheduleSave();
    },
    [scheduleSave],
  );
  const setBody = useCallback(
    (v: string) => {
      stateRef.current = { ...stateRef.current, body: v };
      setBodyState(v);
      scheduleSave();
    },
    [scheduleSave],
  );

  return {
    note,
    title,
    body,
    setTitle,
    setBody,
    saveState,
    error,
    loading,
    flush,
  };
}
