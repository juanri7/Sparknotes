/** Drift guards for `capture-transport.ts` (task 10, FR-7). */
import { describe, expect, it } from "vitest";
import {
  COMMAND_NAMES,
  EVENT_NAMES,
  CaptureSummonedPayload,
  CommandError,
  IPC_VERSION,
  createIpcClient,
  envelop,
  toEventChannel,
  toHandlerName,
} from "@neutron/contracts";
import {
  captureEnvelop,
  captureToEventChannel,
  captureToHandlerName,
  createCaptureInvoke,
  summonOf,
} from "./capture-transport.js";

describe("capture transport mirrors", () => {
  it("matches toHandlerName for every command", () => {
    expect(COMMAND_NAMES.length).toBeGreaterThan(0);
    for (const name of COMMAND_NAMES) {
      expect(captureToHandlerName(name)).toBe(toHandlerName(name));
    }
  });

  it("matches toEventChannel for every event", () => {
    for (const name of EVENT_NAMES) {
      expect(captureToEventChannel(name)).toBe(toEventChannel(name));
    }
  });

  it("matches the envelope shape and version", () => {
    expect(captureEnvelop({ body: "x" })).toEqual(envelop({ body: "x" }));
    expect(captureEnvelop(undefined)).toEqual(envelop(undefined));
    // The pinned `v: 1` literal must track the contract's wire version.
    expect(IPC_VERSION).toBe(1);
  });

  it("summonOf agrees with the CaptureSummonedPayload schema", () => {
    const cases: Array<{ payload: Record<string, unknown>; valid: boolean }> = [
      { payload: { source: "hotkey" }, valid: true },
      { payload: { source: "tray", seq: 1 }, valid: true },
      { payload: { source: "main", seq: 42 }, valid: true },
      { payload: { source: "bogus" }, valid: false },
      { payload: { source: undefined }, valid: false },
      { payload: { source: null }, valid: false },
      { payload: { source: "hotkey", seq: 0 }, valid: false },
      { payload: { source: "hotkey", seq: 1.5 }, valid: false },
      { payload: { source: "hotkey", seq: "3" }, valid: false },
    ];
    for (const { payload, valid } of cases) {
      const envelope = {
        v: 1,
        name: "capture.summoned",
        at: "2026-09-30T00:00:00.000Z",
        payload,
      };
      expect(CaptureSummonedPayload.safeParse(payload).success).toBe(valid);
      expect(summonOf(envelope)).toEqual(
        valid ? { source: payload["source"], seq: payload["seq"] } : null,
      );
    }
  });

  it("summonOf rejects malformed envelopes", () => {
    expect(summonOf(null)).toBeNull();
    expect(summonOf("capture.summoned")).toBeNull();
    expect(summonOf({ name: "note.changed", payload: {} })).toBeNull();
    expect(summonOf({ name: "capture.summoned", payload: null })).toBeNull();
    expect(
      summonOf({
        name: "capture.summoned",
        payload: { source: "hotkey", seq: 7 },
      }),
    ).toEqual({ source: "hotkey", seq: 7 });
  });
});

/**
 * The host answers `{ ok: false, error }` instead of rejecting. The capture
 * view only treats a rejected invoke as a failed save, so a transport that
 * dropped the result made a disk-full `capture.save` look like success: the
 * draft was cleared and the window played the exit (data loss).
 */
describe("createCaptureInvoke", () => {
  const NOTE = { id: "01N8NVQRWG03W400K0YRW0PTWJ", rev: 1, body: "hello" };
  const SAVED = { note: NOTE, captureNumber: 143 };

  function rawInvoke(reply: unknown) {
    const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    const raw = (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      return Promise.resolve(reply);
    };
    return { raw, calls };
  }

  it("sends the handler name and envelope, and returns the ok payload", async () => {
    const { raw, calls } = rawInvoke({ ok: true, value: SAVED });
    const invoke = createCaptureInvoke(raw);
    const saved = await invoke("capture.save", { body: "hello" });
    // The view reads the lifetime number for the moment's serial.
    expect(saved).toEqual(SAVED);
    expect(calls).toEqual([
      { cmd: "capture_save", args: { args: envelop({ body: "hello" }) } },
    ]);
  });

  it("rejects when the host answers { ok: false }, like the typed client", async () => {
    const failure = {
      ok: false,
      error: { class: "io_failed", op: "store.save", message: "disk full" },
    };
    const invoke = createCaptureInvoke(rawInvoke(failure).raw);
    const thrown: unknown = await invoke("capture.save", { body: "x" }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(thrown).toBeInstanceOf(Error);

    // Drift guard: same message the contract's CommandError gives the view.
    const typed: unknown = await createIpcClient(() =>
      Promise.resolve(failure as never),
    )
      .invokeCommand("capture.save", { body: "x" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(typed).toBeInstanceOf(CommandError);
    expect((thrown as Error).message).toBe((typed as Error).message);
    expect((thrown as Error).message).toBe("[io_failed] disk full");
  });

  it("rejects a malformed response instead of resolving it", async () => {
    for (const reply of [undefined, null, "ok", 7, {}]) {
      const invoke = createCaptureInvoke(rawInvoke(reply).raw);
      await expect(invoke("capture.save", { body: "x" })).rejects.toThrow(
        "malformed response",
      );
    }
  });
});
