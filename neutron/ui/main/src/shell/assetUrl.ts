/**
 * Cross-platform URL resolver for `neutron-asset://<ULID>` image references
 * stored in Markdown note bodies (Wave 2B / Rich Input Phase 1).
 *
 * Canonical Markdown always stores `neutron-asset://<ULID>` so notes stay
 * portable across OSes and export/import. At render time, Tauri v2 maps custom
 * URI schemes differently per webview engine:
 * - macOS / Linux (WebKit):  `neutron-asset://localhost/<ULID>`
 * - Windows (WebView2):      `http://neutron-asset.localhost/<ULID>`
 *                            (or `https://` if `use_https_scheme` is enabled)
 *
 * When running inside Tauri, delegates to `window.__TAURI_INTERNALS__.convertFileSrc`
 * (no `@tauri-apps/*` import required, preserving AD-2). Outside Tauri (tests),
 * maps deterministically from `platformOs`.
 */
import type { PlatformInfo } from "@neutron/contracts";
import { NEUTRON_ASSET_SCHEME } from "@neutron/core";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const PROTOCOL_NAME = "neutron-asset";

interface TauriInternalsLike {
  convertFileSrc?: (filePath: string, protocol?: string) => string;
}

/** Extract a strictly validated 26-char ULID from `neutron-asset://<ULID>`. */
export function parseNeutronAssetId(canonicalUrl: string): string | null {
  if (!canonicalUrl.startsWith(NEUTRON_ASSET_SCHEME)) return null;
  const id = canonicalUrl.slice(NEUTRON_ASSET_SCHEME.length);
  return ULID_RE.test(id) ? id : null;
}

/**
 * Convert a canonical `neutron-asset://<ULID>` URL into the webview-loadable
 * URL for the active platform. Returns `""` for invalid/untrusted URLs.
 */
export function resolveAssetUrl(
  canonicalUrl: string,
  platformOs: PlatformInfo["os"],
): string {
  const id = parseNeutronAssetId(canonicalUrl);
  if (id === null) return "";

  if (typeof window !== "undefined") {
    const internals = (
      window as Window & { __TAURI_INTERNALS__?: TauriInternalsLike }
    ).__TAURI_INTERNALS__;
    if (typeof internals?.convertFileSrc === "function") {
      return internals.convertFileSrc(id, PROTOCOL_NAME);
    }
  }

  return platformOs === "windows"
    ? `http://${PROTOCOL_NAME}.localhost/${id}`
    : `${PROTOCOL_NAME}://localhost/${id}`;
}
