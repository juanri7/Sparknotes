import { describe, expect, it } from "vitest";
import {
  EVENT_NAMES,
  EventEnvelopeSchema,
  EventRegistry,
  parseEvent,
  toEventChannel,
} from "./events.js";
import {
  parseEventLite,
  toEventChannel as liteToEventChannel,
} from "./lite.js";

const ULID = "01N8NVQRWG03W400K0YRW0PTWJ";

describe("events", () => {
  it("main.toggled carries whether the window is now visible", () => {
    expect(EventRegistry["main.toggled"].parse({ visible: true })).toEqual({
      visible: true,
    });
    expect(() => EventRegistry["main.toggled"].parse({})).toThrow();
  });

  it("registers exactly the 13 additive events", () => {
    expect([...EVENT_NAMES].sort()).toEqual(
      [
        "capture.summoned",
        "carryover.progress",
        "enrich.done",
        "enrich.progress",
        "hotkey.status",
        "main.toggled",
        "note.changed",
        "proposal.changed",
        "settings.changed",
        "update.applied",
        "update.available",
        "update.progress",
        "update.ready",
      ].sort(),
    );
  });

  it("the envelope accepts every registered event name", () => {
    // The enum used to be a hand-kept copy that lacked carryover.progress,
    // so parseEvent threw on it and the main window dropped the event.
    for (const name of EVENT_NAMES) {
      const env = { v: 1, name, at: new Date().toISOString(), payload: {} };
      expect(EventEnvelopeSchema.safeParse(env).success, name).toBe(true);
    }
  });

  it("parses a carryover.progress envelope", () => {
    const parsed = parseEvent({
      v: 1,
      name: "carryover.progress",
      at: new Date().toISOString(),
      payload: { phase: "notes", completed: 3, total: 10 },
    });
    expect(parsed.name).toBe("carryover.progress");
  });

  it("parses a note.changed envelope", () => {
    const parsed = parseEvent({
      v: 1,
      name: "note.changed",
      at: new Date().toISOString(),
      payload: { noteId: ULID, rev: 3, change: "updated" },
    });
    expect(parsed.name).toBe("note.changed");
    if (parsed.name === "note.changed") {
      expect(parsed.payload.change).toBe("updated");
    }
  });

  it("rejects an unknown event name", () => {
    expect(() =>
      parseEvent({
        v: 1,
        name: "note.deleted",
        at: new Date().toISOString(),
        payload: {},
      }),
    ).toThrow();
  });

  it("rejects a wrong envelope version", () => {
    expect(() =>
      parseEvent({
        v: 2,
        name: "note.changed",
        at: new Date().toISOString(),
        payload: {},
      }),
    ).toThrow();
  });

  it("enrich.progress carries a coalescing seq", () => {
    const payload = EventRegistry["enrich.progress"].parse({
      noteId: ULID,
      stage: "summarize",
      progress: 0.5,
      seq: 42,
    });
    expect(payload.seq).toBe(42);
    expect(
      EventRegistry["enrich.progress"].safeParse({
        noteId: ULID,
        stage: "s",
        progress: 1.5,
        seq: 1,
      }).success,
    ).toBe(false);
  });

  it("hotkey.status is additive-safe: conflicts list may be empty", () => {
    const payload = EventRegistry["hotkey.status"].parse({
      bindings: [],
      conflicts: [],
    });
    expect(payload.conflicts).toEqual([]);
  });
});

describe("toEventChannel", () => {
  // Tauri 2 rejects event names outside [A-Za-z0-9-/:_] (emit returns
  // IllegalEventName, listen rejects), so a dotted contract name never
  // reaches a window unless it is mapped at the boundary.
  const TAURI_EVENT_NAME = /^[A-Za-z0-9\-/:_]+$/;

  it("maps every contract event name onto a name Tauri accepts", () => {
    expect(EVENT_NAMES.length).toBeGreaterThan(0);
    for (const name of EVENT_NAMES) {
      expect(toEventChannel(name)).toMatch(TAURI_EVENT_NAME);
    }
  });

  it("keeps names distinct", () => {
    const channels = new Set(EVENT_NAMES.map(toEventChannel));
    expect(channels.size).toBe(EVENT_NAMES.length);
  });

  it("maps dots to colons", () => {
    expect(toEventChannel("note.changed")).toBe("note:changed");
  });

  it("agrees with lite toEventChannel for every event", () => {
    for (const name of EVENT_NAMES) {
      expect(liteToEventChannel(name)).toBe(toEventChannel(name));
    }
  });
});

describe("parseEventLite (@neutron/contracts/lite)", () => {
  it("accepts valid envelopes for every registered event", () => {
    const at = new Date().toISOString();
    for (const name of EVENT_NAMES) {
      const parsed = parseEventLite({ v: 1, name, at, payload: {} });
      expect(parsed.v).toBe(1);
      expect(parsed.name).toBe(name);
      expect(parsed.at).toBe(at);
      expect(parsed.payload).toEqual({});
    }
  });

  it("rejects malformed event envelopes", () => {
    const at = new Date().toISOString();
    const bad: unknown[] = [
      null,
      undefined,
      "note.changed",
      [],
      { v: 2, name: "note.changed", at, payload: {} },
      { v: "1", name: "note.changed", at, payload: {} },
      { v: 1, name: "", at, payload: {} },
      { v: 1, name: 123, at, payload: {} },
      { v: 1, name: "note.changed", at: "", payload: {} },
      { v: 1, name: "note.changed", payload: {} },
      { v: 1, name: "note.changed", at, payload: null },
      { v: 1, name: "note.changed", at, payload: "oops" },
      { v: 1, name: "note.changed", at, payload: [] },
    ];
    for (const raw of bad) {
      expect(() => parseEventLite(raw), JSON.stringify(raw)).toThrow(
        /malformed event envelope/,
      );
    }
  });
});
