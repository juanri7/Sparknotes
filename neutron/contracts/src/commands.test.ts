import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  COMMAND_NAMES,
  CommandRegistry,
  PlatformInfoSchema,
  RESERVED_COMMAND_DOMAINS,
  SettingsPatchSchema,
  SettingsSchema,
  toHandlerName,
} from "./commands.js";

describe("CommandRegistry", () => {
  it("registers all 48 commands", () => {
    expect(COMMAND_NAMES).toHaveLength(48);
  });

  it("actions.create takes a note, a text and an optional date-shaped due", () => {
    const { request } = CommandRegistry["actions.create"];
    const noteId = "01K6N9T5QZ0000000000000001";
    expect(request.safeParse({ noteId, text: "Call Bob" }).success).toBe(true);
    expect(
      request.safeParse({ noteId, text: "Call Bob", due: "2026-12-09" })
        .success,
    ).toBe(true);
    expect(request.safeParse({ noteId, text: "" }).success).toBe(false);
    expect(request.safeParse({ noteId, text: "x", due: "Dec 9" }).success).toBe(
      false,
    );
  });

  it("main.pin takes and answers whether Open Spark only shows", () => {
    const entry = CommandRegistry["main.pin"];
    expect(entry.request.parse({ pinned: true })).toEqual({ pinned: true });
    expect(entry.request.safeParse({}).success).toBe(false);
    expect(entry.result.parse({ ok: true, value: { pinned: false } })).toEqual({
      ok: true,
      value: { pinned: false },
    });
  });

  it("companion.copy_gif takes the GIF and a PNG as base64, and answers empty", () => {
    const entry = CommandRegistry["companion.copy_gif"];
    expect(
      entry.request.parse({ gifBase64: "R0lG", pngBase64: "iVBO" }),
    ).toEqual({ gifBase64: "R0lG", pngBase64: "iVBO" });
    expect(
      entry.request.safeParse({ gifBase64: "", pngBase64: "iVBO" }).success,
    ).toBe(false);
    expect(
      entry.request.safeParse({ gifBase64: "R0lG", pngBase64: "" }).success,
    ).toBe(false);
    expect(entry.result.parse({ ok: true, value: {} })).toEqual({
      ok: true,
      value: {},
    });
  });

  it("uses <domain>.<verb> names only", () => {
    for (const name of COMMAND_NAMES) {
      // Task 16: verbs may contain underscores (`system.open_settings`);
      // the dot still separates exactly one domain from one verb.
      expect(name).toMatch(/^[a-z]+\.[a-z_]+$/);
    }
  });

  it("never uses reserved future domains", () => {
    for (const name of COMMAND_NAMES) {
      const domain = name.split(".")[0] as string;
      expect(RESERVED_COMMAND_DOMAINS as readonly string[]).not.toContain(
        domain,
      );
    }
  });

  it("every command result parses both ok and err shapes", () => {
    for (const name of COMMAND_NAMES) {
      const entry: { result: z.ZodType<{ ok: boolean }> } =
        CommandRegistry[name];
      const err = entry.result.parse({
        ok: false,
        error: { class: "cancelled" },
      });
      expect(err.ok).toBe(false);
    }
  });

  it("note.set_color takes one of the eight colors, or null to clear, and answers the note", () => {
    const entry = CommandRegistry["note.set_color"];
    const id = "01N8NVQRWG03W400K0YRW0PTWJ";
    expect(entry.request.parse({ id, color: "teal" })).toEqual({
      id,
      color: "teal",
    });
    expect(entry.request.parse({ id, color: null })).toEqual({
      id,
      color: null,
    });
    expect(entry.request.safeParse({ id, color: "magenta" }).success).toBe(
      false,
    );
    expect(entry.request.safeParse({ id }).success).toBe(false);
  });

  it("settings name the colors, and a patch can rename some of them", () => {
    expect(
      SettingsPatchSchema.parse({ colorNames: { orange: "Q1 launch" } }),
    ).toEqual({ colorNames: { orange: "Q1 launch" } });
    // Only the eight colors have names; anything else is dropped.
    expect(SettingsPatchSchema.parse({ colorNames: { magenta: "x" } })).toEqual(
      { colorNames: {} },
    );
  });

  it("note.create accepts a minimal payload", () => {
    const entry = CommandRegistry["note.create"];
    expect(entry.request.parse({ body: "hello" })).toEqual({ body: "hello" });
  });

  it("note.create rejects an empty body-less payload", () => {
    const entry = CommandRegistry["note.create"];
    expect(entry.request.safeParse({}).success).toBe(false);
  });

  it("hotkey.rebind requires at least one binding (PF-2: N bindings)", () => {
    const entry = CommandRegistry["hotkey.rebind"];
    expect(entry.request.safeParse({ bindings: [] }).success).toBe(false);
    const ok = entry.request.parse({
      bindings: [
        { id: "quick", action: "capture.quick", keys: "Ctrl+Space" },
        { id: "open", action: "app.toggle", keys: "Ctrl+F2" },
      ],
    });
    expect(ok.bindings).toHaveLength(2);
  });

  it("a hotkey binding's action is capture.quick or app.toggle", () => {
    const entry = CommandRegistry["hotkey.rebind"];
    expect(
      entry.request.safeParse({
        bindings: [{ id: "x", action: "capture.inbox", keys: "F4" }],
      }).success,
    ).toBe(false);
  });

  it("settings.update still accepts beta's carry-over stamp (H18)", () => {
    expect(
      SettingsPatchSchema.parse({
        carryoverCompletedAt: "2026-10-06T00:00:00Z",
      }),
    ).toEqual({ carryoverCompletedAt: "2026-10-06T00:00:00Z" });
  });

  it("app.platform is os-gated to macos/windows", () => {
    const entry = CommandRegistry["app.platform"];
    const platform = {
      os: "windows",
      arch: "x86_64",
      appVersion: "0.1.0",
      modGlyphs: { mod: "Ctrl", alt: "Alt", shift: "Shift" },
      trayName: "Neutron",
      credentialStoreName: "Credential Manager",
      windowControlsSide: "right",
      hasMacHotkeyOnboarding: false,
    };
    const ok = entry.result.parse({ ok: true, value: platform });
    expect(ok.ok).toBe(true);
    // AD-10 is retired (no glass in v1): the capability is gone for good.
    expect(Object.keys(PlatformInfoSchema.shape)).not.toContain(
      "nativeGlassAvailable",
    );
    expect(
      entry.result.safeParse({
        ok: true,
        value: { ...platform, os: "linux" },
      }).success,
    ).toBe(false);
  });

  it("system.accessibility_status validates granted/denied/not_applicable", () => {
    const entry = CommandRegistry["system.accessibility_status"];
    expect(entry.request.parse({})).toEqual({});
    for (const status of ["granted", "denied", "not_applicable"]) {
      expect(
        entry.result.safeParse({ ok: true, value: { status } }).success,
      ).toBe(true);
    }
    expect(
      entry.result.safeParse({ ok: true, value: { status: "unknown" } })
        .success,
    ).toBe(false);
  });

  it("system.restart returns restarted: true", () => {
    const entry = CommandRegistry["system.restart"];
    expect(entry.request.parse({})).toEqual({});
    expect(
      entry.result.safeParse({ ok: true, value: { restarted: true } }).success,
    ).toBe(true);
    expect(
      entry.result.safeParse({ ok: true, value: { restarted: false } }).success,
    ).toBe(false);
  });

  it("note.list_deleted and note.purge validate trash payloads", () => {
    const id = "01N8NVQRWG03W400K0YRW0PTWJ";
    const listEntry = CommandRegistry["note.list_deleted"];
    expect(listEntry.request.parse({})).toEqual({});
    const listed = listEntry.result.parse({
      ok: true,
      value: {
        notes: [
          {
            id,
            title: "Trashed note",
            snippet: "some body preview",
            deletedAt: "2026-09-30T12:00:00.000Z",
            daysRemaining: 28,
          },
        ],
      },
    });
    expect(listed.ok).toBe(true);

    const purgeEntry = CommandRegistry["note.purge"];
    expect(purgeEntry.request.parse({ id })).toEqual({ id });
    expect(purgeEntry.request.parse({ all: true })).toEqual({ all: true });
    expect(purgeEntry.request.safeParse({ id: "not-a-ulid" }).success).toBe(
      false,
    );
    expect(purgeEntry.result.parse({ ok: true, value: { purged: 2 } }).ok).toBe(
      true,
    );
  });

  it("relations.suggest and relations.query validate payloads (Wave 4A)", () => {
    const noteId = "01N8NVQRWG03W400K0YRW0PTWK";
    const suggest = CommandRegistry["relations.suggest"];
    expect(suggest.request.parse({ kind: "project", prefix: "fi" })).toEqual({
      kind: "project",
      prefix: "fi",
    });
    expect(
      suggest.request.safeParse({ kind: "tag", prefix: "fi" }).success,
    ).toBe(false);
    expect(
      suggest.request.safeParse({ kind: "person", prefix: "x".repeat(65) })
        .success,
    ).toBe(false);
    expect(
      suggest.result.parse({
        ok: true,
        value: {
          items: [
            { key: "finance", label: "finance", count: 3 },
            { key: "q3-plan", label: "Q3 plan", count: 0, noteId },
          ],
        },
      }).ok,
    ).toBe(true);
    expect(
      suggest.result.safeParse({
        ok: true,
        value: { items: [{ key: "", label: "", count: 0 }] },
      }).success,
    ).toBe(false);

    const query = CommandRegistry["relations.query"];
    expect(
      query.request.parse({ targetKind: "note", targetKey: noteId }),
    ).toEqual({ targetKind: "note", targetKey: noteId });
    expect(
      query.request.safeParse({ targetKind: "project", targetKey: "" }).success,
    ).toBe(false);
    expect(
      query.result.parse({
        ok: true,
        value: {
          notes: [
            {
              noteId,
              noteTitle: "Q3 plan",
              updatedAt: "2026-12-06T00:00:00.000Z",
            },
          ],
          blocks: [
            {
              noteId,
              noteTitle: "Q3 plan",
              blockIndex: 2,
              blockSnippet: "ask",
            },
          ],
        },
      }).ok,
    ).toBe(true);
    expect(
      query.result.safeParse({
        ok: true,
        value: {
          notes: [],
          blocks: [{ noteId, noteTitle: "", blockIndex: -1, blockSnippet: "" }],
        },
      }).success,
    ).toBe(false);
  });

  it("capture.save carries up to eight allowlisted pasted images", () => {
    const save = CommandRegistry["capture.save"].request;
    const png = { mime: "image/png", dataBase64: "iVBORw0KGgo=" };
    expect(save.safeParse({ body: "", attachments: [png] }).success).toBe(true);
    expect(save.safeParse({ body: "plain" }).success).toBe(true);
    expect(
      save.safeParse({
        body: "",
        attachments: Array.from({ length: 9 }, () => png),
      }).success,
    ).toBe(false);
    expect(
      save.safeParse({
        body: "",
        attachments: [{ mime: "image/svg+xml", dataBase64: "PHN2Zz4=" }],
      }).success,
    ).toBe(false);
    expect(
      save.safeParse({
        body: "",
        attachments: [{ mime: "image/png", dataBase64: "" }],
      }).success,
    ).toBe(false);
  });

  it("attachment.put, attachment.list, and attachment.delete validate payloads", () => {
    const id = "01N8NVQRWG03W400K0YRW0PTWJ";
    const noteId = "01N8NVQRWG03W400K0YRW0PTWK";
    const putEntry = CommandRegistry["attachment.put"];
    expect(
      putEntry.request.parse({
        noteId,
        mime: "image/png",
        dataBase64: "iVBORw0KGgo=",
        width: 100,
        height: 50,
      }),
    ).toEqual({
      noteId,
      mime: "image/png",
      dataBase64: "iVBORw0KGgo=",
      width: 100,
      height: 50,
    });
    expect(
      putEntry.request.safeParse({
        noteId,
        mime: "image/svg+xml",
        dataBase64: "PHN2Zz4=",
      }).success,
    ).toBe(false);
    expect(
      putEntry.result.parse({
        ok: true,
        value: {
          id,
          url: `neutron-asset://${id}`,
          mime: "image/png",
          byteSize: 8,
        },
      }).ok,
    ).toBe(true);

    const listEntry = CommandRegistry["attachment.list"];
    expect(listEntry.request.parse({ noteId })).toEqual({ noteId });
    expect(
      listEntry.result.parse({
        ok: true,
        value: {
          attachments: [
            {
              id,
              noteId,
              mime: "image/webp",
              byteSize: 42,
              sha256: "a".repeat(64),
              url: `neutron-asset://${id}`,
              createdAt: "2026-09-30T12:00:00.000Z",
            },
          ],
        },
      }).ok,
    ).toBe(true);

    const deleteEntry = CommandRegistry["attachment.delete"];
    expect(deleteEntry.request.parse({ id })).toEqual({ id });
    expect(deleteEntry.request.safeParse({ id: "../evil" }).success).toBe(
      false,
    );
    expect(
      deleteEntry.result.parse({ ok: true, value: { id, deleted: true } }).ok,
    ).toBe(true);
  });
});

describe("toHandlerName", () => {
  it("replaces dots with underscores for representative commands", () => {
    const cases: Record<string, string> = {
      "note.create": "note_create",
      "capture.save": "capture_save",
      "note.set_color": "note_set_color",
      "system.open_settings": "system_open_settings",
      "app.platform": "app_platform",
    };
    for (const [command, handler] of Object.entries(cases)) {
      expect(toHandlerName(command)).toBe(handler);
    }
  });

  it("maps every registered command to a valid Rust identifier", () => {
    for (const name of COMMAND_NAMES) {
      const handler = toHandlerName(name);
      expect(handler).toBe(name.replace(/\./g, "_"));
      expect(handler).toMatch(/^[a-z]+(_[a-z]+)+$/);
    }
  });
});

/**
 * Appearance, motion and default provider (H7 + H11). Additive and optional:
 * a settings doc written before they existed still parses, and no
 * doc_version bump rides with them.
 */
describe("settings appearance fields", () => {
  const base = {
    version: 1 as const,
    rev: 2,
    hotkeys: [],
    providers: [],
  };

  it("an older settings doc without the new keys still parses", () => {
    expect(SettingsSchema.safeParse(base).success).toBe(true);
  });

  it("keeps Mur's look and prestige", () => {
    const s = {
      ...base,
      prestige: 3,
      murLook: { color: "bubblegum", head: "appleStem" },
    };
    expect(SettingsSchema.parse(s)).toMatchObject({
      prestige: 3,
      murLook: { color: "bubblegum", head: "appleStem" },
    });
    expect(
      SettingsPatchSchema.parse({
        prestige: 1,
        murLook: { mood: "surprised" },
      }),
    ).toEqual({
      prestige: 1,
      murLook: { mood: "surprised" },
    });
    expect(SettingsSchema.safeParse({ ...base, prestige: 11 }).success).toBe(
      false,
    );
    expect(SettingsSchema.safeParse({ ...base, prestige: -1 }).success).toBe(
      false,
    );
    expect(SettingsSchema.safeParse({ ...base, prestige: 1.5 }).success).toBe(
      false,
    );
    expect(
      SettingsSchema.safeParse({ ...base, murLook: { head: "" } }).success,
    ).toBe(false);
    // A slot a newer build adds survives this one (the look is written whole).
    expect(
      SettingsSchema.parse({ ...base, murLook: { edge: "gold" } }).murLook,
    ).toEqual({ edge: "gold" });
  });

  it("accepts every new key, each appearance field optional", () => {
    const full = {
      ...base,
      appearance: {
        textStep: 3,
        density: "compact",
        theme: "system",
        skin: "gallery",
      },
      motion: "reduced",
      defaultProviderId: "deepseek",
    };
    expect(SettingsSchema.safeParse(full).success).toBe(true);
    expect(
      SettingsSchema.safeParse({ ...base, appearance: { theme: "dark" } })
        .success,
    ).toBe(true);
    expect(SettingsSchema.safeParse({ ...base, appearance: {} }).success).toBe(
      true,
    );
  });

  it("rejects out-of-range or unknown appearance values", () => {
    const bad: unknown[] = [
      { textStep: 0 },
      { textStep: 6 },
      { textStep: 2.5 },
      { density: "spacious" },
      { theme: "sepia" },
      { skin: "studio" },
    ];
    for (const appearance of bad) {
      expect(
        SettingsSchema.safeParse({ ...base, appearance }).success,
        JSON.stringify(appearance),
      ).toBe(false);
    }
    expect(SettingsSchema.safeParse({ ...base, motion: "full" }).success).toBe(
      false,
    );
    expect(
      SettingsSchema.safeParse({ ...base, defaultProviderId: "" }).success,
    ).toBe(false);
    // Wave 3A: Instrument is a skin and Tally a companion; Studio / Puni stay parked.
    expect(
      SettingsSchema.safeParse({
        ...base,
        appearance: { skin: "instrument" },
        companion: "tally",
      }).success,
    ).toBe(true);
    expect(
      SettingsSchema.safeParse({ ...base, companion: "puni" }).success,
    ).toBe(false);
  });

  it("SettingsPatch carries the same keys", () => {
    expect(
      SettingsPatchSchema.safeParse({
        appearance: { textStep: 5, theme: "light" },
        motion: "system",
        defaultProviderId: "deepseek",
      }).success,
    ).toBe(true);
    expect(
      SettingsPatchSchema.safeParse({ appearance: { textStep: 9 } }).success,
    ).toBe(false);
  });
});
