/**
 * Capability guard (task 12, CAP-17).
 *
 * The capture window must never be able to touch credentials. Tauri
 * enforces this via `permissions/ipc.toml`: the `ipc-capture` set must not
 * grant any secret/provider command. This test parses that file and fails
 * if a future edit widens the capture window's permissions.
 *
 * (A Rust-side test is impossible here: the host crate needs the Tauri
 * system libraries, which the Linux VM cannot install. The TOML file is
 * the source of truth Tauri itself reads.)
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// ui/src -> neutron/host/tauri/src-tauri/permissions/ipc.toml
const tomlPath = join(
  here,
  "..",
  "..",
  "host",
  "tauri",
  "src-tauri",
  "permissions",
  "ipc.toml",
);

const SECRET_PERMISSIONS = [
  "allow-secret-set",
  "allow-secret-delete",
  "allow-secret-status",
  "allow-provider-upsert",
  "allow-provider-delete",
  "allow-provider-list",
];

const MAIN_ONLY_SYSTEM_PERMISSIONS = [
  "allow-system-open-settings",
  "allow-system-accessibility-status",
  "allow-system-restart",
  "allow-system-uninstall",
];

const TRASH_PERMISSIONS = [
  "allow-note-delete",
  "allow-note-restore",
  "allow-note-list-deleted",
  "allow-note-purge",
];

const ATTACHMENT_PERMISSIONS = [
  "allow-attachment-put",
  "allow-attachment-list",
  "allow-attachment-delete",
];

/** Extract the `permissions = [...]` array of the named `[[set]]`. */
function permissionsOfSet(toml: string, setId: string): string[] {
  const setRe =
    /\[\[set\]\][^[]*?identifier\s*=\s*"([^"]+)"[^[]*?permissions\s*=\s*\[([^\]]*)\]/gs;
  for (const m of toml.matchAll(setRe)) {
    if (m[1] === setId && m[2] !== undefined) {
      return [...m[2].matchAll(/"([^"]+)"/g)].map((q) => String(q[1]));
    }
  }
  throw new Error(`set "${setId}" not found in ipc.toml`);
}

describe("ipc capabilities", () => {
  it("the capture window cannot invoke secret/provider commands", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const capture = permissionsOfSet(toml, "ipc-capture");
    for (const p of SECRET_PERMISSIONS) {
      expect(capture, `ipc-capture must not grant ${p}`).not.toContain(p);
    }
  });

  it("stable's main window has no secret/provider commands either", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const main = permissionsOfSet(toml, "ipc-main");
    for (const p of SECRET_PERMISSIONS) {
      expect(main, `ipc-main must not grant ${p}`).not.toContain(p);
    }
  });

  it("system permission-polling and restart commands are granted to main only (never capture)", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const capture = permissionsOfSet(toml, "ipc-capture");
    const main = permissionsOfSet(toml, "ipc-main");
    for (const p of MAIN_ONLY_SYSTEM_PERMISSIONS) {
      expect(capture, `ipc-capture must not grant ${p}`).not.toContain(p);
      expect(main, `ipc-main must grant ${p}`).toContain(p);
    }

    const capDir = join(
      here,
      "..",
      "..",
      "host",
      "tauri",
      "src-tauri",
      "capabilities",
    );
    const mainCap = JSON.parse(
      readFileSync(join(capDir, "main.json"), "utf8"),
    ) as { permissions: string[]; windows: string[] };
    const captureCap = JSON.parse(
      readFileSync(join(capDir, "capture.json"), "utf8"),
    ) as { permissions: string[]; windows: string[] };

    expect(mainCap.windows).toEqual(["main"]);
    expect(mainCap.permissions).toContain("ipc-main");
    expect(captureCap.windows).toEqual(["capture"]);
    expect(captureCap.permissions).toContain("ipc-capture");
    expect(captureCap.permissions).not.toContain("ipc-main");
    for (const p of MAIN_ONLY_SYSTEM_PERMISSIONS) {
      expect(captureCap.permissions).not.toContain(p);
    }
  });

  it("note trash commands are granted to the main window only", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const capture = permissionsOfSet(toml, "ipc-capture");
    const main = permissionsOfSet(toml, "ipc-main");
    for (const p of TRASH_PERMISSIONS) {
      expect(capture, `ipc-capture must not grant ${p}`).not.toContain(p);
      expect(main, `ipc-main must grant ${p}`).toContain(p);
    }
  });

  it("relations commands (Wave 4A) are granted to the main window only", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const capture = permissionsOfSet(toml, "ipc-capture");
    const main = permissionsOfSet(toml, "ipc-main");
    for (const p of ["allow-relations-suggest", "allow-relations-query"]) {
      expect(capture, `ipc-capture must not grant ${p}`).not.toContain(p);
      expect(main, `ipc-main must grant ${p}`).toContain(p);
    }
  });

  it("capture.stats (Wave 3A) is granted to the main window only", () => {
    const toml = readFileSync(tomlPath, "utf8");
    expect(permissionsOfSet(toml, "ipc-capture")).not.toContain(
      "allow-capture-stats",
    );
    expect(permissionsOfSet(toml, "ipc-main")).toContain("allow-capture-stats");
  });

  it("attachment commands are granted to the main window only", () => {
    const toml = readFileSync(tomlPath, "utf8");
    const capture = permissionsOfSet(toml, "ipc-capture");
    const main = permissionsOfSet(toml, "ipc-main");
    for (const p of ATTACHMENT_PERMISSIONS) {
      expect(capture, `ipc-capture must not grant ${p}`).not.toContain(p);
      expect(main, `ipc-main must grant ${p}`).toContain(p);
    }
  });
});
