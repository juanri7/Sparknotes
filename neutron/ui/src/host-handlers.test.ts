/**
 * Every contract command must be served by a registered Tauri handler, under
 * the name `toHandlerName` gives it, and the host must not register command
 * names the contract does not know.
 *
 * The UI only ever calls `toHandlerName(command)`. A handler registered
 * under any other name, or never registered, fails at runtime with
 * "command not found" while every unit test (all of which use fake hosts)
 * stays green. That is how `github.connect` (`integrations_github_connect`
 * on the host) and `proposal.cancel` (no handler) went unnoticed.
 *
 * Source-level on purpose: a Rust test cannot see the contract, and the host
 * crate needs the Tauri system libraries, so the registration list in
 * `main.rs` (`generate_handler![...]`) is parsed as text.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMAND_NAMES, toHandlerName } from "@neutron/contracts";

const here = dirname(fileURLToPath(import.meta.url));
const mainRs = readFileSync(
  join(here, "..", "..", "host", "tauri", "src-tauri", "src", "main.rs"),
  "utf8",
);

/** Names inside `tauri::generate_handler![ ... ]`, last path segment only. */
function registeredHandlers(source: string): string[] {
  const block = /generate_handler!\[([\s\S]*?)\]/.exec(source)?.[1];
  if (block === undefined) throw new Error("generate_handler! not found");
  return block
    .replace(/\/\/[^\n]*/g, "")
    .split(",")
    .map((entry) => entry.trim().split("::").pop() ?? "")
    .filter((name) => name.length > 0);
}

/** Raw host commands outside the typed contract by design (bench only). */
const NOT_CONTRACT = new Set(["bench_marker", "bench_marker_data"]);

describe("host handler registration", () => {
  const handlers = new Set(registeredHandlers(mainRs));

  it("serves every contract command under its toHandlerName", () => {
    const missing = COMMAND_NAMES.filter(
      (command) => !handlers.has(toHandlerName(command)),
    ).map((command) => `${command} -> ${toHandlerName(command)}`);
    expect(missing, "contract commands with no registered handler").toEqual([]);
  });

  it("registers no command the contract does not name", () => {
    const known = new Set(COMMAND_NAMES.map(toHandlerName));
    const stray = [...handlers].filter(
      (name) => !known.has(name) && !NOT_CONTRACT.has(name),
    );
    expect(stray, "handlers whose name is not toHandlerName(command)").toEqual(
      [],
    );
  });
});

/** Commands of what stable leaves out (docs/RELEASES.md), one per feature. */
const REMOVED = [
  "chat.send",
  "enrich.start",
  "provider.list",
  "secret.set",
  "export.import",
  "carryover.run",
  "github.connect",
];

/** Every command any capability grants, from `ipc.toml`'s `commands.allow`. */
function grantedAnywhere(toml: string): Set<string> {
  const granted = new Set<string>();
  for (const m of toml.matchAll(/commands\.allow\s*=\s*\[([^\]]*)\]/g)) {
    for (const q of (m[1] ?? "").matchAll(/"([^"]+)"/g))
      granted.add(q[1] ?? "");
  }
  return granted;
}

describe("stable leaves removed commands unknown to the host", () => {
  const handlers = new Set(registeredHandlers(mainRs));
  const granted = grantedAnywhere(
    readFileSync(
      join(
        here,
        "..",
        "..",
        "host",
        "tauri",
        "src-tauri",
        "permissions",
        "ipc.toml",
      ),
      "utf8",
    ),
  );
  /** What Tauri answers a webview's invoke (tauri `webview/mod.rs` `on_message`). */
  const answer = (handler: string): string =>
    !granted.has(handler)
      ? `Command ${handler} not allowed by ACL`
      : handlers.has(handler)
        ? "handled"
        : `Command ${handler} not found`;

  it.each([
    "actions.list",
    "actions.toggle",
    "actions.reorder",
    "actions.set_due",
    "actions.create",
  ])("%s is granted and handled (Actions ships in stable)", (command) => {
    expect(answer(toHandlerName(command))).toBe("handled");
  });

  it.each(REMOVED)("%s is refused as an unknown command", (command) => {
    const handler = toHandlerName(command);
    expect(COMMAND_NAMES).not.toContain(command);
    expect(handlers.has(handler), `${handler} is registered`).toBe(false);
    expect(answer(handler)).toBe(`Command ${handler} not allowed by ACL`);
  });
});
