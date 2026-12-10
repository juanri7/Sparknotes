/**
 * Notes list data layer (task 11, slice 1).
 *
 * - Keyset pagination over `note.list` (cursor = opaque `nextCursor`).
 * - `note.count` backs the list header (FR-10 "count matches the store").
 * - `note.search` (FTS5) replaces the list while a query is active; the
 *   wire verb is first-page-only, so search shows the top 100 hits + total.
 * - Views are stateless beyond the view cache (`Map<id, Note>`): every
 *   `note.changed` event re-reads through the cache, and the list derives
 *   from it — there is no second copy of note state.
 *
 * The hook is framework-light: all host I/O lives here, components render.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Note } from "@neutron/contracts";
import type { NoteChanged } from "./host.js";
import { CommandError } from "@neutron/contracts/lite";
import type { MainHost } from "./host.js";

const PAGE_LIMIT = 100;
const SEARCH_DEBOUNCE_MS = 150;
const SEARCH_HYDRATE_CONCURRENCY = 8;
export const MAX_CACHE_ENTRIES = 500;

export interface NotesState {
  /** Ordered notes for the current view (list or search), newest first. */
  notes: Note[];
  /** Total from `note.count` — the header label. */
  total: number;
  /** Total hits for the active search (== total when no query). */
  resultTotal: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  /** The committed (debounced) search query. */
  query: string;
}

export interface NotesActions {
  // Property-style (not method shorthand): the actions are stable
  // `useCallback` closures with no `this`, so passing `notes.loadMore`
  // unbound is safe — and this keeps their identity stable for effect deps.
  setQuery: (q: string) => void;
  loadMore: () => void;
  refresh: () => void;
  /** Re-read one note after `note.changed`; returns it for selection sync. */
  refreshNote: (
    id: string,
    change?: NoteChanged["change"],
    rev?: number,
  ) => Promise<Note | null>;
  /** Drop one note after `note.changed` (deleted). */
  dropNote: (id: string) => void;
  /** Direct cache access for the editor (single source of truth). */
  getCached: (id: string) => Note | undefined;
  cacheNote: (note: Note) => void;
}

function errMessage(e: unknown): string {
  return e instanceof CommandError
    ? `[${e.error.class}]${e.error.message ? ` ${e.error.message}` : ""}`
    : e instanceof Error
      ? e.message
      : String(e);
}

function isNotFound(e: unknown): boolean {
  return (
    (e instanceof CommandError && e.error.class === "not_found") ||
    (e instanceof Error && e.message === "not_found")
  );
}

function compareDesc(a: Note, b: Note): number {
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

function mergeDesc(existing: Note[], incoming: Note[]): Note[] {
  const byId = new Map<string, Note>();
  for (const n of existing) byId.set(n.id, n);
  for (const n of incoming) {
    const prev = byId.get(n.id);
    if (!prev || n.rev >= prev.rev) byId.set(n.id, n);
  }
  return [...byId.values()].sort(compareDesc);
}

export function useNotes(host: MainHost): NotesState & NotesActions {
  const [notes, setNotes] = useState<Note[]>([]);
  const [total, setTotal] = useState(0);
  const [resultTotal, setResultTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQueryState] = useState("");

  // View cache: the only stored copy of note bodies in the view (bounded LRU).
  const cache = useRef(new Map<string, Note>());
  const notesRef = useRef<Note[]>([]);
  const droppedIds = useRef(new Set<string>());
  const cursor = useRef<string | undefined>(undefined);
  const queryRef = useRef("");
  const pendingQueryRef = useRef<string | null>(null);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seq = useRef(0);

  const updateNotes = useCallback(
    (nextOrFn: Note[] | ((prev: Note[]) => Note[])) => {
      const next =
        typeof nextOrFn === "function" ? nextOrFn(notesRef.current) : nextOrFn;
      notesRef.current = next;
      setNotes(next);
    },
    [],
  );

  const getCached = useCallback((id: string): Note | undefined => {
    const map = cache.current;
    const hit = map.get(id);
    if (hit !== undefined) {
      map.delete(id);
      map.set(id, hit);
    }
    return hit;
  }, []);

  const cacheNote = useCallback((note: Note) => {
    const map = cache.current;
    if (map.has(note.id)) {
      map.delete(note.id);
    }
    map.set(note.id, note);
    if (map.size > MAX_CACHE_ENTRIES) {
      const liveIds = new Set(notesRef.current.map((n) => n.id));
      for (const key of map.keys()) {
        if (map.size <= MAX_CACHE_ENTRIES) break;
        if (key === note.id || liveIds.has(key)) continue;
        map.delete(key);
      }
    }
  }, []);

  const loadPage = useCallback(
    async (
      q: string,
      after: string | undefined,
      append: boolean,
      quiet = false,
    ) => {
      const my = ++seq.current;
      if (!append && !quiet) setLoading(true);
      else if (append) setLoadingMore(true);
      setError(null);
      try {
        if (q === "") {
          if (!append) {
            const [page, { count }] = await Promise.all([
              host.invoke("note.list", { cursor: after, limit: PAGE_LIMIT }),
              host.invoke("note.count", {}),
            ]);
            if (my !== seq.current) return;
            const next = mergeDesc([], page.notes);
            droppedIds.current.clear();
            updateNotes(next);
            for (const n of next) {
              const existing = cache.current.get(n.id);
              if (!existing || n.rev >= existing.rev) cacheNote(n);
            }
            setHasMore(page.nextCursor !== undefined);
            cursor.current = page.nextCursor;
            setTotal(count);
            setResultTotal(count);
          } else {
            const page = await host.invoke("note.list", {
              cursor: after,
              limit: PAGE_LIMIT,
            });
            if (my !== seq.current) return;
            for (const n of page.notes) droppedIds.current.delete(n.id);
            const next = mergeDesc(notesRef.current, page.notes);
            updateNotes(next);
            for (const n of page.notes) {
              const existing = cache.current.get(n.id);
              if (!existing || n.rev >= existing.rev) cacheNote(n);
            }
            setHasMore(page.nextCursor !== undefined);
            cursor.current = page.nextCursor;
          }
        } else {
          const res = await host.invoke("note.search", {
            query: q,
            limit: PAGE_LIMIT,
          });
          if (my !== seq.current) return;
          // Search hits carry id/title/snippet — hydrate cache misses in
          // bounded concurrent batches, skipping stale/missing hits.
          const hydrated = new Map<string, Note>();
          const missingIds: string[] = [];
          const seenMissing = new Set<string>();
          for (const hit of res.results) {
            const cached = getCached(hit.id);
            if (cached) {
              hydrated.set(hit.id, cached);
            } else if (!seenMissing.has(hit.id)) {
              seenMissing.add(hit.id);
              missingIds.push(hit.id);
            }
          }

          let firstRealError: unknown = null;
          let hadRealError = false;
          let skipped = 0;

          for (
            let i = 0;
            i < missingIds.length;
            i += SEARCH_HYDRATE_CONCURRENCY
          ) {
            const batch = missingIds.slice(i, i + SEARCH_HYDRATE_CONCURRENCY);
            const settled = await Promise.allSettled(
              batch.map((id) => host.invoke("note.get", { id })),
            );
            if (my !== seq.current) return;
            for (const outcome of settled) {
              if (outcome.status === "fulfilled") {
                const n = outcome.value;
                cacheNote(n);
                hydrated.set(n.id, n);
              } else {
                skipped += 1;
                const reason: unknown = outcome.reason;
                if (!isNotFound(reason) && !hadRealError) {
                  hadRealError = true;
                  firstRealError = reason;
                }
              }
            }
          }

          const full: Note[] = [];
          const seen = new Set<string>();
          for (const hit of res.results) {
            if (seen.has(hit.id)) continue;
            const n = hydrated.get(hit.id);
            if (n) {
              seen.add(hit.id);
              droppedIds.current.delete(n.id);
              full.push(n);
            }
          }

          if (res.results.length > 0 && full.length === 0 && hadRealError) {
            throw firstRealError;
          }

          updateNotes(full);
          setResultTotal(Math.max(full.length, res.total - skipped));
          setHasMore(false);
          cursor.current = undefined;
        }
      } catch (e) {
        if (my === seq.current) setError(errMessage(e));
      } finally {
        if (my === seq.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [host, getCached, cacheNote, updateNotes],
  );

  // Initial load.
  useEffect(() => {
    void loadPage("", undefined, false);
  }, [loadPage]);

  // Cancel any pending debounced search and in-flight page loads on unmount.
  useEffect(() => {
    return () => {
      if (debounce.current) {
        clearTimeout(debounce.current);
        debounce.current = null;
      }
      seq.current += 1;
    };
  }, []);

  const setQuery = useCallback(
    (q: string) => {
      if (debounce.current) {
        clearTimeout(debounce.current);
        debounce.current = null;
      }
      pendingQueryRef.current = q;
      debounce.current = setTimeout(() => {
        debounce.current = null;
        const committed = pendingQueryRef.current ?? q;
        pendingQueryRef.current = null;
        queryRef.current = committed;
        setQueryState(committed);
        cursor.current = undefined;
        void loadPage(committed, undefined, false);
      }, SEARCH_DEBOUNCE_MS);
    },
    [loadPage],
  );

  const loadMore = useCallback(() => {
    if (queryRef.current !== "" || !hasMore || loadingMore) return;
    void loadPage("", cursor.current, true);
  }, [hasMore, loadingMore, loadPage]);

  const refresh = useCallback(() => {
    if (debounce.current) {
      clearTimeout(debounce.current);
      debounce.current = null;
    }
    if (pendingQueryRef.current !== null) {
      const committed = pendingQueryRef.current;
      pendingQueryRef.current = null;
      queryRef.current = committed;
      setQueryState(committed);
    }
    cursor.current = undefined;
    void loadPage(queryRef.current, undefined, false);
  }, [loadPage]);

  const refreshNote = useCallback(
    async (
      id: string,
      change?: NoteChanged["change"],
      rev?: number,
    ): Promise<Note | null> => {
      try {
        const cached = getCached(id);
        const canUseCache =
          change === "updated" &&
          rev !== undefined &&
          cached !== undefined &&
          cached.rev >= rev;
        const note = canUseCache
          ? cached
          : await host.invoke("note.get", { id });
        if (!canUseCache) {
          const existing = cache.current.get(note.id);
          if (!existing || note.rev >= existing.rev) cacheNote(note);
        }
        droppedIds.current.delete(note.id);

        const prevIndex = notesRef.current.findIndex((n) => n.id === id);
        const prevNote =
          prevIndex >= 0 ? notesRef.current[prevIndex] : undefined;
        const shouldRecount =
          change === "created" ||
          change === undefined ||
          (change === "updated" && !prevNote);

        if (queryRef.current !== "") {
          if (change === "updated" && prevNote) {
            const next = [...notesRef.current];
            next[prevIndex] = note;
            updateNotes(next);
            if (note.title !== prevNote.title || note.body !== prevNote.body) {
              void loadPage(queryRef.current, undefined, false, true);
            }
            return note;
          }
          void loadPage(queryRef.current, undefined, false, true);
          if (shouldRecount) {
            const { count } = await host.invoke("note.count", {});
            setTotal(count);
          }
          return note;
        }

        updateNotes((prev) => {
          const i = prev.findIndex((n) => n.id === id);
          if (i === -1) {
            // Created elsewhere (e.g. capture): insert in host list order
            // (id DESC — ULID ids are time-ordered, so a fresh note sorts
            // first).
            const next = [...prev, note];
            next.sort(compareDesc);
            return next;
          }
          const next = [...prev];
          next[i] = note;
          return next;
        });
        if (shouldRecount) {
          const { count } = await host.invoke("note.count", {});
          setTotal(count);
          setResultTotal(count);
        }
        return note;
      } catch {
        return null;
      }
    },
    [host, getCached, cacheNote, updateNotes, loadPage],
  );

  const dropNote = useCallback(
    (id: string) => {
      cache.current.delete(id);
      const wasInList = notesRef.current.some((n) => n.id === id);
      const alreadyDropped = droppedIds.current.has(id);
      droppedIds.current.add(id);
      if (wasInList) {
        updateNotes((prev) => prev.filter((n) => n.id !== id));
        setResultTotal((t) => Math.max(0, t - 1));
      }
      if (!alreadyDropped) {
        setTotal((t) => Math.max(0, t - 1));
      }
    },
    [updateNotes],
  );

  // `note.changed` → re-read through the cache (FR-10). Views stay
  // stateless: the event only mutates the cache + derived list.
  useEffect(() => {
    return host.onNoteChanged((payload: NoteChanged) => {
      if (payload.change === "deleted") {
        dropNote(payload.noteId);
      } else {
        void refreshNote(payload.noteId, payload.change, payload.rev);
      }
    });
  }, [host, dropNote, refreshNote]);

  return {
    notes,
    total,
    resultTotal: query === "" ? total : resultTotal,
    hasMore,
    loading,
    loadingMore,
    error,
    query,
    setQuery,
    loadMore,
    refresh,
    refreshNote,
    dropNote,
    getCached,
    cacheNote,
  };
}
