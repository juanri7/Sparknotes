#!/usr/bin/env node
/**
 * bundle-size.mjs — report capture/main entry JS sizes from the Vite manifest.
 *
 * Usage: node src/bundle-size.mjs [--dist <dir>] [--out <json>]
 * Env: CAPTURE_JS_BUDGET_KB — fails when capture entry JS exceeds this (KB).
 *
 * Reads `.vite/manifest.json` in the dist dir, walks the import graph of the
 * capture and main entries, sums raw + gzip sizes, prints a table, and writes
 * bench/bundle-size.json. Exits non-zero when the capture budget is exceeded.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

function parseArgs(argv) {
  const out = { dist: "dist", out: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--dist") out.dist = argv[++i];
    else if (argv[i] === "--out") out.out = argv[++i];
  }
  return out;
}

/** Manifest / filename / sourcemap patterns identifying router packages or chunks. */
const ROUTER_MODULE_RE =
  /(?:^|[/\\._-])(?:react-router(?:-[a-z0-9-]+)?|@tanstack\/(?:react-)?router|@remix-run\/router|wouter|router)(?:[/\\._-]|$)/i;

/**
 * Runtime signatures left in bundled/minified JS chunks when a router package
 * is pulled into the capture graph (catches leaks even when chunks are not
 * named `*router*`).
 */
const ROUTER_CONTENT_SIGNATURES = [
  { label: "react-router package", re: /react-router(?:-dom|-native)?/i },
  { label: "@remix-run/router package", re: /@remix-run\/router/i },
  { label: "@tanstack/router package", re: /@tanstack\/(?:react-)?router/i },
  {
    label: "React Router context",
    re: /\bUNSAFE_(?:DataRouter|Navigation|Location|Route)Context\b|\bDataRouterContext\b/,
  },
  {
    label: "React Router factory",
    re: /\bcreate(?:Browser|Hash|Memory)Router\b/,
  },
  { label: "RouterProvider export", re: /\bRouterProvider\b/ },
  {
    label: "TanStack Router marker",
    re: /\b__TSR_ROUTER__\b|\bcreateRootRoute\b/,
  },
  { label: "wouter package", re: /["']wouter["']/ },
];

/** Collect all manifest entries reachable from an entry via static/dynamic imports. */
export function collectChunks(manifest, entryKey, seen = new Set()) {
  const entry = manifest[entryKey];
  if (!entry || seen.has(entryKey)) return seen;
  seen.add(entryKey);
  for (const dep of entry.imports ?? []) collectChunks(manifest, dep, seen);
  for (const dep of entry.dynamicImports ?? [])
    collectChunks(manifest, dep, seen);
  return seen;
}

/**
 * Inspect reachable manifest metadata, bundled JS chunk contents, and optional
 * sourcemaps for any leaked router module.
 */
export async function detectRouterLeaks(distDir, manifest, entryKey) {
  const keys = [...collectChunks(manifest, entryKey)];
  const leaks = [];

  for (const key of keys) {
    const chunk = manifest[key];
    if (!chunk) continue;

    // 1. Check manifest key, src, name, and output filename.
    for (const field of [key, chunk.src, chunk.name, chunk.file]) {
      if (typeof field === "string" && ROUTER_MODULE_RE.test(field)) {
        leaks.push(`manifest:${field}`);
        break;
      }
    }

    if (typeof chunk.file !== "string" || !chunk.file.endsWith(".js")) continue;

    // 2. Inspect bundled JS chunk contents directly.
    const file = path.join(distDir, chunk.file);
    const content = await fs.readFile(file, "utf8");
    for (const sig of ROUTER_CONTENT_SIGNATURES) {
      if (sig.re.test(content)) {
        leaks.push(`chunk:${chunk.file} (${sig.label})`);
      }
    }

    // 3. If a sibling sourcemap exists, inspect its module sources list.
    const mapPath = `${file}.map`;
    try {
      const mapJson = JSON.parse(await fs.readFile(mapPath, "utf8"));
      if (Array.isArray(mapJson.sources)) {
        for (const src of mapJson.sources) {
          if (typeof src === "string" && ROUTER_MODULE_RE.test(src)) {
            leaks.push(`sourcemap:${chunk.file} -> ${src}`);
            break;
          }
        }
      }
    } catch {
      // Sourcemaps are optional in production builds.
    }
  }

  return leaks;
}

async function entrySize(distDir, manifest, entryKey) {
  const keys = [...collectChunks(manifest, entryKey)];
  let raw = 0;
  let gzip = 0;
  const files = [];
  for (const key of keys) {
    const chunk = manifest[key];
    if (!chunk || !chunk.file.endsWith(".js")) continue;
    const file = path.join(distDir, chunk.file);
    const data = await fs.readFile(file);
    raw += data.length;
    gzip += gzipSync(data).length;
    files.push(chunk.file);
  }
  return { files, raw, gzip };
}

function kb(n) {
  return (n / 1024).toFixed(1);
}

async function main() {
  const { dist, out } = parseArgs(process.argv);
  const distDir = path.resolve(dist);
  const manifestPath = path.join(distDir, ".vite", "manifest.json");
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));

  // Find the entry keys for capture.html and main.html
  const captureKey = Object.keys(manifest).find((k) =>
    k.endsWith("capture.html"),
  );
  const mainKey = Object.keys(manifest).find((k) => k.endsWith("main.html"));
  if (!captureKey || !mainKey) {
    console.error("manifest entries not found for capture.html / main.html");
    process.exit(2);
  }

  const capture = await entrySize(distDir, manifest, captureKey);
  const main = await entrySize(distDir, manifest, mainKey);

  // Router must never leak into the capture graph (inspect manifest + chunk contents).
  const routerLeak = await detectRouterLeaks(distDir, manifest, captureKey);

  const report = {
    capture: {
      files: capture.files,
      rawKB: Number(kb(capture.raw)),
      gzipKB: Number(kb(capture.gzip)),
      routerLeak: routerLeak.length > 0,
      ...(routerLeak.length > 0 ? { routerLeaks: routerLeak } : {}),
    },
    main: {
      files: main.files,
      rawKB: Number(kb(main.raw)),
      gzipKB: Number(kb(main.gzip)),
    },
  };

  console.log("entry     raw KB   gzip KB");
  console.log(
    `capture   ${kb(capture.raw).padStart(7)}  ${kb(capture.gzip).padStart(7)}`,
  );
  console.log(
    `main      ${kb(main.raw).padStart(7)}  ${kb(main.gzip).padStart(7)}`,
  );
  if (routerLeak.length > 0) {
    console.error(
      `FAIL: router modules in capture graph: ${routerLeak.join(", ")}`,
    );
  }

  const outPath = out ?? path.resolve("bench", "bundle-size.json");
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
  console.log(`wrote ${outPath}`);

  const budgetKb = Number(process.env.CAPTURE_JS_BUDGET_KB ?? "0");
  let failed = routerLeak.length > 0;
  if (budgetKb > 0 && capture.gzip / 1024 > budgetKb) {
    console.error(
      `FAIL: capture gzip ${kb(capture.gzip)} KB exceeds budget ${budgetKb} KB`,
    );
    failed = true;
  }
  process.exit(failed ? 1 : 0);
}

const isCli =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCli) {
  main().catch((err) => {
    console.error(err);
    process.exit(2);
  });
}
