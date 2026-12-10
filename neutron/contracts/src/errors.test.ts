import { describe, expect, it } from "vitest";
import {
  isSecretKey,
  makeSecret,
  NEUTRON_ERROR_CLASSES,
  NEUTRON_ERROR_VARIANT_DEFS,
  NeutronErrorSchema,
  neutronResult,
  redactForLog,
  REDACTED,
  SecretSchema,
} from "./errors.js";
import { z } from "zod";

describe("Secret", () => {
  it("brands a non-empty string", () => {
    const s = makeSecret("sk-live-123");
    expect(typeof s).toBe("string");
    // branded: assignable to Secret, and Secret assignable to string
    const asString: string = s;
    expect(asString).toBe("sk-live-123");
  });

  it("rejects empty secrets", () => {
    expect(() => makeSecret("")).toThrow();
    expect(SecretSchema.safeParse("").success).toBe(false);
  });
});

describe("NeutronError", () => {
  it("covers exactly the 18 taxonomy classes", () => {
    expect(NEUTRON_ERROR_CLASSES).toHaveLength(18);
    expect(new Set(NEUTRON_ERROR_CLASSES).size).toBe(18);
  });

  it("keeps NEUTRON_ERROR_VARIANT_DEFS in sync with NeutronErrorSchema options (AUDIT-33)", () => {
    expect(NEUTRON_ERROR_VARIANT_DEFS).toHaveLength(
      NeutronErrorSchema.options.length,
    );
    expect(NEUTRON_ERROR_VARIANT_DEFS).toHaveLength(
      NEUTRON_ERROR_CLASSES.length,
    );
    expect(NEUTRON_ERROR_VARIANT_DEFS.map(([name]) => name)).toContain(
      "EgressDeniedError",
    );
    expect(NEUTRON_ERROR_VARIANT_DEFS.map(([, schema]) => schema)).toEqual(
      NeutronErrorSchema.options,
    );
  });

  it("discriminates on class", () => {
    const err = NeutronErrorSchema.parse({
      class: "provider_rate_limited",
      providerId: "deepseek",
      retryAfterMs: 1500,
    });
    expect(err.class).toBe("provider_rate_limited");
    if (err.class === "provider_rate_limited") {
      expect(err.retryAfterMs).toBe(1500);
    } else {
      throw new Error("narrowing failed");
    }
  });

  it("parses the conflict/stale_proposal class with rev info", () => {
    const err = NeutronErrorSchema.parse({
      class: "stale_proposal",
      expectedRev: 7,
      actualRev: 9,
      noteId: "01N8NVQRWG03W400K0YRW0PTWJ",
    });
    expect(err.class).toBe("stale_proposal");
  });

  it("rejects unknown classes", () => {
    expect(NeutronErrorSchema.safeParse({ class: "nope" }).success).toBe(false);
  });

  it("rejects a wrong payload for a known class", () => {
    // agent_timeout requires timeoutMs
    expect(
      NeutronErrorSchema.safeParse({ class: "agent_timeout", agentId: "x" })
        .success,
    ).toBe(false);
  });

  it("carries no user-facing copy — only class + diagnostics", () => {
    // ui keys copy by class; contracts must not embed sentences.
    const err = NeutronErrorSchema.parse({ class: "cancelled" });
    expect("copy" in err).toBe(false);
    expect("title" in err).toBe(false);
  });
});

describe("neutronResult", () => {
  const R = neutronResult(z.object({ n: z.number() }));

  it("parses ok results", () => {
    expect(R.parse({ ok: true, value: { n: 1 } })).toEqual({
      ok: true,
      value: { n: 1 },
    });
  });

  it("parses err results with a typed error", () => {
    const r = R.parse({
      ok: false,
      error: { class: "not_found", resource: "note", id: "x" },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.class).toBe("not_found");
  });

  it("rejects ok:true without a value", () => {
    expect(R.safeParse({ ok: true }).success).toBe(false);
  });
});

describe("redactForLog", () => {
  it("redacts by key-name heuristic when the command is unknown", () => {
    const out = redactForLog(undefined, {
      api_token: "abc",
      note: "hello",
    }) as Record<string, unknown>;
    expect(out["api_token"]).toBe(REDACTED);
    expect(out["note"]).toBe("hello");
  });

  it("redacts nested secret paths", () => {
    const out = redactForLog(undefined, {
      provider: { apiKey: "abc", name: "x" },
    }) as {
      provider: Record<string, unknown>;
    };
    expect(out.provider["apiKey"]).toBe(REDACTED);
    expect(out.provider["name"]).toBe("x");
  });

  it("leaves non-secret payloads untouched", () => {
    const payload = { id: "01J", rev: 3, title: "t" };
    expect(redactForLog("note.get", payload)).toEqual(payload);
  });

  it("matches camelCase, separator, and plural secret key names without false positives", () => {
    const secretKeys = [
      "accessToken",
      "refreshToken",
      "githubToken",
      "tokens",
      "clientSecret",
      "secrets",
      "myApiKey",
      "apiKey",
      "api_key",
      "api-key",
      "userPassword",
      "passwd",
      "authorization",
      "Authorization",
      "privateKey",
      "private_key",
    ];
    for (const key of secretKeys) {
      expect(isSecretKey(key), `expected ${key} to match`).toBe(true);
    }

    const safeKeys = [
      "hasKey",
      "hotkey",
      "hotkeys",
      "keyNames",
      "keys",
      "authScheme",
      "tokensUsed",
      "tokenCount",
      "tokenBudget",
      "title",
    ];
    for (const key of safeKeys) {
      expect(isSecretKey(key), `expected ${key} NOT to match`).toBe(false);
    }
  });

  it("redacts objects, arrays, and non-strings under secret keys before recursing", () => {
    const out = redactForLog(undefined, {
      tokens: ["tok1", "tok2"],
      secrets: { a: "s1", b: "s2" },
      accessToken: { raw: "bearer-123" },
      userPassword: 1234,
      safe: { hasKey: true, hotkeys: ["Ctrl+K"], tokensUsed: 42 },
    }) as Record<string, unknown>;
    expect(out["tokens"]).toBe(REDACTED);
    expect(out["secrets"]).toBe(REDACTED);
    expect(out["accessToken"]).toBe(REDACTED);
    expect(out["userPassword"]).toBe(REDACTED);
    expect(out["safe"]).toEqual({
      hasKey: true,
      hotkeys: ["Ctrl+K"],
      tokensUsed: 42,
    });
  });

  it("guards against circular object and array references while preserving DAGs", () => {
    const circular: Record<string, unknown> = {
      name: "loop",
      accessToken: "secret",
    };
    circular["self"] = circular;
    const out = redactForLog(undefined, circular) as Record<string, unknown>;
    expect(out["name"]).toBe("loop");
    expect(out["accessToken"]).toBe(REDACTED);
    expect(out["self"]).toBe("[Circular]");

    const arr: unknown[] = ["ok"];
    arr.push(arr);
    expect(redactForLog(undefined, arr)).toEqual(["ok", "[Circular]"]);

    const shared = { title: "note", apiKey: "sk-1" };
    expect(redactForLog(undefined, { a: shared, b: shared })).toEqual({
      a: { title: "note", apiKey: REDACTED },
      b: { title: "note", apiKey: REDACTED },
    });
  });
});
