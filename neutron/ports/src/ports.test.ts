/**
 * Runs every port contract suite against the in-memory fakes (task 7.1).
 * Real host adapters must pass these same suites (see the Rust generic
 * test fns in `host/tauri/src-tauri/src/suites.rs`, run via `cargo test`
 * on a machine with the Rust toolchain).
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryClock,
  InMemoryHotkeyService,
  InMemoryHttpClient,
  InMemoryLegacySource,
  InMemoryNoteRepo,
  InMemorySecretStore,
  InMemoryTrayService,
  InMemoryUpdater,
  InMemoryWindowHost,
} from "./fakes.js";
import type { NoteRecord } from "./ports.js";
import {
  suiteClock,
  suiteHotkeyService,
  suiteHttpClient,
  suiteLegacySource,
  suiteNoteRepo,
  suiteSecretStore,
  suiteTrayService,
  suiteUpdater,
  suiteWindowHost,
} from "./suites.js";

suiteNoteRepo("InMemoryNoteRepo", () => new InMemoryNoteRepo());
suiteSecretStore("InMemorySecretStore", () => new InMemorySecretStore());
suiteHttpClient("InMemoryHttpClient", () => new InMemoryHttpClient());
suiteHotkeyService("InMemoryHotkeyService", () => new InMemoryHotkeyService());
suiteTrayService("InMemoryTrayService", () => new InMemoryTrayService());
suiteWindowHost("InMemoryWindowHost", () => new InMemoryWindowHost());
suiteLegacySource("InMemoryLegacySource", () => new InMemoryLegacySource());
suiteUpdater("InMemoryUpdater", () => new InMemoryUpdater());
suiteClock("InMemoryClock", () => new InMemoryClock());

describe("InMemoryNoteRepo isolation and keyset pagination (AUDIT-33)", () => {
  it("deep-clones records including nested meta so caller mutations never alias stored state", async () => {
    const repo = new InMemoryNoteRepo();
    type ExtendedNote = NoteRecord & { meta: { nested: string[] } };
    const input: ExtendedNote = {
      id: "01J00000000000000000000001",
      rev: 1,
      body: "hello",
      meta: { nested: ["a"] },
    };

    const saved = await repo.save(input);
    expect(saved.ok).toBe(true);
    // Mutate both the caller input and the returned save value.
    input.meta.nested.push("from-input");
    if (saved.ok) {
      (saved.value as ExtendedNote).meta.nested.push("from-saved");
    }

    const loaded = await repo.load(input.id);
    expect(loaded.ok).toBe(true);
    if (loaded.ok && loaded.value !== null) {
      expect((loaded.value as ExtendedNote).meta.nested).toEqual(["a"]);
      (loaded.value as ExtendedNote).meta.nested.push("from-loaded");
    }

    const reloaded = await repo.load(input.id);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok && reloaded.value !== null) {
      expect((reloaded.value as ExtendedNote).meta.nested).toEqual(["a"]);
    }
  });

  it("uses keyset cursors (id < cursor) so deleting the cursor note never restarts from page 1", async () => {
    const repo = new InMemoryNoteRepo();
    for (const id of [
      "01J00000000000000000000001",
      "01J00000000000000000000002",
      "01J00000000000000000000003",
      "01J00000000000000000000004",
      "01J00000000000000000000005",
    ]) {
      await repo.save({ id, rev: 1, body: `body-${id}` });
    }

    const page1 = await repo.list(undefined, 2);
    expect(page1.ok).toBe(true);
    if (!page1.ok) throw new Error("expected ok");
    expect(page1.value.notes.map((n) => n.id)).toEqual([
      "01J00000000000000000000005",
      "01J00000000000000000000004",
    ]);
    expect(page1.value.nextCursor).toBe("01J00000000000000000000004");

    // Delete the cursor note before requesting page 2.
    await repo.delete("01J00000000000000000000004");

    const page2 = await repo.list(page1.value.nextCursor, 2);
    expect(page2.ok).toBe(true);
    if (!page2.ok) throw new Error("expected ok");
    expect(page2.value.notes.map((n) => n.id)).toEqual([
      "01J00000000000000000000003",
      "01J00000000000000000000002",
    ]);
    expect(page2.value.nextCursor).toBe("01J00000000000000000000002");

    const page3 = await repo.list(page2.value.nextCursor, 2);
    expect(page3.ok).toBe(true);
    if (!page3.ok) throw new Error("expected ok");
    expect(page3.value.notes.map((n) => n.id)).toEqual([
      "01J00000000000000000000001",
    ]);
    expect(page3.value.nextCursor).toBeUndefined();
  });
});
