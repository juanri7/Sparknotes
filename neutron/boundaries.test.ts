/**
 * Boundary self-test (AD-2).
 *
 * Shells out to the depcruise CLI against the deliberate-violation fixtures
 * and asserts each violation is reported. If this test goes red, the AD-2
 * rules have a hole.
 *
 * Run: pnpm lint:boundaries:selftest
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRouterLeaks } from "./bench/src/bundle-size.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
// Run the CLI entry through node: the .bin shim is a .cmd on Windows,
// which execFileSync cannot spawn.
const depcruiseCli = path.join(
  root,
  "node_modules",
  "dependency-cruiser",
  "bin",
  "dependency-cruise.mjs",
);
const config = path.join(root, ".dependency-cruiser.cjs");

function violationsFor(fixture: string, cwd: string = root): string[] {
  const stdout = execFileSync(
    process.execPath,
    [depcruiseCli, "--config", config, "--output-type", "json", fixture],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const report = JSON.parse(stdout);
  return (report.summary.violations ?? []).map(
    (v: { rule: { name: string } }) => v.rule.name,
  );
}

describe("AD-2 boundary rules", () => {
  it("catches core importing @tauri-apps/api", () => {
    const names = violationsFor("core/__fixtures__/imports-tauri.ts");
    expect(names).toContain("ad2-no-tauri-in-core-ports-contracts");
  });

  it("catches ui importing host", () => {
    const names = violationsFor("ui/__fixtures__/imports-host.ts");
    expect(names).toContain("ad2-ui-never-imports-host");
  });

  it("catches router imports from ui/capture and ui/src/capture.tsx (direct and transitive)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "neutron-boundaries-"));
    try {
      fs.writeFileSync(path.join(tmp, "tsconfig.json"), "{}");
      fs.mkdirSync(path.join(tmp, "ui", "capture", "src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "ui", "src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "ui", "main", "src"), { recursive: true });

      fs.writeFileSync(
        path.join(tmp, "ui", "capture", "src", "direct.ts"),
        'import { BrowserRouter } from "react-router-dom";\nexport const r = BrowserRouter;\n',
      );
      fs.writeFileSync(
        path.join(tmp, "ui", "src", "helper.ts"),
        'import { createRouter } from "@tanstack/react-router";\nexport const h = createRouter;\n',
      );
      fs.writeFileSync(
        path.join(tmp, "ui", "src", "capture.tsx"),
        'import { h } from "./helper.js";\nexport const entry = h;\n',
      );
      fs.writeFileSync(
        path.join(tmp, "ui", "main", "src", "allowed.ts"),
        'import { BrowserRouter } from "react-router-dom";\nexport const ok = BrowserRouter;\n',
      );

      expect(violationsFor("ui/capture/src/direct.ts", tmp)).toContain(
        "capture-no-router",
      );
      expect(violationsFor("ui/src/capture.tsx", tmp)).toContain(
        "capture-no-router",
      );
      expect(violationsFor("ui/main/src/allowed.ts", tmp)).not.toContain(
        "capture-no-router",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detectRouterLeaks inspects chunk contents and sourcemaps, not just chunk filenames", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "neutron-bundle-"));
    try {
      fs.mkdirSync(path.join(tmp, "assets"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "assets", "capture-abc.js"),
        'export const app = "clean capture";\n',
      );
      fs.writeFileSync(
        path.join(tmp, "assets", "shared-xyz.js"),
        'const ctx = "UNSAFE_DataRouterContext"; export const r = createBrowserRouter;\n',
      );
      fs.writeFileSync(
        path.join(tmp, "assets", "sourcemap-only.js"),
        "export const x = 1;\n",
      );
      fs.writeFileSync(
        path.join(tmp, "assets", "sourcemap-only.js.map"),
        JSON.stringify({
          sources: ["../node_modules/@tanstack/react-router/dist/index.js"],
        }),
      );

      const cleanManifest = {
        "capture.html": {
          file: "assets/capture-abc.js",
          name: "capture",
          src: "capture.html",
        },
      };
      expect(
        await detectRouterLeaks(tmp, cleanManifest, "capture.html"),
      ).toEqual([]);

      const contentLeakManifest = {
        "capture.html": {
          file: "assets/capture-abc.js",
          name: "capture",
          src: "capture.html",
          imports: ["_shared-xyz.js"],
        },
        "_shared-xyz.js": {
          file: "assets/shared-xyz.js",
          name: "shared",
        },
      };
      const contentLeaks = await detectRouterLeaks(
        tmp,
        contentLeakManifest,
        "capture.html",
      );
      expect(contentLeaks.length).toBeGreaterThan(0);

      const mapLeakManifest = {
        "capture.html": {
          file: "assets/sourcemap-only.js",
          name: "capture",
          src: "capture.html",
        },
      };
      const mapLeaks = await detectRouterLeaks(
        tmp,
        mapLeakManifest,
        "capture.html",
      );
      expect(mapLeaks.some((l) => l.includes("sourcemap:"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reports no violations on the clean tree", () => {
    const out = execFileSync(
      process.execPath,
      [
        depcruiseCli,
        "--config",
        config,
        "--output-type",
        "json",
        "--exclude",
        "__fixtures__|dist|node_modules",
        ".",
      ],
      { cwd: root, encoding: "utf8" },
    );
    const report = JSON.parse(out);
    expect(report.summary.violations ?? []).toEqual([]);
  });
});
