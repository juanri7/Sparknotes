// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseNeutronAssetId, resolveAssetUrl } from "./assetUrl.js";

const ID = "01J00000000000000000000001";

afterEach(() => {
  delete (window as Window & { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe("parseNeutronAssetId", () => {
  it("extracts valid ULIDs and rejects traversal or unknown schemes", () => {
    expect(parseNeutronAssetId(`neutron-asset://${ID}`)).toBe(ID);
    expect(parseNeutronAssetId("neutron-asset://../etc/passwd")).toBeNull();
    expect(parseNeutronAssetId("neutron-asset://short")).toBeNull();
    expect(parseNeutronAssetId(`https://example.com/${ID}`)).toBeNull();
    expect(parseNeutronAssetId("javascript:alert(1)")).toBeNull();
  });
});

describe("resolveAssetUrl", () => {
  it("maps canonical URLs to platform-specific Tauri v2 custom protocol URLs", () => {
    expect(resolveAssetUrl(`neutron-asset://${ID}`, "windows")).toBe(
      `http://neutron-asset.localhost/${ID}`,
    );
    expect(resolveAssetUrl(`neutron-asset://${ID}`, "macos")).toBe(
      `neutron-asset://localhost/${ID}`,
    );
  });

  it("delegates to __TAURI_INTERNALS__.convertFileSrc when present in Tauri webviews", () => {
    const convertFileSrc = vi.fn(
      (path: string, protocol?: string) =>
        `https://${protocol ?? "asset"}.localhost/${path}`,
    );
    (
      window as Window & {
        __TAURI_INTERNALS__?: { convertFileSrc: typeof convertFileSrc };
      }
    ).__TAURI_INTERNALS__ = { convertFileSrc };

    expect(resolveAssetUrl(`neutron-asset://${ID}`, "windows")).toBe(
      `https://neutron-asset.localhost/${ID}`,
    );
    expect(convertFileSrc).toHaveBeenCalledWith(ID, "neutron-asset");
  });

  it("fails closed with an empty string for invalid URLs", () => {
    expect(resolveAssetUrl("neutron-asset://../secret", "windows")).toBe("");
    expect(resolveAssetUrl("https://evil.example/x.png", "macos")).toBe("");
  });
});
