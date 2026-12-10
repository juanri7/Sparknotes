/**
 * Every command a window's UI invokes must be granted to that window.
 *
 * Tauri enforces the ACL for app commands: `build.rs` scans
 * `permissions/**` (tauri-build `acl.rs`), `ipc.toml` defines permissions,
 * so the runtime rejects any local app command that no capability grants to
 * the calling window ("Command x not allowed by ACL", tauri
 * `webview/mod.rs`). Registering a handler is not enough; a missing grant
 * fails only in the real app, where every unit test (fake hosts) stays green.
 * That is how capture.save/dismiss/tuck, note.count/search and export.* were
 * unreachable.
 *
 * Static on purpose: it reads the TOML and capability JSON that Tauri
 * itself compiles, and the string literals the UI passes to `invoke`. It
 * checks one direction only (invoked => granted); extra grants are the
 * capture-window least-privilege test's business (`capabilities.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_NAMES, toHandlerName } from "@neutron/contracts";

const neutron = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const srcTauri = join(neutron, "host", "tauri", "src-tauri");

// ---- the ACL: ipc.toml + capabilities/*.json -> commands per window ------

/** The array literal after `key =` in a TOML block, comments removed. */
function tomlArray(block: string, key: RegExp): string[] {
  const m = key.exec(block);
  if (m?.[1] === undefined) return [];
  return [...m[1].replace(/#[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((q) =>
    String(q[1]),
  );
}

function parseIpcToml(toml: string): {
  permissions: Map<string, string[]>;
  sets: Map<string, string[]>;
} {
  const permissions = new Map<string, string[]>();
  const sets = new Map<string, string[]>();
  const body = toml.replace(/^\s*#[^\n]*$/gm, "");
  for (const block of body.split(/^\s*\[\[/m).slice(1)) {
    const id = /identifier\s*=\s*"([^"]+)"/.exec(block)?.[1];
    if (id === undefined) continue;
    if (block.startsWith("permission]]")) {
      permissions.set(
        id,
        tomlArray(block, /commands\.allow\s*=\s*\[([^\]]*)\]/s),
      );
    } else if (block.startsWith("set]]")) {
      sets.set(id, tomlArray(block, /\npermissions\s*=\s*\[([^\]]*)\]/s));
    }
  }
  return { permissions, sets };
}

function grantedTo(windowLabel: string): Set<string> {
  const { permissions, sets } = parseIpcToml(
    readFileSync(join(srcTauri, "permissions", "ipc.toml"), "utf8"),
  );
  const capDir = join(srcTauri, "capabilities");
  const granted = new Set<string>();
  for (const file of readdirSync(capDir).filter((f) => f.endsWith(".json"))) {
    const cap = JSON.parse(readFileSync(join(capDir, file), "utf8")) as {
      windows: string[];
      permissions: string[];
    };
    if (!cap.windows.includes(windowLabel)) continue;
    for (const id of cap.permissions) {
      for (const permission of sets.get(id) ?? [id]) {
        for (const command of permissions.get(permission) ?? []) {
          granted.add(command);
        }
      }
    }
  }
  return granted;
}

// ---- what each window's UI invokes ---------------------------------------

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return name === "node_modules" || name === "dist"
        ? []
        : sourceFiles(path);
    }
    return /\.tsx?$/.test(name) && !/\.(test|d)\.tsx?$/.test(name)
      ? [path]
      : [];
  });
}

/** Handler names a window's sources invoke -> the files that do. */
function invokedBy(files: string[]): Map<string, string[]> {
  const known = new Set<string>(COMMAND_NAMES);
  const invoked = new Map<string, string[]>();
  const note = (handler: string, file: string) => {
    invoked.set(handler, [
      ...(invoked.get(handler) ?? []),
      relative(neutron, file).replaceAll("\\", "/"),
    ]);
  };
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    // Contract commands: any string literal that is a command name.
    for (const m of text.matchAll(/"([a-z]+\.[a-z_]+)"/g)) {
      if (known.has(String(m[1]))) note(toHandlerName(String(m[1])), file);
    }
    // Raw Tauri commands outside the contract (bench markers).
    for (const m of text.matchAll(/\binvoke\(\s*"([a-z][a-z0-9_]*)"/g)) {
      note(String(m[1]), file);
    }
  }
  return invoked;
}

const ui = join(neutron, "ui");
const WINDOWS: Record<string, string[]> = {
  // capture.html: the view package plus the entry and transport.
  capture: [
    ...sourceFiles(join(ui, "capture", "src")),
    ...sourceFiles(join(ui, "src")).filter((f) =>
      /[\\/]capture[^\\/]*\.tsx?$/.test(f),
    ),
  ],
  // main.html: the main-window views plus the entry.
  main: [...sourceFiles(join(ui, "main", "src")), join(ui, "src", "main.tsx")],
};

describe("ipc grants cover what each window invokes", () => {
  it("finds the commands it is meant to guard (not vacuous)", () => {
    expect([...invokedBy(WINDOWS["capture"] ?? []).keys()]).toEqual(
      expect.arrayContaining(["capture_save", "capture_tuck", "bench_marker"]),
    );
    expect([...invokedBy(WINDOWS["main"] ?? []).keys()]).toEqual(
      expect.arrayContaining(["note_count", "note_search", "capture_summon"]),
    );
  });

  for (const [windowLabel, files] of Object.entries(WINDOWS)) {
    it(`the ${windowLabel} window is granted every command its UI invokes`, () => {
      const granted = grantedTo(windowLabel);
      expect(granted.size, "grants resolved from ipc.toml").toBeGreaterThan(0);
      const denied = [...invokedBy(files)]
        .filter(([handler]) => !granted.has(handler))
        .map(([handler, by]) => `${handler} (${[...new Set(by)].join(", ")})`);
      expect(denied, `invoked but not granted to "${windowLabel}"`).toEqual([]);
    });
  }
});
