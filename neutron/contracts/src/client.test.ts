import { describe, expect, it, vi } from "vitest";
import { createIpcClient, CommandError, type InvokeFn } from "./client.js";
import { envelop, IPC_VERSION } from "./envelope.js";
import {
  CommandError as LiteCommandError,
  createLiteIpcClient,
  envelop as liteEnvelop,
  getPlatform as liteGetPlatform,
  IPC_VERSION as LITE_IPC_VERSION,
  makeSecret as liteMakeSecret,
  toHandlerName as liteToHandlerName,
} from "./lite.js";
import { CommandRegistry, toHandlerName } from "./commands.js";

const ULID = "01N8NVQRWG03W400K0YRW0PTWJ";
const NOW = new Date().toISOString();

function noteValue() {
  return {
    id: ULID,
    rev: 1,
    title: "t",
    body: "b",
    tags: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

describe("createIpcClient", () => {
  it("sends the versioned envelope and returns the unwrapped value", async () => {
    let capturedArgs: Record<string, unknown> | undefined;
    const invoke = vi.fn(
      (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
        capturedArgs = args;
        return Promise.resolve({ ok: true, value: noteValue() });
      },
    ) as InvokeFn;
    const client = createIpcClient(invoke);
    const note = await client.invokeCommand("note.get", { id: ULID });
    expect(note.id).toBe(ULID);
    expect(invoke).toHaveBeenCalledWith("note.get", envelop({ id: ULID }));
    expect(capturedArgs?.["v"]).toBe(IPC_VERSION);
  });

  it("throws CommandError carrying the typed NeutronError on ok:false", async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({
        ok: false,
        error: { class: "not_found", resource: "note", id: ULID },
      }),
    );
    const client = createIpcClient(invoke as InvokeFn);
    const err = await client
      .invokeCommand("note.get", { id: ULID })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandError);
    expect((err as CommandError).error.class).toBe("not_found");
  });

  it("validates responses in dev mode and rejects malformed ones", async () => {
    // Host returns a value missing required fields.
    const invoke = vi.fn(() =>
      Promise.resolve({ ok: true, value: { id: ULID } }),
    );
    const dev = createIpcClient(invoke as InvokeFn, {
      validateResponses: true,
    });
    await expect(dev.invokeCommand("note.get", { id: ULID })).rejects.toThrow();

    // Same malformed response passes through untouched in prod mode
    // (zero validation overhead — only the ok discriminant is checked).
    const prod = createIpcClient(invoke as InvokeFn);
    const value = await prod.invokeCommand("note.get", { id: ULID });
    expect((value as { id: string }).id).toBe(ULID);
  });

  it("rejects a response that is not a Result at all, even in prod mode", async () => {
    const invoke = vi.fn(() => Promise.resolve("garbage"));
    const client = createIpcClient(invoke as InvokeFn);
    await expect(
      client.invokeCommand("note.get", { id: ULID }),
    ).rejects.toThrow(/malformed response/);
  });

  it("dev validation also catches malformed errors", async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({ ok: false, error: { class: "bogus" } }),
    );
    const dev = createIpcClient(invoke as InvokeFn, {
      validateResponses: true,
    });
    await expect(dev.invokeCommand("note.get", { id: ULID })).rejects.toThrow();
  });

  it("tightens non-validating discriminant checks in prod mode (AUDIT-19)", async () => {
    const malformed: unknown[] = [
      null,
      undefined,
      "garbage",
      42,
      [],
      {},
      { ok: "true", value: noteValue() },
      { ok: "false", value: noteValue() },
      { ok: "false", error: { class: "not_found", resource: "note" } },
      { ok: 1, value: noteValue() },
      { ok: 0, error: { class: "not_found" } },
      { ok: true },
      { ok: false },
      { ok: false, error: undefined },
      { ok: false, error: null },
      { ok: false, error: "not_found" },
      { ok: false, error: [] },
      { ok: false, error: {} },
      { ok: false, error: { class: 404 } },
      { ok: false, error: { class: "" } },
    ];
    for (const payload of malformed) {
      const client = createIpcClient(() => Promise.resolve(payload as never));
      await expect(
        client.invokeCommand("note.get", { id: ULID }),
        JSON.stringify(payload),
      ).rejects.toThrow(/malformed response/);
    }
  });
});

describe("createLiteIpcClient (@neutron/contracts/lite)", () => {
  it("shares the exact CommandError class identity with client.ts", () => {
    expect(LiteCommandError).toBe(CommandError);
  });

  it("sends versioned envelopes, unwraps ok values, and throws CommandError", async () => {
    const invoke = vi.fn(() =>
      Promise.resolve({ ok: true, value: noteValue() }),
    );
    const client = createLiteIpcClient(invoke as InvokeFn);
    const note = await client.invokeCommand("note.get", { id: ULID });
    expect(note.id).toBe(ULID);
    expect(invoke).toHaveBeenCalledWith("note.get", liteEnvelop({ id: ULID }));
    expect(LITE_IPC_VERSION).toBe(IPC_VERSION);
    expect(liteToHandlerName("note.get")).toBe(toHandlerName("note.get"));

    const errClient = createLiteIpcClient(() =>
      Promise.resolve({
        ok: false,
        error: { class: "not_found", resource: "note", id: ULID },
      } as never),
    );
    const thrown = await errClient
      .invokeCommand("note.get", { id: ULID })
      .catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(CommandError);
    expect(thrown).toBeInstanceOf(LiteCommandError);
  });

  it("rejects malformed responses without Zod", async () => {
    for (const payload of [
      { ok: "yes", value: noteValue() },
      { ok: true },
      { ok: false, error: null },
      { ok: false, error: { class: 123 } },
    ]) {
      const client = createLiteIpcClient(() =>
        Promise.resolve(payload as never),
      );
      await expect(
        client.invokeCommand("note.get", { id: ULID }),
      ).rejects.toThrow(/malformed response/);
    }
  });

  it("supports an optional async validateResult hook for dev mode", async () => {
    const client = createLiteIpcClient(
      () => Promise.resolve({ ok: true, value: { id: ULID } } as never),
      {
        validateResult: (command, raw) => {
          const entry: { readonly result: { parse(data: unknown): unknown } } =
            CommandRegistry[command];
          return Promise.resolve(entry.result.parse(raw) as never);
        },
      },
    );
    await expect(
      client.invokeCommand("note.get", { id: ULID }),
    ).rejects.toThrow();
  });

  it("provides zero-Zod makeSecret and cached getPlatform helpers", async () => {
    expect(liteMakeSecret("sk-123")).toBe("sk-123");
    expect(() => liteMakeSecret("")).toThrow();

    const platform = {
      os: "macos" as const,
      arch: "aarch64" as const,
      appVersion: "0.1.0",
      modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
      trayName: "Neutron",
      credentialStoreName: "Keychain",
      windowControlsSide: "left" as const,
      hasMacHotkeyOnboarding: true,
    };
    const invoke = vi.fn(() => Promise.resolve({ ok: true, value: platform }));
    const client = createLiteIpcClient(invoke as InvokeFn);
    const [p1, p2] = await Promise.all([
      liteGetPlatform(client),
      liteGetPlatform(client),
    ]);
    expect(p1).toEqual(platform);
    expect(p2).toEqual(platform);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
