// @vitest-environment jsdom
/**
 * Regression tests for `useNoteEditor` (AUDIT-07):
 * - monotonic `loadSeqRef` cancellation across rapid A -> B -> C switches
 * - guarded `onNoteChanged` (skip same/older/in-flight rev, preserve in-flight typing & autosave timer)
 * - serialized `flush()` with mid-flight edit loop, sync `stateRef`, `Promise<boolean>` return,
 *   and isolated error handling so a failed Note A save never corrupts Note B
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { CommandError, type Note } from "@neutron/contracts";
import type { MainHost, NoteChanged } from "./host.js";
import {
  AUTOSAVE_DEBOUNCE_MS,
  useNoteEditor,
  type FlushError,
} from "./useNoteEditor.js";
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

interface EditorHostFake {
  host: MainHost;
  calls: { command: string; request: unknown }[];
  emitNote: (p: NoteChanged) => void;
  setHandler: (
    command: string,
    fn: (request: Record<string, unknown>) => unknown,
  ) => void;
  of: (command: string) => unknown[];
}

function makeEditorHost(initial: Note[] = []): EditorHostFake {
  const store = new Map(initial.map((n) => [n.id, { ...n }]));
  const calls: EditorHostFake["calls"] = [];
  const noteHandlers = new Set<(p: NoteChanged) => void>();
  const custom = new Map<
    string,
    (request: Record<string, unknown>) => unknown
  >();

  const defaultDispatch = (
    command: string,
    request: Record<string, unknown>,
  ): unknown => {
    if (command === "note.get") {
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
    if (command === "note.update") {
      const n = store.get(request.id as string);
      if (!n) {
        throw new CommandError({
          class: "not_found",
          resource: "note",
          id: request.id as string,
        });
      }
      if (request.rev !== n.rev) {
        throw new CommandError({
          class: "stale_proposal",
          expectedRev: request.rev as number,
          actualRev: n.rev,
        });
      }
      const saved: Note = {
        ...n,
        rev: n.rev + 1,
        title: (request.title as string | undefined) ?? n.title,
        body: request.body as string,
      };
      store.set(n.id, saved);
      return { ...saved };
    }
    throw new Error(`unexpected command ${command}`);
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
    calls,
    emitNote: (p: NoteChanged) => {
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

const NOTE_A = note(1, "Alpha", "body A");
const NOTE_B = note(2, "Beta", "body B");
const NOTE_C = note(3, "Gamma", "body C");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const flushMicrotasks = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

describe("AUDIT-07: useNoteEditor race conditions", () => {
  it("per-load cancellation prevents B's late note.get from overwriting C on rapid A -> B -> C switch", async () => {
    const fake = makeEditorHost([NOTE_A, NOTE_B, NOTE_C]);
    const cache = new Map<string, Note>();
    const pending = new Map<string, Deferred<Note>>();

    fake.setHandler("note.get", (req) => {
      const id = req.id as string;
      const d = deferred<Note>();
      pending.set(id, d);
      return d.promise;
    });

    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) =>
        useNoteEditor(
          fake.host,
          id,
          (k) => cache.get(k),
          (n) => {
            cache.set(n.id, n);
          },
        ),
      { initialProps: { id: NOTE_A.id } },
    );

    await flushMicrotasks();
    rerender({ id: NOTE_B.id });
    await flushMicrotasks();
    rerender({ id: NOTE_C.id });
    await flushMicrotasks();

    expect(pending.has(NOTE_A.id)).toBe(true);
    expect(pending.has(NOTE_B.id)).toBe(true);
    expect(pending.has(NOTE_C.id)).toBe(true);

    // Resolve C first: editor shows C.
    await act(async () => {
      pending.get(NOTE_C.id)?.resolve(NOTE_C);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.note?.id).toBe(NOTE_C.id);
    expect(result.current.title).toBe("Gamma");
    expect(result.current.loading).toBe(false);

    // Resolve B and A late: neither may overwrite C or corrupt cache.
    await act(async () => {
      pending.get(NOTE_B.id)?.resolve(NOTE_B);
      pending.get(NOTE_A.id)?.resolve(NOTE_A);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.note?.id).toBe(NOTE_C.id);
    expect(result.current.title).toBe("Gamma");
    expect(result.current.body).toBe("body C");
    expect(cache.has(NOTE_B.id)).toBe(false);
    expect(cache.has(NOTE_A.id)).toBe(false);
  });

  it("typing while onNoteChanged note.get is in flight is not wiped and keeps the autosave timer alive", async () => {
    const fake = makeEditorHost([NOTE_A]);
    const cache = new Map<string, Note>();

    const { result } = renderHook(() =>
      useNoteEditor(
        fake.host,
        NOTE_A.id,
        (k) => cache.get(k),
        (n) => {
          cache.set(n.id, n);
        },
      ),
    );
    await flushMicrotasks();
    expect(result.current.body).toBe("body A");

    // External update rev 2 with an in-flight note.get.
    const reload = deferred<Note>();
    fake.setHandler("note.get", () => reload.promise);
    fake.setHandler("note.update", (req) => {
      if (req.rev === 1) {
        throw new CommandError({
          class: "stale_proposal",
          expectedRev: 1,
          actualRev: 2,
        });
      }
      return {
        ...NOTE_A,
        rev: 3,
        title: req.title as string,
        body: req.body as string,
      };
    });

    await act(async () => {
      fake.emitNote({ noteId: NOTE_A.id, rev: 2, change: "updated" });
      await Promise.resolve();
    });
    expect(fake.of("note.get")).toHaveLength(2);

    // User types while onNoteChanged's note.get is still pending.
    act(() => {
      result.current.setBody("user typed mid-reload");
    });

    // External note.get resolves late with rev 2.
    await act(async () => {
      reload.resolve({ ...NOTE_A, rev: 2, body: "external overwrite" });
      await Promise.resolve();
      await Promise.resolve();
    });

    // User's draft must survive and stay dirty.
    expect(result.current.body).toBe("user typed mid-reload");
    expect(result.current.saveState).toBe("dirty");

    // The 800 ms autosave timer must still fire and persist the draft.
    await act(async () => {
      vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const updates = fake.of("note.update") as { rev: number; body: string }[];
    expect(updates.map((u) => u.rev)).toEqual([1, 2]);
    expect(updates[1]?.body).toBe("user typed mid-reload");
    expect(result.current.note?.rev).toBe(3);
    expect(result.current.body).toBe("user typed mid-reload");
    expect(result.current.saveState).toBe("clean");
  });

  it("a body save never sends an untouched title, so a title set elsewhere survives", async () => {
    const fake = makeEditorHost([{ ...NOTE_A, title: "" }]);
    const { result } = renderHook(() =>
      useNoteEditor(
        fake.host,
        NOTE_A.id,
        () => undefined,
        () => {},
      ),
    );
    await flushMicrotasks();
    // Another writer fills the title on the host while the user is mid-typing.
    fake.setHandler("note.update", (req) => {
      if (req.rev === 1) {
        throw new CommandError({
          class: "stale_proposal",
          expectedRev: 1,
          actualRev: 2,
        });
      }
      return {
        ...NOTE_A,
        rev: 3,
        title: (req.title as string | undefined) ?? "Title from elsewhere",
        body: req.body as string,
      };
    });
    act(() => {
      result.current.setBody("typing on");
    });
    await act(async () => {
      await result.current.flush();
    });
    const updates = fake.of("note.update") as Record<string, unknown>[];
    expect(updates).toHaveLength(2);
    expect(updates.every((u) => !("title" in u))).toBe(true);
    expect(result.current.title).toBe("Title from elsewhere");
    expect(result.current.body).toBe("typing on");
  });

  it("onNoteChanged skips same/older revs and revs from our own in-flight or just-completed save", async () => {
    const rev3 = { ...NOTE_A, rev: 3 };
    const fake = makeEditorHost([rev3]);
    const cache = new Map<string, Note>();

    const { result } = renderHook(() =>
      useNoteEditor(
        fake.host,
        rev3.id,
        (k) => cache.get(k),
        (n) => {
          cache.set(n.id, n);
        },
      ),
    );
    await flushMicrotasks();
    expect(fake.of("note.get")).toHaveLength(1);

    // Same and older revs: ignored completely.
    await act(async () => {
      fake.emitNote({ noteId: rev3.id, rev: 3, change: "updated" });
      fake.emitNote({ noteId: rev3.id, rev: 2, change: "updated" });
      await Promise.resolve();
    });
    expect(fake.of("note.get")).toHaveLength(1);

    // Start a save (rev 3 -> rev 4) and emit note.changed(rev 4) while in flight.
    const saveDeferred = deferred<Note>();
    fake.setHandler("note.update", () => saveDeferred.promise);

    act(() => {
      result.current.setBody("saving rev 4");
    });
    let flushPromise!: Promise<boolean>;
    act(() => {
      flushPromise = result.current.flush();
    });

    await act(async () => {
      fake.emitNote({ noteId: rev3.id, rev: 4, change: "updated" });
      await Promise.resolve();
    });
    expect(fake.of("note.get")).toHaveLength(1);

    // Finish the save and emit rev 4 again: still skipped.
    await act(async () => {
      saveDeferred.resolve({ ...rev3, rev: 4, body: "saving rev 4" });
      await flushPromise;
      fake.emitNote({ noteId: rev3.id, rev: 4, change: "updated" });
      await Promise.resolve();
    });
    expect(fake.of("note.get")).toHaveLength(1);

    // Genuine external update at rev 5: DOES reload.
    fake.setHandler("note.get", () => ({
      ...rev3,
      rev: 5,
      body: "external rev 5",
    }));
    await act(async () => {
      fake.emitNote({ noteId: rev3.id, rev: 5, change: "updated" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.of("note.get")).toHaveLength(2);
    expect(result.current.body).toBe("external rev 5");
    expect(result.current.note?.rev).toBe(5);
  });

  it("serializes concurrent flush() calls and loops to flush edits made while the first write is in flight", async () => {
    const fake = makeEditorHost([NOTE_A]);
    const cache = new Map<string, Note>();
    const saves: Deferred<Note>[] = [];

    fake.setHandler("note.update", () => {
      const d = deferred<Note>();
      saves.push(d);
      return d.promise;
    });

    const { result } = renderHook(() =>
      useNoteEditor(
        fake.host,
        NOTE_A.id,
        (k) => cache.get(k),
        (n) => {
          cache.set(n.id, n);
        },
      ),
    );
    await flushMicrotasks();

    act(() => {
      result.current.setBody("first edit");
    });

    let p1Resolved = false;
    let p2Resolved = false;
    let p1Result: boolean | undefined;
    let p2Result: boolean | undefined;

    let p1!: Promise<boolean>;
    let p2!: Promise<boolean>;
    act(() => {
      p1 = result.current.flush().then((ok) => {
        p1Resolved = true;
        p1Result = ok;
        return ok;
      });
      p2 = result.current.flush().then((ok) => {
        p2Resolved = true;
        p2Result = ok;
        return ok;
      });
    });

    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(p1Resolved).toBe(false);
    expect(p2Resolved).toBe(false);

    // Another edit lands while the first write is still in flight.
    act(() => {
      result.current.setBody("second edit");
    });

    // Finish first save: loop must immediately start second save before resolving callers.
    await act(async () => {
      saves[0]?.resolve({ ...NOTE_A, rev: 2, body: "first edit" });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saves).toHaveLength(2);
    expect(p1Resolved).toBe(false);
    expect(p2Resolved).toBe(false);

    // Finish second save: both concurrent callers resolve true with rev 3.
    await act(async () => {
      saves[1]?.resolve({ ...NOTE_A, rev: 3, body: "second edit" });
      await Promise.all([p1, p2]);
    });

    expect(p1Resolved).toBe(true);
    expect(p2Resolved).toBe(true);
    expect(p1Result).toBe(true);
    expect(p2Result).toBe(true);
    expect(fake.of("note.update")).toEqual([
      // The title is untouched, so it isn't sent.
      { id: NOTE_A.id, rev: 1, body: "first edit" },
      { id: NOTE_A.id, rev: 2, body: "second edit" },
    ]);
    expect(result.current.note?.rev).toBe(3);
    expect(result.current.saveState).toBe("clean");
  });

  it("updates stateRef synchronously in setTitle/setBody so an immediate flush before commit saves fresh text", async () => {
    const fake = makeEditorHost([NOTE_A]);
    const cache = new Map<string, Note>();

    const { result } = renderHook(() =>
      useNoteEditor(
        fake.host,
        NOTE_A.id,
        (k) => cache.get(k),
        (n) => {
          cache.set(n.id, n);
        },
      ),
    );
    await flushMicrotasks();

    // Call setTitle, setBody, and flush in the SAME synchronous turn before React re-renders.
    let ok = false;
    await act(async () => {
      result.current.setTitle("Immediate title");
      result.current.setBody("Immediate body");
      ok = await result.current.flush();
    });

    expect(ok).toBe(true);
    expect(fake.of("note.update")).toEqual([
      {
        id: NOTE_A.id,
        rev: 1,
        title: "Immediate title",
        body: "Immediate body",
      },
    ]);
  });

  it("failed Note A save does not corrupt Note B after switch, reports via onFlushError, and keeps Note A dirty when staying", async () => {
    const fake = makeEditorHost([NOTE_A, NOTE_B]);
    const cache = new Map<string, Note>();
    const onFlushError = vi.fn<(failure: FlushError) => void>();

    let failSave = true;
    const inflight = deferred<Note>();
    let useDeferred = false;

    fake.setHandler("note.update", (req) => {
      if (useDeferred) return inflight.promise;
      if (failSave) {
        throw new CommandError({
          class: "io_failed",
          op: "note.update",
          message: "disk full",
        });
      }
      return {
        ...NOTE_A,
        rev: (req.rev as number) + 1,
        title: req.title as string,
        body: req.body as string,
      };
    });

    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) =>
        useNoteEditor(
          fake.host,
          id,
          (k) => cache.get(k),
          (n) => {
            cache.set(n.id, n);
          },
          { onFlushError },
        ),
      { initialProps: { id: NOTE_A.id } },
    );
    await flushMicrotasks();

    // 1. Fail while staying on Note A: returns false, preserves draft & dirty for Retry.
    act(() => {
      result.current.setBody("unsaved draft A");
    });
    let firstFlush = true;
    await act(async () => {
      firstFlush = await result.current.flush();
    });
    expect(firstFlush).toBe(false);
    expect(result.current.saveState).toBe("error");
    expect(result.current.error).toContain("disk full");
    expect(result.current.body).toBe("unsaved draft A");

    // 2. Start a retry in flight, then switch to Note B while Note A's write rejects.
    useDeferred = true;
    act(() => {
      void result.current.flush();
    });
    rerender({ id: NOTE_B.id });
    await flushMicrotasks();

    await act(async () => {
      inflight.reject(
        new CommandError({
          class: "io_failed",
          op: "note.update",
          message: "still full",
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Note A's failure was reported via onFlushError, and Note B is completely clean.
    expect(onFlushError).toHaveBeenCalledTimes(1);
    expect(onFlushError).toHaveBeenCalledWith({
      noteId: NOTE_A.id,
      title: "Alpha",
      body: "unsaved draft A",
      error: "[io_failed] still full",
    });
    expect(result.current.note?.id).toBe(NOTE_B.id);
    expect(result.current.title).toBe("Beta");
    expect(result.current.body).toBe("body B");
    expect(result.current.saveState).toBe("clean");
    expect(result.current.error).toBeNull();

    // Flushing Note B must be a no-op (Note A's dirty flag did NOT leak onto B).
    const updatesBefore = fake.of("note.update").length;
    let bFlush = false;
    await act(async () => {
      bFlush = await result.current.flush();
    });
    expect(bFlush).toBe(true);
    expect(fake.of("note.update")).toHaveLength(updatesBefore);

    // 3. Recovery check: verify retry on Note A succeeds when host recovers.
    useDeferred = false;
    failSave = false;
    rerender({ id: NOTE_A.id });
    await flushMicrotasks();
    act(() => {
      result.current.setBody("recovered edit");
    });
    let retryOk = false;
    await act(async () => {
      retryOk = await result.current.flush();
    });
    expect(retryOk).toBe(true);
    expect(result.current.saveState).toBe("clean");
  });

  it("bails onNoteChanged reload if noteId switches while note.get is in flight", async () => {
    const fake = makeEditorHost([NOTE_A, NOTE_B]);
    const cache = new Map<string, Note>([[NOTE_B.id, NOTE_B]]);

    const { result, rerender } = renderHook(
      ({ id }: { id: string | null }) =>
        useNoteEditor(
          fake.host,
          id,
          (k) => cache.get(k),
          (n) => {
            cache.set(n.id, n);
          },
        ),
      { initialProps: { id: NOTE_A.id } },
    );
    await flushMicrotasks();

    const staleReload = deferred<Note>();
    fake.setHandler("note.get", () => staleReload.promise);

    await act(async () => {
      fake.emitNote({ noteId: NOTE_A.id, rev: 2, change: "updated" });
      await Promise.resolve();
    });

    // Switch to B while A's onNoteChanged note.get is still in flight.
    rerender({ id: NOTE_B.id });
    await flushMicrotasks();
    expect(result.current.note?.id).toBe(NOTE_B.id);

    // Late A response must NOT overwrite B.
    await act(async () => {
      staleReload.resolve({ ...NOTE_A, rev: 2, body: "late external A" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.note?.id).toBe(NOTE_B.id);
    expect(result.current.body).toBe("body B");
  });
});
