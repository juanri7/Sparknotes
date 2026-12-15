/**
 * Round-trip fixtures (AD-4): hand-written JSON proving the TS contract
 * layer and the emitted JSON Schema document agree.
 *
 * For each fixture: parse with the zod schema -> JSON.stringify -> parse
 * again -> deep-equal (byte-stable round trip). Then validate the same JSON
 * against the live JSON Schema document with ajv (doc <-> zod consistency).
 *
 * The Rust side mirrors this in `src-tauri/tests/contracts_roundtrip.rs`:
 * serde -> JSON -> TS parse, proving both languages agree on the wire.
 */
import { describe, expect, it } from "vitest";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import type { z } from "zod";
import { CommandName, CommandRegistry } from "./commands.js";
import { parseEvent } from "./events.js";
import { buildContractsDocument } from "./schema.js";
// Fixtures are imported as JSON (not read via node:fs) to keep this package
// free of Node builtins per AD-2 — the contracts package must stay portable.
import noteCreateRequest from "../fixtures/note.create.request.json";
import noteCreateResponse from "../fixtures/note.create.response.json";
import noteGetError from "../fixtures/note.get.error.json";
import hotkeyRebindRequest from "../fixtures/hotkey.rebind.request.json";
import noteChangedEvent from "../fixtures/note.changed.event.json";
import systemAccessibilityStatusResponse from "../fixtures/system.accessibility_status.response.json";
import systemRestartResponse from "../fixtures/system.restart.response.json";
import attachmentPutRequest from "../fixtures/attachment.put.request.json";
import attachmentPutResponse from "../fixtures/attachment.put.response.json";

const fixtures: Record<string, unknown> = {
  "note.create.request.json": noteCreateRequest,
  "note.create.response.json": noteCreateResponse,
  "note.get.error.json": noteGetError,
  "hotkey.rebind.request.json": hotkeyRebindRequest,
  "note.changed.event.json": noteChangedEvent,
  "system.accessibility_status.response.json":
    systemAccessibilityStatusResponse,
  "system.restart.response.json": systemRestartResponse,
  "attachment.put.request.json": attachmentPutRequest,
  "attachment.put.response.json": attachmentPutResponse,
};

function fixture(name: string): unknown {
  const data = fixtures[name];
  if (data === undefined) throw new Error(`unknown fixture ${name}`);
  return data;
}

const doc = buildContractsDocument();
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(doc, "contracts");

/** `note.create` -> `NoteCreate`; shared with schema.ts (test-local copy). */
function capitalize(part: string): string {
  const first = part[0];
  return first === undefined ? part : first.toUpperCase() + part.slice(1);
}

/** Last segment of a `#/definitions/<Name>` $ref. */
function defNameOf(ref: string): string {
  const name = ref.split("/").pop();
  if (name === undefined || name === "")
    throw new Error(`malformed $ref: ${ref}`);
  return name;
}

function expectValidAgainstDoc(defName: string, data: unknown): void {
  const validate = ajv.getSchema(`contracts#/definitions/${defName}`);
  if (validate === undefined)
    throw new Error(`missing validator for ${defName}`);
  const ok = validate(data);
  expect(
    validate.errors ?? [],
    `${defName} failed JSON Schema validation`,
  ).toEqual([]);
  expect(ok).toBe(true);
}

function commandRoundTrip(
  cmd: CommandName,
  file: string,
  kind: "request" | "response",
): void {
  const data = fixture(file);
  const schema: z.ZodType =
    kind === "request"
      ? CommandRegistry[cmd].request
      : CommandRegistry[cmd].result;
  const parsed: unknown = schema.parse(data);
  const reserialized: unknown = JSON.parse(JSON.stringify(parsed));
  expect(reserialized).toEqual(data);
  const pascal = cmd
    .split(".")
    .map((p) => capitalize(p))
    .join("");
  const defName =
    kind === "request"
      ? defNameOf(doc.commands[cmd].request.$ref)
      : `${pascal}Response`;
  expectValidAgainstDoc(defName, data);
}

describe("contract fixtures", () => {
  it("note.create request/response round-trip", () => {
    commandRoundTrip("note.create", "note.create.request.json", "request");
    commandRoundTrip("note.create", "note.create.response.json", "response");
  });

  it("note.get error result round-trips", () => {
    commandRoundTrip("note.get", "note.get.error.json", "response");
  });

  it("hotkey.rebind accepts N bindings (PF-2 quick-capture + inbox)", () => {
    commandRoundTrip("hotkey.rebind", "hotkey.rebind.request.json", "request");
    const req = fixture("hotkey.rebind.request.json") as {
      bindings: unknown[];
    };
    expect(req.bindings).toHaveLength(2);
  });

  it("attachment.put request/response round-trip", () => {
    commandRoundTrip(
      "attachment.put",
      "attachment.put.request.json",
      "request",
    );
    commandRoundTrip(
      "attachment.put",
      "attachment.put.response.json",
      "response",
    );
  });

  it("note.changed event round-trips", () => {
    const data = fixture("note.changed.event.json");
    const parsed = parseEvent(data);
    expect(JSON.parse(JSON.stringify(parsed))).toEqual(data);
    expectValidAgainstDoc(
      "NoteChangedPayload",
      (data as { payload: unknown }).payload,
    );
  });

  it("system.accessibility_status and system.restart responses round-trip", () => {
    commandRoundTrip(
      "system.accessibility_status",
      "system.accessibility_status.response.json",
      "response",
    );
    commandRoundTrip(
      "system.restart",
      "system.restart.response.json",
      "response",
    );
  });

  it("the emitted JSON Schema document covers all 48 commands and 13 events", () => {
    expect(Object.keys(doc.commands)).toHaveLength(48);
    expect(Object.keys(doc.events)).toHaveLength(13);
    expect(doc.ipcVersion).toBe(1);
  });

  it("validates date-time and uri formats via ajv-formats (AUDIT-33)", () => {
    const validateNote = ajv.getSchema("contracts#/definitions/Note");
    const validateProvider = ajv.getSchema(
      "contracts#/definitions/ProviderInfo",
    );
    expect(validateNote).toBeDefined();
    expect(validateProvider).toBeDefined();

    expect(
      validateNote?.({
        id: "01N8NVQRWG03W400K0YRW0PTWJ",
        rev: 1,
        title: "t",
        body: "b",
        tags: [],
        createdAt: "not-a-timestamp",
        updatedAt: "2026-09-30T00:00:00.000Z",
      }),
    ).toBe(false);

    expect(
      validateProvider?.({
        id: "deepseek",
        kind: "byok",
        name: "DeepSeek",
        baseUrl: "not a valid uri",
        hasKey: false,
      }),
    ).toBe(false);

    expect(
      validateProvider?.({
        id: "deepseek",
        kind: "byok",
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.com",
        hasKey: false,
      }),
    ).toBe(true);
  });

  it("emits $ref for shared definitions and registers EgressDeniedError (AUDIT-33 / AUDIT-36)", () => {
    for (const defName of [
      "Ulid",
      "AccessibilityStatus",
      "AttachmentMime",
      "AttachmentInfo",
      "UpdateStatus",
      "UpdateState",
      "UpdateLeaseKind",
      "ActionItem",
      "ProviderAuthScheme",
      "EgressDeniedError",
    ]) {
      expect(doc.definitions[defName], defName).toBeDefined();
    }

    const noteDef = doc.definitions["Note"] as {
      properties?: Record<string, { $ref?: string }>;
    };
    expect(noteDef.properties?.["id"]?.$ref).toBe("#/definitions/Ulid");

    const updateStatusRes = JSON.stringify(
      doc.definitions["UpdateStatusResponse"],
    );
    expect(updateStatusRes).toContain('"$ref":"#/definitions/UpdateStatus"');

    const actionsListRes = JSON.stringify(
      doc.definitions["ActionsListResponse"],
    );
    expect(actionsListRes).toContain('"$ref":"#/definitions/ActionItem"');

    const neutronError = JSON.stringify(doc.definitions["NeutronError"]);
    expect(neutronError).toContain('"$ref":"#/definitions/EgressDeniedError"');
  });
});
