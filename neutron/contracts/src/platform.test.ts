import { describe, expect, it, vi } from "vitest";
import type { PlatformInfo } from "./commands.js";
import { getPlatform } from "./platform.js";
import type { IpcClient } from "./client.js";

function makeClient(platform: PlatformInfo): {
  client: IpcClient;
  invoke: ReturnType<typeof vi.fn>;
} {
  const invoke = vi.fn(() => Promise.resolve(platform));
  const client = {
    invokeCommand: (command: string) => {
      expect(command).toBe("app.platform");
      return invoke();
    },
  } as unknown as IpcClient;
  return { client, invoke };
}

const PLATFORM: PlatformInfo = {
  os: "macos",
  arch: "aarch64",
  appVersion: "0.1.0-test",
  modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
  trayName: "Menu Bar Extra",
  credentialStoreName: "Keychain",
  windowControlsSide: "left",
  hasMacHotkeyOnboarding: true,
};

describe("getPlatform (AD-13)", () => {
  it("returns the host-provided capability object", async () => {
    const { client } = makeClient(PLATFORM);
    await expect(getPlatform(client)).resolves.toEqual(PLATFORM);
  });

  it("invokes app.platform at most once per client", async () => {
    const { client, invoke } = makeClient(PLATFORM);
    const [a, b] = await Promise.all([
      getPlatform(client),
      getPlatform(client),
    ]);
    expect(a).toBe(b);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("does not share the cache across clients", async () => {
    const first = makeClient(PLATFORM);
    const second = makeClient({ ...PLATFORM, os: "windows" });
    await getPlatform(first.client);
    await getPlatform(second.client);
    expect(first.invoke).toHaveBeenCalledTimes(1);
    expect(second.invoke).toHaveBeenCalledTimes(1);
  });

  it("evicts rejected promises from the cache so transient IPC failures can recover (AUDIT-33)", async () => {
    let calls = 0;
    const invoke = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("transient ipc failure"));
      }
      return Promise.resolve(PLATFORM);
    });
    const client = {
      invokeCommand: (command: string) => {
        expect(command).toBe("app.platform");
        return invoke();
      },
    } as unknown as IpcClient;

    await expect(getPlatform(client)).rejects.toThrow("transient ipc failure");
    await expect(getPlatform(client)).resolves.toEqual(PLATFORM);
    // Subsequent call hits the cache after recovery.
    await expect(getPlatform(client)).resolves.toEqual(PLATFORM);
    expect(invoke).toHaveBeenCalledTimes(2);
  });
});
