import { describe, expect, it } from "vitest";
import type { Note } from "@neutron/contracts";
import { matchesNote, parseSearchQuery } from "./search.js";

// Ported from task-6-core; the ./note.js constructor isn't composed into
// this branch yet, so the fixture note is built as a contract Note directly.
// matchesNote only reads title/body/tags.
function note(): Note {
  return {
    id: "01K6N9TEST0000000000000000",
    rev: 1,
    title: "Garden hose research",
    body: "The Eley polyurethane hose is 50 ft.",
    tags: ["shopping", "garden"],
    createdAt: "2026-09-29T12:00:00.000Z",
    updatedAt: "2026-09-29T12:00:00.000Z",
  };
}

describe("parseSearchQuery", () => {
  it("parses bare words as text terms", () => {
    const q = parseSearchQuery("hose 50");
    expect(q.terms).toEqual([
      { kind: "text", value: "hose", negated: false },
      { kind: "text", value: "50", negated: false },
    ]);
  });

  it("parses #tags, quoted phrases, and negation", () => {
    const q = parseSearchQuery('#garden "polyurethane hose" -eley');
    expect(q.terms).toEqual([
      { kind: "tag", value: "garden", negated: false },
      { kind: "phrase", value: "polyurethane hose", negated: false },
      { kind: "text", value: "eley", negated: true },
    ]);
  });

  it("supports negated tags and phrases", () => {
    const q = parseSearchQuery('-#work -"exact phrase"');
    expect(q.terms).toEqual([
      { kind: "tag", value: "work", negated: true },
      { kind: "phrase", value: "exact phrase", negated: true },
    ]);
  });

  it("lowercases values and tolerates an unterminated quote", () => {
    const q = parseSearchQuery('"HOSE test');
    expect(q.terms).toEqual([
      { kind: "phrase", value: "hose test", negated: false },
    ]);
  });

  it("ignores stray dashes and hashes, keeps the raw query", () => {
    const q = parseSearchQuery("  - #  ");
    expect(q.terms).toEqual([]);
    expect(q.raw).toBe("  - #  ");
  });

  it("does not treat a standalone dash separated by whitespace as negation (AUDIT-27)", () => {
    const q = parseSearchQuery("Q3 - planning");
    expect(q.terms).toEqual([
      { kind: "text", value: "q3", negated: false },
      { kind: "text", value: "planning", negated: false },
    ]);
  });
});

describe("matchesNote", () => {
  it("matches text against title and body, case-insensitively", () => {
    const n = note();
    expect(matchesNote(parseSearchQuery("hose"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("ELEY"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("sprinkler"), n)).toBe(false);
  });

  it("matches phrases as contiguous text", () => {
    const n = note();
    expect(matchesNote(parseSearchQuery('"polyurethane hose"'), n)).toBe(true);
    expect(matchesNote(parseSearchQuery('"hose polyurethane"'), n)).toBe(false);
  });

  it("matches title and body separately without spanning the boundary (AUDIT-27)", () => {
    const n = note();
    expect(matchesNote(parseSearchQuery('"research\nThe"'), n)).toBe(false);
    expect(
      matchesNote(parseSearchQuery("Q3 - planning"), {
        ...n,
        title: "Q3 planning",
      }),
    ).toBe(true);
  });

  it("evaluates #tag filters before touching body and lowercases title/body at most once (AUDIT-36)", () => {
    let titleReads = 0;
    let bodyReads = 0;
    const base = note();
    const instrumented: Note = {
      ...base,
      get title() {
        titleReads += 1;
        return base.title;
      },
      get body() {
        bodyReads += 1;
        return base.body;
      },
    };

    // Tag mismatch short-circuits without ever reading title or body.
    expect(
      matchesNote(parseSearchQuery("#work eley polyurethane"), instrumented),
    ).toBe(false);
    expect(titleReads).toBe(0);
    expect(bodyReads).toBe(0);

    // Matching multiple body terms reads title and body at most once each.
    expect(
      matchesNote(
        parseSearchQuery("#garden eley polyurethane 50"),
        instrumented,
      ),
    ).toBe(true);
    expect(titleReads).toBe(1);
    expect(bodyReads).toBe(1);

    // Matching only in title never reads body.
    titleReads = 0;
    bodyReads = 0;
    expect(
      matchesNote(parseSearchQuery("garden hose research"), instrumented),
    ).toBe(true);
    expect(titleReads).toBe(1);
    expect(bodyReads).toBe(0);
  });

  it("matches tags exactly (case-insensitive)", () => {
    const n = note();
    expect(matchesNote(parseSearchQuery("#garden"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("#GARDEN"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("#work"), n)).toBe(false);
  });

  it("applies negation and ANDs all terms", () => {
    const n = note();
    expect(matchesNote(parseSearchQuery("hose -sprinkler"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("hose -eley"), n)).toBe(false);
    expect(matchesNote(parseSearchQuery("#garden #shopping"), n)).toBe(true);
    expect(matchesNote(parseSearchQuery("#garden #work"), n)).toBe(false);
  });

  it("matches everything on an empty query", () => {
    expect(matchesNote(parseSearchQuery(""), note())).toBe(true);
    expect(matchesNote(parseSearchQuery("   "), note())).toBe(true);
  });
});
