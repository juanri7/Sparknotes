/**
 * Search golden tests (task 11): pin the legacy-reference agreement zone.
 *
 * Provenance: the `expect` sets in `__fixtures__/search-golden.json` were
 * derived from Neutron-current's search semantics, verified from source at
 * `~/workspace/neutron-build/src/model.zig:1895–1915` —
 * case-insensitive substring over `title + "\n" + body`, empty query matches
 * everything, UI caps the list at 200 rows.
 *
 * All three implementations must agree on every reference query:
 * - this test pins core/search (`matchesNote`) against the expected sets;
 * - the Rust store test (`search_golden_reference_queries_agree_with_legacy`
 *   in `host/tauri/src-tauri/src/store/mod.rs`) pins the host FTS5 against
 *   the same fixture via `include_str!`.
 *
 * The reference queries are deliberately plain-text, single- and
 * multi-token, with no `#tag`/quote/negation syntax — that is the overlap
 * where legacy substring semantics, core/search text-term AND semantics, and
 * the host's token-quoted FTS5 AND all agree. Anything richer (`#work`,
 * `"quoted phrase"`, `-negated`) is a documented extension of the legacy
 * behavior, not part of this golden set.
 */
import { describe, expect, it } from "vitest";
import type { Note } from "@neutron/contracts";
import { matchesNote, parseSearchQuery } from "./search.js";
import fixtureJson from "./__fixtures__/search-golden.json";

interface GoldenNote {
  id: string;
  title: string;
  body: string;
  tags: string[];
}
interface GoldenQuery {
  q: string;
  expect: string[];
}
interface GoldenFixture {
  notes: GoldenNote[];
  queries: GoldenQuery[];
}

const fixture: GoldenFixture = fixtureJson;

function toNote(n: GoldenNote): Note {
  // matchesNote only reads title/body/tags; the rest is contract shape.
  return {
    id: n.id,
    rev: 0,
    title: n.title,
    body: n.body,
    tags: n.tags,
    createdAt: "2026-09-30T00:00:00.000Z",
    updatedAt: "2026-09-30T00:00:00.000Z",
  };
}

function matchedIds(q: string): string[] {
  const query = parseSearchQuery(q);
  return fixture.notes
    .filter((n) => matchesNote(query, toNote(n)))
    .map((n) => n.id)
    .sort();
}

describe("search golden reference queries", () => {
  it("matches every legacy-derived expected set", () => {
    for (const { q, expect: expected } of fixture.queries) {
      expect(matchedIds(q), `query ${JSON.stringify(q)}`).toEqual(
        [...expected].sort(),
      );
    }
  });

  it("empty query matches everything (legacy: empty matches all)", () => {
    expect(matchedIds("")).toHaveLength(fixture.notes.length);
  });

  it("search is case-insensitive (legacy: case-insensitive substring)", () => {
    expect(matchedIds("q3")).toEqual(matchedIds("Q3"));
    expect(matchedIds("Planning")).toEqual(matchedIds("planning"));
  });
});
