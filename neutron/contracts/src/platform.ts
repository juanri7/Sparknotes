/**
 * AD-13: the single sanctioned way for UI code to learn about the OS.
 *
 * The host owns platform knowledge; the UI must never sniff
 * `navigator.platform`, `process.platform`, or user-agent strings. Call
 * `getPlatform(client)` once at startup, then branch on the returned
 * capability object (`platform.os`, `platform.modGlyphs`, …).
 *
 * The result is cached per client: `app.platform` is invoked at most once.
 */
import type { PlatformInfo } from "./commands.js";
import type { IpcClient } from "./client.js";

const cache = new WeakMap<IpcClient, Promise<PlatformInfo>>();

/**
 * Fetch the host-provided platform capability object (AD-13).
 * The promise is cached per client — concurrent callers share one invoke.
 */
export function getPlatform(client: IpcClient): Promise<PlatformInfo> {
  let pending = cache.get(client);
  if (pending === undefined) {
    const request = client
      .invokeCommand("app.platform", {})
      .catch((err: unknown) => {
        if (cache.get(client) === request) {
          cache.delete(client);
        }
        throw err;
      });
    cache.set(client, request);
    pending = request;
  }
  return pending;
}
