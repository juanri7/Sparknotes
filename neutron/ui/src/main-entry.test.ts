/**
 * The main entry owns every Tauri primitive, so its event wiring can only be
 * checked at the source (the entry mounts the app on import). H19: the
 * first-run "Press F2 to try it" check observes the real hotkey, which only
 * works if the main window hears `capture.summoned`, and the host emits every
 * contract event on its Tauri channel (`note.changed` travels as
 * `note:changed`), so the listener has to go through `toEventChannel`.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EVENT_NAMES, toEventChannel } from "@neutron/contracts";

const here = dirname(fileURLToPath(import.meta.url));
const mainTsx = readFileSync(join(here, "main.tsx"), "utf8");
const ipcTs = readFileSync(join(here, "ipc.ts"), "utf8");
const liteTs = readFileSync(
  join(here, "..", "..", "contracts", "src", "lite.ts"),
  "utf8",
);

describe("main.tsx event wiring", () => {
  it("subscribes the shell host to capture.summoned (H19)", () => {
    expect(EVENT_NAMES).toContain("capture.summoned");
    expect(mainTsx).toMatch(
      /onCaptureSummoned:\s*\(handler\)\s*=>\s*onHostEvent\("capture\.summoned",\s*handler\)/,
    );
  });

  it("subscribes the shell host to hotkey.status (Settings → Shortcuts)", () => {
    expect(EVENT_NAMES).toContain("hotkey.status");
    expect(mainTsx).toMatch(
      /onHotkeyStatus:\s*\(handler\)\s*=>\s*onHostEvent\("hotkey\.status",\s*handler\)/,
    );
    expect(toEventChannel("hotkey.status")).toBe("hotkey:status");
  });

  it("listens on the Tauri channel the host emits on, not the dotted name", () => {
    expect(mainTsx).toMatch(/listen\(toEventChannel\(name\)/);
    expect(toEventChannel("capture.summoned")).toBe("capture:summoned");
  });
});

describe("AUDIT-19 production bundle Zod tree-shaking", () => {
  it("main.tsx and ipc.ts import runtime helpers only from @neutron/contracts/lite", () => {
    const staticFullImport =
      /^import\s+(?!type\b)[^;]*from\s+["']@neutron\/contracts["']/m;
    expect(mainTsx).not.toMatch(staticFullImport);
    expect(ipcTs).not.toMatch(staticFullImport);
    expect(mainTsx).toMatch(/from\s+["']@neutron\/contracts\/lite["']/);
    expect(ipcTs).toMatch(/from\s+["']@neutron\/contracts\/lite["']/);
    expect(mainTsx).toContain("parseEventLite");
  });

  it("main.tsx and ipc.ts gate @neutron/contracts validation behind import.meta.env.DEV", () => {
    expect(mainTsx).toContain("import.meta.env.DEV");
    expect(mainTsx).toContain('import("@neutron/contracts")');
    expect(ipcTs).toContain("import.meta.env.DEV");
    expect(ipcTs).toContain('import("@neutron/contracts")');
  });

  it("contracts/src/lite.ts has zero runtime imports from zod or schema modules", () => {
    const runtimeImport = /^import\s+(?!type\b)/m;
    expect(liteTs).not.toMatch(runtimeImport);
    expect(liteTs).not.toMatch(/from\s+["']zod["']/);
  });
});
