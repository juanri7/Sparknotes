/**
 * Product-name guard. The product is Spark; "Neutron" was the old app's name.
 *
 * Fails if any shipped source line (UI, core, ports, Rust host) says
 * "Neutron" outside a comment, or if the app is not packaged as Spark.
 * Comments, tests and the generated contracts are skipped: internal
 * identifiers (`NeutronError`, `@neutron/*`, lowercase legacy paths) are
 * deferred tech debt and don't match `\bNeutron\b`.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const neutronRoot = join(here, "..", ".."); // ui/src -> neutron/
const ROOTS = ["ui", "core/src", "ports/src", "host/tauri/src-tauri/src"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".impeccable"]);
const scanned = (f: string) =>
  /\.(ts|tsx|html|rs)$/.test(f) &&
  !/\.test\.tsx?$/.test(f) &&
  !f.endsWith(".d.ts") &&
  !f.endsWith("contracts_gen.rs");
const isComment = (t: string) => /^(\/\/|\*|\/\*|<!--)/.test(t);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walk(p);
    return scanned(p) ? [p] : [];
  });
}

describe("product name", () => {
  it("no shipped source line says Neutron", () => {
    const hits: string[] = [];
    for (const root of ROOTS) {
      for (const file of walk(join(neutronRoot, root))) {
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            if (isComment(line.trim()) || !/\bNeutron\b/.test(line)) return;
            const rel = relative(neutronRoot, file).replaceAll("\\", "/");
            hits.push(`${rel}:${String(i + 1)}: ${line.trim()}`);
          });
      }
    }
    expect(hits).toEqual([]);
  });

  it("the app ships as Spark", () => {
    const conf = JSON.parse(
      readFileSync(
        join(neutronRoot, "host/tauri/src-tauri/tauri.conf.json"),
        "utf8",
      ),
    ) as { productName?: string; mainBinaryName?: string };
    expect(conf.productName).toBe("Spark");
    expect(conf.mainBinaryName).toBe("Spark");
  });
});
