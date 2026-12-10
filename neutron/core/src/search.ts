/**
 * core/search — tiny search-query parser and note matcher.
 *
 * Query syntax (one line, whitespace-separated terms):
 * - `word`            text term: substring of title or body (case-insensitive)
 * - `"quoted phrase"` phrase term: contiguous substring (case-insensitive)
 * - `#tag`            tag term: exact tag (case-insensitive)
 * - `-term`           negates any of the above
 *
 * All terms are ANDed; an empty query matches everything. Parsing is
 * lenient: stray `-`/`#` are ignored and an unterminated quote runs to the
 * end of input. Pure functions — the host owns indexing.
 */
import type { Note } from "@neutron/contracts";

export type SearchTermKind = "text" | "phrase" | "tag";

export interface SearchTerm {
  readonly kind: SearchTermKind;
  /** Lowercased match value. */
  readonly value: string;
  readonly negated: boolean;
}

export interface SearchQuery {
  readonly terms: ReadonlyArray<SearchTerm>;
  /** The original query string. */
  readonly raw: string;
}

/** Parse a query string into terms. Never throws. */
export function parseSearchQuery(query: string): SearchQuery {
  const terms: SearchTerm[] = [];
  let i = 0;
  const n = query.length;

  const skipSpaces = (): void => {
    while (i < n && /\s/.test(query[i] ?? "")) i++;
  };

  skipSpaces();
  while (i < n) {
    let negated = false;
    if (query[i] === "-") {
      const next = query[i + 1];
      // Only treat `-` as negation when immediately attached to a non-whitespace token.
      if (next === undefined || /\s/.test(next)) {
        i++;
        skipSpaces();
        continue;
      }
      negated = true;
      i++;
    }
    if (i >= n) break;

    let kind: SearchTermKind = "text";
    let value = "";
    const ch = query[i];
    if (ch === "#") {
      kind = "tag";
      i++;
      const start = i;
      while (i < n && !/\s/.test(query[i] ?? "")) i++;
      value = query.slice(start, i);
    } else if (ch === '"') {
      kind = "phrase";
      i++;
      const start = i;
      const close = query.indexOf('"', i);
      if (close === -1) {
        value = query.slice(start).trimEnd();
        i = n;
      } else {
        value = query.slice(start, close);
        i = close + 1;
      }
    } else {
      const start = i;
      while (i < n && !/\s/.test(query[i] ?? "")) i++;
      value = query.slice(start, i);
    }

    value = value.toLowerCase();
    if (value !== "") {
      terms.push({ kind, value, negated });
    }
    skipSpaces();
  }

  return { terms, raw: query };
}

/** True when the note satisfies every term of the query. */
export function matchesNote(query: SearchQuery, note: Note): boolean {
  if (query.terms.length === 0) return true;

  // Evaluate cheap `#tag` filters first so mismatched notes skip lowercasing title/body.
  let lowerTags: Set<string> | undefined;
  let hasTextTerms = false;
  for (const term of query.terms) {
    if (term.kind !== "tag") {
      hasTextTerms = true;
      continue;
    }
    let hit = false;
    if (note.tags.length > 0) {
      lowerTags ??= new Set(note.tags.map((t) => t.toLowerCase()));
      hit = lowerTags.has(term.value);
    }
    if (term.negated ? hit : !hit) return false;
  }

  if (!hasTextTerms) return true;

  // Match title and body separately (never concatenated) and lowercase each at most once.
  let lowerTitle: string | undefined;
  let lowerBody: string | undefined;
  for (const term of query.terms) {
    if (term.kind === "tag") continue;
    lowerTitle ??= note.title.toLowerCase();
    let hit = lowerTitle.includes(term.value);
    if (!hit) {
      lowerBody ??= note.body.toLowerCase();
      hit = lowerBody.includes(term.value);
    }
    if (term.negated ? hit : !hit) return false;
  }
  return true;
}
