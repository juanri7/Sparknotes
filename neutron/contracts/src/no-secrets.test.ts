/**
 * No-secret guarantee: secrets (the branded `Secret` type) may travel in
 * *requests* (stable has no command that takes one) but must NEVER
 * appear in any command *response* — responses return `hasKey` / key names
 * only. Enforced at two levels:
 *
 * 1. Type level: a recursive `ContainsSecret` conditional type evaluated over
 *    every command's ok-value. A `Secret` in any response is a compile error.
 *    (Plain `string` fields pass — only the branded type is detected.)
 * 2. Schema level: the emitted JSON Schema document is walked for every
 *    command response; any subschema titled "Secret" or any secret-like
 *    property name fails the test. This catches unbranded `z.string()`
 *    key material added later.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { CommandName, CommandResult } from "./commands.js";
import type { Secret } from "./errors.js";
import { buildContractsDocument } from "./schema.js";

type OkValue<T> = T extends { ok: true; value: infer V } ? V : never;
type CommandValue<K extends CommandName> = OkValue<CommandResult<K>>;

type ContainsSecret<T> = T extends Secret
  ? true
  : T extends ReadonlyArray<infer U>
    ? ContainsSecret<U>
    : T extends object
      ? true extends { [K in keyof T]: ContainsSecret<T[K]> }[keyof T]
        ? true
        : false
      : false;

// The detector itself must work: Secret is detected, plain strings are not,
// and a Secret nested in a request-shaped object is detected.
type _DetectorSelfTest = [
  ContainsSecret<Secret> extends true ? true : "FAIL: Secret not detected",
  ContainsSecret<string> extends false ? true : "FAIL: plain string flagged",
  ContainsSecret<{ key: string; value: Secret }> extends true
    ? true
    : "FAIL: nested Secret missed",
];
const _selfTest: [true, true, true] = [true, true, true] as _DetectorSelfTest;

it("type-level detector self-test", () => {
  // The real assertion is compile-time: the assignment above fails
  // `pnpm typecheck` if the detector regresses. This keeps the value read.
  expect(_selfTest).toEqual([true, true, true]);
});

// Every command response must be Secret-free. `AllResponsesClean[CommandName]`
// is the union of all per-command results; if any response contains a Secret
// its entry becomes `false`, the union stops extending `true`, and this file
// fails to compile.
type AllResponsesClean = {
  [K in CommandName]: ContainsSecret<CommandValue<K>> extends false
    ? true
    : false;
};
type _Check = AllResponsesClean[CommandName];
// If any response contains a Secret, `_Check` is `true | false` and this
// assignment fails to compile. When all responses are clean it is `true`.
const _guarantee: true = null as unknown as _Check;

// Mirrors `SECRET_KEY_PATTERN` + camelCase normalization in `errors.ts`.
const SECRET_LIKE =
  /(^|[_-])(secrets?|api[_-]?keys?|private[_-]?keys?|tokens?(?![_-](?:used|count|limit|budget)(?:[_-]|$))|passw(?:or)?ds?|authorization)([_-]|$)/i;

function isSecretLike(name: string): boolean {
  const normalized = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
  return SECRET_LIKE.test(normalized);
}

function walk(node: unknown, path: string, hits: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => {
      walk(item, `${path}[${String(i)}]`, hits);
    });
    return;
  }
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (record["title"] === "Secret")
      hits.push(`${path}: subschema titled "Secret"`);
    const props = record["properties"];
    if (props !== null && typeof props === "object") {
      for (const name of Object.keys(props)) {
        if (isSecretLike(name))
          hits.push(`${path}.properties.${name}: secret-like property name`);
        walk(
          (props as Record<string, unknown>)[name],
          `${path}.properties.${name}`,
          hits,
        );
      }
    }
    for (const key of Object.keys(record)) {
      if (key !== "properties") walk(record[key], `${path}.${key}`, hits);
    }
  }
}

describe("no secrets in responses", () => {
  it("type level: all command responses are Secret-free (compile-time)", () => {
    // The real enforcement is `tsc` (pnpm typecheck): if a Secret leaks into
    // any response, `_Check` becomes `true | false` and this fails to compile.
    // vitest's esbuild transform strips types without checking them.
    expectTypeOf(_guarantee).toEqualTypeOf<true>();
  });

  /** Last segment of a `#/definitions/<Name>` $ref. */
  function defNameOf(ref: string): string {
    const name = ref.split("/").pop();
    if (name === undefined || name === "")
      throw new Error(`malformed $ref: ${ref}`);
    return name;
  }

  it("schema level: no response definition mentions Secret", () => {
    const doc = buildContractsDocument();
    const hits: string[] = [];
    for (const cmd of Object.keys(doc.commands) as CommandName[]) {
      const defName = defNameOf(doc.commands[cmd].response.$ref);
      walk(doc.definitions[defName], `#/definitions/${defName}`, hits);
    }
    expect(hits).toEqual([]);
  });

  it("schema level: no stable request carries a Secret", () => {
    const doc = buildContractsDocument();
    const withSecret = (Object.keys(doc.commands) as CommandName[]).filter(
      (cmd) => {
        const defName = defNameOf(doc.commands[cmd].request.$ref);
        const hits: string[] = [];
        walk(doc.definitions[defName], `#/definitions/${defName}`, hits);
        return hits.length > 0;
      },
    );
    expect(withSecret).toEqual([]);
  });

  it("secret-like detector catches camelCase/plural keys without flagging safe fields", () => {
    for (const bad of [
      "accessToken",
      "refreshToken",
      "githubToken",
      "tokens",
      "clientSecret",
      "secrets",
      "myApiKey",
      "apiKey",
      "userPassword",
      "passwd",
      "authorization",
      "privateKey",
    ]) {
      expect(isSecretLike(bad), bad).toBe(true);
    }
    for (const ok of [
      "hasKey",
      "hotkey",
      "hotkeys",
      "keyNames",
      "authScheme",
      "tokensUsed",
    ]) {
      expect(isSecretLike(ok), ok).toBe(false);
    }
  });
});
