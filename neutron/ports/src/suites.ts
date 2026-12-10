/**
 * Generic contract test suites for the ports (AD-2, task 7.1).
 *
 * Each suite is a function taking a factory for the port under test and
 * registering a vitest `describe` block. Every adapter — and every
 * in-memory fake — must pass its port's suite. The suites encode the
 * *semantic* contract (round-trips, error classes, idempotency), not just
 * the TypeScript shape.
 *
 * Suites import only @neutron/contracts and the port interfaces (AD-2).
 */
import { describe, expect, it } from "vitest";
import type {
  Clock,
  HotkeyService,
  HttpClient,
  LegacySource,
  NoteRecord,
  NoteRepo,
  SecretStore,
  TrayService,
  Updater,
  WindowHost,
} from "./ports.js";

// ---------------------------------------------------------------------------
// NoteRepo
// ---------------------------------------------------------------------------

export function suiteNoteRepo(name: string, make: () => NoteRepo): void {
  describe(`NoteRepo contract: ${name}`, () => {
    it("round-trips save -> load", async () => {
      const repo = make();
      const note: NoteRecord = { id: "note-1", rev: 1, body: "hello" };
      const saved = await repo.save(note);
      expect(saved.ok).toBe(true);
      const loaded = await repo.load("note-1");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.value).not.toBeNull();
        expect(loaded.value?.body).toBe("hello");
      }
    });

    it("load of an unknown id returns ok null (not an error)", async () => {
      const repo = make();
      const loaded = await repo.load("no-such-note");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.value).toBeNull();
    });

    it("saving the same id twice keeps the latest body", async () => {
      const repo = make();
      await repo.save({ id: "note-2", rev: 1, body: "first" });
      await repo.save({ id: "note-2", rev: 2, body: "second" });
      const loaded = await repo.load("note-2");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.value?.body).toBe("second");
    });

    it("rejects a save with an empty id", async () => {
      const repo = make();
      const saved = await repo.save({ id: "", rev: 1, body: "x" });
      expect(saved.ok).toBe(false);
    });

    it("instances are isolated from each other", async () => {
      const a = make();
      const b = make();
      await a.save({ id: "note-3", rev: 1, body: "a" });
      const loaded = await b.load("note-3");
      expect(loaded.ok).toBe(true);
      if (loaded.ok) expect(loaded.value).toBeNull();
    });
  });
}

// ---------------------------------------------------------------------------
// SecretStore
// ---------------------------------------------------------------------------

export function suiteSecretStore(name: string, make: () => SecretStore): void {
  describe(`SecretStore contract: ${name}`, () => {
    it("round-trips set -> get", async () => {
      const store = make();
      const set = await store.set("svc", "acct", "s3cr3t");
      expect(set.ok).toBe(true);
      const got = await store.get("svc", "acct");
      expect(got.ok).toBe(true);
      if (got.ok) expect(got.value).toBe("s3cr3t");
    });

    it("get of a missing entry returns ok null (not an error)", async () => {
      const store = make();
      const got = await store.get("svc", "nobody");
      expect(got.ok).toBe(true);
      if (got.ok) expect(got.value).toBeNull();
    });

    it("set overwrites an existing entry", async () => {
      const store = make();
      await store.set("svc", "acct", "old");
      await store.set("svc", "acct", "new");
      const got = await store.get("svc", "acct");
      if (got.ok) expect(got.value).toBe("new");
    });

    it("delete removes the entry", async () => {
      const store = make();
      await store.set("svc", "acct", "s3cr3t");
      const deleted = await store.delete("svc", "acct");
      expect(deleted.ok).toBe(true);
      const got = await store.get("svc", "acct");
      if (got.ok) expect(got.value).toBeNull();
    });

    it("delete of a missing entry still succeeds (idempotent)", async () => {
      const store = make();
      const deleted = await store.delete("svc", "ghost");
      expect(deleted.ok).toBe(true);
    });

    it("entries are namespaced by (service, account)", async () => {
      const store = make();
      await store.set("svc-a", "acct", "one");
      await store.set("svc-b", "acct", "two");
      const got = await store.get("svc-a", "acct");
      if (got.ok) expect(got.value).toBe("one");
    });
  });
}

// ---------------------------------------------------------------------------
// HttpClient
// ---------------------------------------------------------------------------

export function suiteHttpClient(name: string, make: () => HttpClient): void {
  describe(`HttpClient contract: ${name}`, () => {
    it("post resolves with a result", async () => {
      const client = make();
      const res = await client.post("https://example.com/v1", { a: 1 });
      expect(typeof res.ok).toBe("boolean");
    });
  });
}

// ---------------------------------------------------------------------------
// HotkeyService
// ---------------------------------------------------------------------------

export function suiteHotkeyService(
  name: string,
  make: () => HotkeyService,
): void {
  describe(`HotkeyService contract: ${name}`, () => {
    it("register -> unregister -> register again succeeds", async () => {
      const svc = make();
      expect((await svc.register("F2", () => {})).ok).toBe(true);
      expect((await svc.unregister("F2")).ok).toBe(true);
      expect((await svc.register("F2", () => {})).ok).toBe(true);
    });

    it("double register without unregister returns hotkey_taken", async () => {
      const svc = make();
      await svc.register("F2", () => {});
      const second = await svc.register("F2", () => {});
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.error.class).toBe("hotkey_taken");
        if (second.error.class === "hotkey_taken") {
          expect(second.error.binding).toBe("F2");
        }
      }
    });

    it("unregister of an unknown accelerator still succeeds", async () => {
      const svc = make();
      expect((await svc.unregister("F24")).ok).toBe(true);
    });
  });
}

// ---------------------------------------------------------------------------
// TrayService
// ---------------------------------------------------------------------------

export function suiteTrayService(name: string, make: () => TrayService): void {
  describe(`TrayService contract: ${name}`, () => {
    it("setTooltip resolves", async () => {
      const svc = make();
      await expect(svc.setTooltip("Spark")).resolves.toBeUndefined();
    });
  });
}

// ---------------------------------------------------------------------------
// WindowHost
// ---------------------------------------------------------------------------

export function suiteWindowHost(name: string, make: () => WindowHost): void {
  describe(`WindowHost contract: ${name}`, () => {
    it("show/hide capture resolves", async () => {
      const host = make();
      await expect(host.show("capture")).resolves.toBeUndefined();
      await expect(host.hide("capture")).resolves.toBeUndefined();
    });

    it("show/hide main resolves", async () => {
      const host = make();
      await expect(host.show("main")).resolves.toBeUndefined();
      await expect(host.hide("main")).resolves.toBeUndefined();
    });
  });
}

// ---------------------------------------------------------------------------
// LegacySource
// ---------------------------------------------------------------------------

export function suiteLegacySource(
  name: string,
  make: () => LegacySource,
): void {
  describe(`LegacySource contract: ${name}`, () => {
    it("listNoteIds returns an array of strings", async () => {
      const src = make();
      const res = await src.listNoteIds();
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(Array.isArray(res.value)).toBe(true);
        expect(res.value.every((id) => typeof id === "string")).toBe(true);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Updater
// ---------------------------------------------------------------------------

export function suiteUpdater(name: string, make: () => Updater): void {
  describe(`Updater contract: ${name}`, () => {
    it("check returns an availability flag", async () => {
      const updater = make();
      const res = await updater.check();
      expect(res.ok).toBe(true);
      if (res.ok) expect(typeof res.value.available).toBe("boolean");
    });
  });
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

export function suiteClock(name: string, make: () => Clock): void {
  describe(`Clock contract: ${name}`, () => {
    it("nowIso returns a UTC ISO-8601 string", () => {
      const clock = make();
      const iso = clock.nowIso();
      expect(typeof iso).toBe("string");
      expect(iso.endsWith("Z")).toBe(true);
      expect(Number.isNaN(Date.parse(iso))).toBe(false);
    });

    it("is non-decreasing across calls", () => {
      const clock = make();
      const a = clock.nowIso();
      const b = clock.nowIso();
      expect(Date.parse(b) >= Date.parse(a)).toBe(true);
    });
  });
}
