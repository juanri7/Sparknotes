/**
 * Export format golden tests (task 21, CAP-16/FR-36).
 *
 * The open format is pinned here: Markdown + YAML frontmatter per note,
 * `manifest.json` for app data. Round-trip must be lossless.
 */
import { describe, expect, it } from "vitest";
import {
  buildManifest,
  EXPORT_FORMAT_VERSION,
  markdownToNote,
  noteFilename,
  noteToMarkdown,
  sanitizeFilenameStem,
  type ExportableNote,
} from "./export.js";

const NOTE: ExportableNote = {
  id: "01J00000000000000000000001",
  rev: 3,
  title: "Meeting notes: Q4 planning",
  body: "# Q4\n\n- ship it\n- don't break it",
  tags: ["work", "planning"],
  createdAt: "2026-09-01T10:00:00.000Z",
  updatedAt: "2026-09-30T14:00:00.000Z",
};

describe("noteToMarkdown / markdownToNote round-trip", () => {
  it("round-trips a typical note losslessly", () => {
    const md = noteToMarkdown(NOTE);
    expect(md.startsWith("---\n")).toBe(true);
    const { frontmatter, body } = markdownToNote(md);
    expect(frontmatter.id).toBe(NOTE.id);
    expect(frontmatter.title).toBe(NOTE.title);
    expect(frontmatter.createdAt).toBe(NOTE.createdAt);
    expect(frontmatter.updatedAt).toBe(NOTE.updatedAt);
    expect(frontmatter.rev).toBe(NOTE.rev);
    expect(frontmatter.tags).toEqual(NOTE.tags);
    expect(body).toBe(NOTE.body);
  });

  it("handles YAML-hostile titles, tags, and bodies", () => {
    const tricky: ExportableNote = {
      ...NOTE,
      id: "01J00000000000000000000002",
      title: "true: a [bracketed] #tag? yes: no",
      body: "---\nlooks like frontmatter\n---\nbut is body",
      tags: ["a:b", "#hash", "true", "with spaces", "uniçode-ñ"],
      meta: { source: "capture", score: 0.5, nested: { a: [1, 2] } },
    };
    const { frontmatter, body } = markdownToNote(noteToMarkdown(tricky));
    expect(frontmatter.title).toBe(tricky.title);
    expect(frontmatter.tags).toEqual(tricky.tags);
    expect(frontmatter.meta).toEqual(tricky.meta);
    expect(body).toBe(tricky.body);
  });

  it("round-trips empty tags and missing optionals", () => {
    const minimal: ExportableNote = {
      id: "01J00000000000000000000003",
      rev: 1,
      title: "Minimal",
      body: "body",
      tags: [],
      createdAt: "2026-09-01T10:00:00.000Z",
      updatedAt: "2026-09-01T10:00:00.000Z",
    };
    const { frontmatter, body } = markdownToNote(noteToMarkdown(minimal));
    expect(frontmatter.tags).toEqual([]);
    expect(frontmatter.legacyId).toBeUndefined();
    expect(frontmatter.meta).toBeUndefined();
    expect(body).toBe(minimal.body);
  });

  it("rejects files without frontmatter or required fields", () => {
    expect(() => markdownToNote("no frontmatter here")).toThrow(
      /missing YAML frontmatter/,
    );
    expect(() => markdownToNote("---\ntitle: x\n---\nbody")).toThrow(
      /missing required field/,
    );
  });

  it("round-trips tags containing commas, quotes, brackets, reserved literals, and trailing backslashes (AUDIT-13)", () => {
    const commaTags: ExportableNote = { ...NOTE, tags: ["a,b", "c"] };
    expect(markdownToNote(noteToMarkdown(commaTags)).frontmatter.tags).toEqual([
      "a,b",
      "c",
    ]);

    const backslashTags: ExportableNote = {
      ...NOTE,
      tags: [
        "a:b\\",
        "c",
        'q"uote',
        "even\\\\",
        "[x,y]",
        "{z}",
        "~",
        "null",
        "42",
        " pad ",
        "",
      ],
    };
    const serialized = noteToMarkdown(backslashTags);
    expect(markdownToNote(serialized).frontmatter.tags).toEqual(
      backslashTags.tags,
    );

    // Also handles escaped commas inside unquoted or double-quoted flow lists.
    const handEdited =
      "---\n" +
      'id: "01J00000000000000000000001"\n' +
      "title: T\n" +
      'createdAt: "2026-09-01T10:00:00.000Z"\n' +
      'updatedAt: "2026-09-30T14:00:00.000Z"\n' +
      "rev: 1\n" +
      'tags: [a\\,b, "c\\,d", e]\n' +
      "---\n" +
      "body\n";
    expect(markdownToNote(handEdited).frontmatter.tags).toEqual([
      "a,b",
      "c,d",
      "e",
    ]);
  });

  it("round-trips quoted/coloned meta keys, skips undefined values, and resets inMeta on top-level keys (AUDIT-13)", () => {
    const withMeta: ExportableNote = {
      ...NOTE,
      meta: {
        "ns:key": 1,
        'a:b\\"c': "val:with:colons",
        drop: undefined,
      },
    };
    const md = noteToMarkdown(withMeta);
    expect(md).not.toContain("drop");
    const parsed = markdownToNote(md);
    expect(parsed.frontmatter.meta).toEqual({
      "ns:key": 1,
      'a:b\\"c': "val:with:colons",
    });

    // All-undefined meta emits no meta block.
    const onlyUndefined: ExportableNote = {
      ...NOTE,
      meta: { drop: undefined },
    };
    const mdNoMeta = noteToMarkdown(onlyUndefined);
    expect(mdNoMeta).not.toContain("meta:");
    expect(markdownToNote(mdNoMeta).frontmatter.meta).toBeUndefined();

    // A top-level key following the meta block is parsed at top level, not swallowed.
    const topLevelAfterMeta =
      "---\n" +
      'id: "01J00000000000000000000001"\n' +
      "title: T\n" +
      'createdAt: "2026-09-01T10:00:00.000Z"\n' +
      'updatedAt: "2026-09-30T14:00:00.000Z"\n' +
      "rev: 2\n" +
      "tags: []\n" +
      "meta:\n" +
      '  "ns:key": "1"\n' +
      'legacyId: "legacy-99"\n' +
      "---\n" +
      "body\n";
    const afterMeta = markdownToNote(topLevelAfterMeta);
    expect(afterMeta.frontmatter.meta).toEqual({ "ns:key": 1 });
    expect(afterMeta.frontmatter.legacyId).toBe("legacy-99");
  });

  it("preserves trailing newlines in body losslessly across round-trips (AUDIT-13)", () => {
    for (const body of ["hello", "hello\n", "hello\n\n", "", "\n"]) {
      const parsed = markdownToNote(noteToMarkdown({ ...NOTE, body }));
      expect(parsed.body).toBe(body);
    }
  });

  it("parses Windows CRLF-encoded frontmatter and body (AUDIT-13)", () => {
    const lf = noteToMarkdown({ ...NOTE, body: "line 1\nline 2\n" });
    const crlf = lf.replace(/\n/g, "\r\n");
    const parsed = markdownToNote(crlf);
    expect(parsed.frontmatter.id).toBe(NOTE.id);
    expect(parsed.frontmatter.title).toBe(NOTE.title);
    expect(parsed.frontmatter.tags).toEqual(NOTE.tags);
    expect(parsed.body).toBe("line 1\nline 2\n");
  });
});

describe("filenames", () => {
  it("sanitizes titles and disambiguates with the id suffix", () => {
    expect(noteFilename(NOTE)).toBe("meeting-notes-q4-planning-000001.md");
    expect(sanitizeFilenameStem("  ...///  ", "fallback-id")).toBe(
      "fallback-id",
    );
    expect(sanitizeFilenameStem("Café & naïve résumé!", "x")).toBe(
      "café-naïve-résumé",
    );
  });

  it("prefixes Windows DOS reserved device names including before a dot (AUDIT-13)", () => {
    expect(sanitizeFilenameStem("CON.notes", "fallback")).toBe(
      "note-con.notes",
    );
    expect(noteFilename({ ...NOTE, title: "CON.notes" })).toBe(
      "note-con.notes-000001.md",
    );
    for (const name of [
      "CON",
      "prn",
      "Aux",
      "NUL",
      "COM1",
      "com9",
      "LPT1",
      "lpt9",
    ]) {
      expect(sanitizeFilenameStem(name, "fb")).toBe(
        `note-${name.toLowerCase()}`,
      );
      expect(sanitizeFilenameStem(`${name}.draft`, "fb")).toBe(
        `note-${name.toLowerCase()}.draft`,
      );
    }
    expect(sanitizeFilenameStem("console", "fb")).toBe("console");
    expect(sanitizeFilenameStem("COM0", "fb")).toBe("com0");
  });

  it("trims trailing dashes, dots, and whitespace after slicing to max length (AUDIT-13)", () => {
    const dashAt80 = `${"a".repeat(79)}-trailing`;
    expect(sanitizeFilenameStem(dashAt80, "fb")).toBe("a".repeat(79));
    const dotAt80 = `${"a".repeat(79)}.trailing`;
    expect(sanitizeFilenameStem(dotAt80, "fb")).toBe("a".repeat(79));
    const reservedLong = `CON.${"a".repeat(75)}-tail`;
    const stem = sanitizeFilenameStem(reservedLong, "fb");
    expect(stem.startsWith("note-con.")).toBe(true);
    expect(stem.length).toBeLessThanOrEqual(80);
    expect(/[.\-\s]$/.test(stem)).toBe(false);
  });

  it("two notes with the same title get different filenames", () => {
    const a = noteFilename({ ...NOTE, id: "01JAAAAAAAAAAAAAAAAAAAAAAA1" });
    const b = noteFilename({ ...NOTE, id: "01JBBBBBBBBBBBBBBBBBBBBBB2" });
    expect(a).not.toBe(b);
  });
});

describe("manifest", () => {
  it("builds a versioned manifest that declares no secrets", () => {
    const m = buildManifest("2026-09-30T19:00:00.000Z", 42, { a: 1 }, []);
    expect(m.formatVersion).toBe(EXPORT_FORMAT_VERSION);
    expect(m.noteCount).toBe(42);
    expect(m.notesDir).toBe("notes");
    expect(m.secretsExported).toBe(false);
  });
});
