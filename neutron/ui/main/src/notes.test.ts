// @vitest-environment jsdom
/**
 * Regression tests for `useNotes` (AUDIT-22):
 * - bounded concurrent search hydration + tolerating `not_found` hits + surfacing total failure
 * - parallel initial `note.list` + `note.count`, no `note.count` on `loadMore`
 * - `refreshNote` + `loadMore` deduplication & strictly descending id order
 * - `dropNote` guarding `resultTotal` for non-matching notes and duplicate drops
 * - 1-IPC autosave cache hit (no redundant `note.get`/`note.count`) & quiet search updates
 * - `setQuery` keeping `queryRef` stable before debounce, committing on `refresh()`, cleaning timer on unmount
 * - bounded LRU cache (`MAX_CACHE_ENTRIES`) preserving recency & live `notes[]`
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { CommandError, type Note } from "@neutron/contracts";
import type { MainHost, NoteChanged } from "./host.js";
import { MAX_CACHE_ENTRIES, useNotes } from "./notes.js";
import { note } from "./shell/testHost.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface NotesHostFake {
  host: MainHost;
  store: Map<string, Note>;
  calls: { command: string; request: unknown }[];
  emitNote: (p: NoteChanged) => void;
  setHandler: (
    command: string,
    fn: (request: Record<string, unknown>) => unknown,
  ) => void;
  of: (command: string) => unknown[];
}

function makeNotesHost(initial: Note[] = []): NotesHostFake {
  const store = new Map(initial.map((n) => [n.id, { ...n }]));
  const calls: NotesHostFake["calls"] = [];
  const noteHandlers = new Set<(p: NoteChanged) => void>();
  const custom = new Map<
    string,
    (request: Record<string, unknown>) => unknown
  >();

  const defaultDispatch = (
    command: string,
    request: Record<string, unknown>,
  ): unknown => {
    switch (command) {
      case "note.list":
        return {
          notes: [...store.values()].sort((a, b) =>
            a.id < b.id ? 1 : a.id > b.id ? -1 : 0,
          ),
        };
      case "note.count":
        return { count: store.size };
      case "note.search": {
        const q = (request.query as string).toLowerCase();
        const hits = [...store.values()]
          .filter((n) => `${n.title}\n${n.body}`.toLowerCase().includes(q))
          .sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
        return {
          results: hits.map((n) => ({
            id: n.id,
            title: n.title,
            snippet: n.body.slice(0, 40),
            updatedAt: n.updatedAt,
          })),
          total: hits.length,
        };
      }
      case "note.get": {
        const n = store.get(request.id as string);
        if (!n) {
          throw new CommandError({
            class: "not_found",
            resource: "note",
            id: request.id as string,
          });
        }
        return { ...n };
      }
      default:
        throw new Error(`unexpected command ${command}`);
    }
  };

  const host = {
    invoke: vi.fn((command: string, request: Record<string, unknown>) => {
      calls.push({ command, request });
      const fn = custom.get(command);
      if (fn) {
        return Promise.resolve().then(() => fn(request));
      }
      return Promise.resolve().then(() => defaultDispatch(command, request));
    }),
    onNoteChanged: (h: (p: NoteChanged) => void) => {
      noteHandlers.add(h);
      return () => {
        noteHandlers.delete(h);
      };
    },
    onUpdateEvent: () => () => {},
  } as unknown as MainHost;

  return {
    host,
    store,
    calls,
    emitNote: (p) => {
      noteHandlers.forEach((h) => {
        h(p);
      });
    },
    setHandler: (command, fn) => {
      custom.set(command, fn);
    },
    of: (command) =>
      calls.filter((c) => c.command === command).map((c) => c.request),
  };
}

const flushMicrotasks = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("AUDIT-22: useNotes", () => {
  it("hydrates search misses concurrently in bounded batches of 8 and skips not_found hits without aborting", async () => {
    // 12 notes in search results, none in initial page (empty initial list).
    const hits = Array.from({ length: 12 }, (_, i) =>
      note(i + 1, `Match ${String(i + 1)}`, "searchable"),
    );
    const missingId = note(99, "Gone", "deleted").id;
    const fake = makeNotesHost([]);

    fake.setHandler("note.search", () => ({
      results: [
        ...hits.slice(0, 4).map((n) => ({
          id: n.id,
          title: n.title,
          snippet: n.body,
          updatedAt: n.updatedAt,
        })),
        {
          id: missingId,
          title: "Gone",
          snippet: "deleted",
          updatedAt: "2026-09-30T00:00:00.000Z",
        },
        ...hits.slice(4).map((n) => ({
          id: n.id,
          title: n.title,
          snippet: n.body,
          updatedAt: n.updatedAt,
        })),
      ],
      total: 13,
    }));

    let inFlight = 0;
    let peakConcurrency = 0;
    const byId = new Map(hits.map((n) => [n.id, n]));
    const gates = new Map<string, Deferred<Note>>();

    fake.setHandler("note.get", (req) => {
      const id = req.id as string;
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);
      const d = deferred<Note>();
      gates.set(id, d);
      return d.promise.finally(() => {
        inFlight -= 1;
      });
    });

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    act(() => {
      result.current.setQuery("searchable");
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // First batch of 8 should all be in flight concurrently, and capped at 8.
    expect(gates.size).toBe(8);
    expect(peakConcurrency).toBe(8);

    // Resolve batch 1: 7 fulfill, 1 rejects with not_found.
    await act(async () => {
      for (const [id, d] of gates) {
        if (id === missingId) {
          d.reject(
            new CommandError({ class: "not_found", resource: "note", id }),
          );
        } else {
          const found = byId.get(id);
          if (found) d.resolve(found);
        }
      }
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    // Batch 2 (remaining 5) should now be in flight.
    expect(gates.size).toBe(13);
    expect(peakConcurrency).toBe(8);

    await act(async () => {
      for (const [id, d] of gates) {
        const found = byId.get(id);
        if (found) d.resolve(found);
      }
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(result.current.error).toBeNull();
    expect(result.current.notes.map((n) => n.id)).toEqual(
      hits.map((n) => n.id),
    );
    expect(result.current.resultTotal).toBe(12);
  });

  it("surfaces an error when every search hit fails with a real (non-not_found) error", async () => {
    const n1 = note(1, "One", "needle");
    const n2 = note(2, "Two", "needle");
    const fake = makeNotesHost([]);

    fake.setHandler("note.search", () => ({
      results: [n1, n2].map((n) => ({
        id: n.id,
        title: n.title,
        snippet: n.body,
        updatedAt: n.updatedAt,
      })),
      total: 2,
    }));
    fake.setHandler("note.get", () => {
      throw new CommandError({
        class: "io_failed",
        op: "note.get",
        message: "sqlite busy",
      });
    });

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    act(() => {
      result.current.setQuery("needle");
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });

    expect(result.current.error).toBe("[io_failed] sqlite busy");
  });

  it("runs initial note.list and note.count in parallel, and skips note.count on loadMore", async () => {
    const n1 = note(1, "One", "a");
    const n2 = note(2, "Two", "b");
    const fake = makeNotesHost([n1, n2]);
    const listGate = deferred<{ notes: Note[]; nextCursor?: string }>();
    const countGate = deferred<{ count: number }>();

    let listCalls = 0;
    fake.setHandler("note.list", () => {
      listCalls += 1;
      if (listCalls === 1) return listGate.promise;
      return { notes: [n1] };
    });
    fake.setHandler("note.count", () => countGate.promise);

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    // Both note.list and note.count fired concurrently before either resolved.
    expect(fake.of("note.list")).toHaveLength(1);
    expect(fake.of("note.count")).toHaveLength(1);

    await act(async () => {
      listGate.resolve({ notes: [n2], nextCursor: "cursor-1" });
      countGate.resolve({ count: 2 });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(result.current.hasMore).toBe(true);
    expect(result.current.total).toBe(2);

    // loadMore must NOT call note.count again.
    act(() => {
      result.current.loadMore();
    });
    await flushMicrotasks();

    expect(fake.of("note.list")).toHaveLength(2);
    expect(fake.of("note.count")).toHaveLength(1);
    expect(result.current.notes.map((n) => n.id)).toEqual([n2.id, n1.id]);
  });

  it("deduplicates IDs and maintains strictly descending order across refreshNote + loadMore", async () => {
    const n10 = note(10, "Ten", "body");
    const n9 = note(9, "Nine", "body");
    const n7 = note(7, "Seven", "body");
    const n6Old = note(6, "Six", "old body", { rev: 1 });
    const n6New = note(6, "Six", "updated body", { rev: 3 });
    const n5 = note(5, "Five", "body");

    const fake = makeNotesHost([n10, n9, n7, n6New, n5]);
    let pageCall = 0;
    fake.setHandler("note.list", () => {
      pageCall += 1;
      if (pageCall === 1) {
        return { notes: [n10, n9], nextCursor: "page-2" };
      }
      // Page 2 includes n6 (older rev) plus n7 and n5.
      return { notes: [n7, n6Old, n5] };
    });

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();
    expect(result.current.notes.map((n) => n.id)).toEqual([n10.id, n9.id]);

    // An older note from page 2 updates before loadMore runs.
    await act(async () => {
      await result.current.refreshNote(n6New.id, "updated", n6New.rev);
    });
    expect(result.current.notes.map((n) => n.id)).toEqual([
      n10.id,
      n9.id,
      n6New.id,
    ]);

    // loadMore brings in page 2 containing n6 again: zero duplicates, strictly descending, newer rev kept.
    act(() => {
      result.current.loadMore();
    });
    await flushMicrotasks();

    const ids = result.current.notes.map((n) => n.id);
    expect(ids).toEqual([n10.id, n9.id, n7.id, n6New.id, n5.id]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(result.current.notes.find((n) => n.id === n6New.id)?.rev).toBe(3);
  });

  it("dropNote does not corrupt resultTotal for non-matching notes and guards duplicate drops", async () => {
    const a1 = note(1, "Alpha 1", "alpha match");
    const a2 = note(2, "Alpha 2", "alpha match");
    const b1 = note(3, "Beta 1", "other");
    const b2 = note(4, "Beta 2", "other");
    const fake = makeNotesHost([a1, a2, b1, b2]);

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();
    expect(result.current.total).toBe(4);

    act(() => {
      result.current.setQuery("alpha");
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(result.current.notes).toHaveLength(2);
    expect(result.current.resultTotal).toBe(2);

    // Deleting a non-matching note decrements total but MUST NOT decrement resultTotal.
    act(() => {
      fake.emitNote({ noteId: b1.id, rev: 1, change: "deleted" });
    });
    expect(result.current.total).toBe(3);
    expect(result.current.resultTotal).toBe(2);

    // Duplicate delete event for the same note must not double-decrement total.
    act(() => {
      fake.emitNote({ noteId: b1.id, rev: 1, change: "deleted" });
    });
    expect(result.current.total).toBe(3);
    expect(result.current.resultTotal).toBe(2);

    // Deleting a matching note decrements both resultTotal and total.
    act(() => {
      fake.emitNote({ noteId: a1.id, rev: 1, change: "deleted" });
    });
    expect(result.current.notes.map((n) => n.id)).toEqual([a2.id]);
    expect(result.current.total).toBe(2);
    expect(result.current.resultTotal).toBe(1);
  });

  it("uses cached rev on autosave updated events (0 note.get / 0 note.count) and refreshes active search quietly without loading flash", async () => {
    const n1 = note(1, "Alpha", "alpha body", { rev: 1 });
    const n2 = note(2, "Beta", "beta body", { rev: 1 });
    const fake = makeNotesHost([n1, n2]);

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    const getsBefore = fake.of("note.get").length;
    const countsBefore = fake.of("note.count").length;

    // Editor saves rev 2 and caches it before note.changed arrives.
    const savedV2: Note = { ...n1, rev: 2, body: "alpha edited" };
    fake.store.set(n1.id, savedV2);
    await act(async () => {
      result.current.cacheNote(savedV2);
      fake.emitNote({ noteId: n1.id, rev: 2, change: "updated" });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });

    expect(fake.of("note.get")).toHaveLength(getsBefore);
    expect(fake.of("note.count")).toHaveLength(countsBefore);
    expect(result.current.notes.find((n) => n.id === n1.id)?.body).toBe(
      "alpha edited",
    );

    // Activate search "alpha".
    act(() => {
      result.current.setQuery("alpha");
    });
    await act(async () => {
      vi.advanceTimersByTime(150);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(result.current.notes.map((n) => n.id)).toEqual([n1.id]);

    // Same-text cached update (e.g. tags/meta only) during active search: 0 note.get, 0 note.search, 0 note.count, loading stays false.
    const searchesBefore = fake.of("note.search").length;
    const savedV3: Note = { ...savedV2, rev: 3, tags: ["urgent"] };
    fake.store.set(n1.id, savedV3);
    await act(async () => {
      result.current.cacheNote(savedV3);
      fake.emitNote({ noteId: n1.id, rev: 3, change: "updated" });
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(fake.of("note.search")).toHaveLength(searchesBefore);
    expect(fake.of("note.get")).toHaveLength(getsBefore);
    expect(fake.of("note.count")).toHaveLength(countsBefore);
    expect(result.current.loading).toBe(false);
    expect(result.current.notes[0]?.tags).toEqual(["urgent"]);

    // Text-changed update during active search: quietly refreshes search without flashing loading = true.
    const searchGate = deferred<{ results: unknown[]; total: number }>();
    fake.setHandler("note.search", () => searchGate.promise);
    const savedV4: Note = { ...savedV3, rev: 4, body: "alpha edited again" };
    fake.store.set(n1.id, savedV4);
    await act(async () => {
      result.current.cacheNote(savedV4);
      fake.emitNote({ noteId: n1.id, rev: 4, change: "updated" });
      await Promise.resolve();
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.notes[0]?.body).toBe("alpha edited again");

    await act(async () => {
      searchGate.resolve({
        results: [
          {
            id: n1.id,
            title: savedV4.title,
            snippet: savedV4.body,
            updatedAt: savedV4.updatedAt,
          },
        ],
        total: 1,
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(result.current.loading).toBe(false);
  });

  it("keeps queryRef uncommitted during debounce, commits on refresh(), and clears pending timer on unmount", async () => {
    const n1 = note(1, "Alpha", "alpha body");
    const n2 = note(2, "Beta", "beta body");
    const fake = makeNotesHost([n1, n2]);

    const { result, unmount } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    // Start debounced query, then trigger note.changed BEFORE 150 ms commits.
    act(() => {
      result.current.setQuery("alpha");
    });
    const updatedN2 = { ...n2, rev: 2, body: "beta updated" };
    fake.store.set(n2.id, updatedN2);
    await act(async () => {
      result.current.cacheNote(updatedN2);
      fake.emitNote({ noteId: n2.id, rev: 2, change: "updated" });
      await Promise.resolve();
    });
    // Because queryRef was NOT mutated early, no premature note.search ran!
    expect(fake.of("note.search")).toHaveLength(0);

    // Unmount before debounce fires: timer is cleared so note.search never fires.
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(fake.of("note.search")).toHaveLength(0);

    // Second mount: refresh() commits the pending query immediately and cancels the debounce timer.
    const second = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    act(() => {
      second.result.current.setQuery("alpha");
      second.result.current.refresh();
    });
    await flushMicrotasks();

    expect(second.result.current.query).toBe("alpha");
    expect(fake.of("note.search")).toHaveLength(1);

    // Advancing past the 150 ms debounce must NOT trigger a second search.
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(fake.of("note.search")).toHaveLength(1);
  });

  it("caps the view cache at MAX_CACHE_ENTRIES using LRU eviction while protecting live notes", async () => {
    const live1 = note(1, "Live 1", "stays");
    const live2 = note(2, "Live 2", "stays");
    const fake = makeNotesHost([live1, live2]);

    const { result } = renderHook(() => useNotes(fake.host));
    await flushMicrotasks();

    // Insert MAX_CACHE_ENTRIES extra notes, touching one early note to verify LRU (not FIFO).
    const earlyEvicted = note(10, "Evicted", "old");
    const earlyTouched = note(11, "Touched", "kept");

    act(() => {
      result.current.cacheNote(earlyEvicted);
      result.current.cacheNote(earlyTouched);
      for (let i = 12; i < 12 + MAX_CACHE_ENTRIES - 5; i += 1) {
        result.current.cacheNote(note(i, `N${String(i)}`, "body"));
      }
      // Refresh recency of earlyTouched before exceeding the cap.
      expect(result.current.getCached(earlyTouched.id)?.id).toBe(
        earlyTouched.id,
      );
      for (let i = 1000; i < 1050; i += 1) {
        result.current.cacheNote(note(i, `Extra ${String(i)}`, "body"));
      }
    });

    // Live notes in notes[] and the recently touched note survived; oldest untouched note was evicted.
    expect(result.current.getCached(live1.id)?.id).toBe(live1.id);
    expect(result.current.getCached(live2.id)?.id).toBe(live2.id);
    expect(result.current.getCached(earlyTouched.id)?.id).toBe(earlyTouched.id);
    expect(result.current.getCached(earlyEvicted.id)).toBeUndefined();

    // Count total surviving cached entries across all inserted ids: strictly <= MAX_CACHE_ENTRIES.
    let cachedCount = 0;
    for (const id of [
      live1.id,
      live2.id,
      earlyEvicted.id,
      earlyTouched.id,
      ...Array.from(
        { length: MAX_CACHE_ENTRIES - 5 },
        (_, idx) => note(12 + idx, "", "").id,
      ),
      ...Array.from({ length: 50 }, (_, idx) => note(1000 + idx, "", "").id),
    ]) {
      if (result.current.getCached(id) !== undefined) cachedCount += 1;
    }
    expect(cachedCount).toBeLessThanOrEqual(MAX_CACHE_ENTRIES);
  });
});
