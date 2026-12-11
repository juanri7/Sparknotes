/**
 * How the palette finds and shows a match (EXPERIENCE.md Component Patterns >
 * Command palette): fuzzy to find, but it highlights only the contiguous match,
 * never scattered letters. Pure.
 */

export interface Match {
  /** The highlighted slice of the label: `label.slice(from, to)`. Empty (from === to) when nothing contiguous matched. */
  from: number;
  to: number;
  /** Lower is better: 0 label prefix, 1 word start, 2 inside a word, 3 every word, 4 letters in order. */
  tier: number;
}

const isWordStart = (lower: string, i: number): boolean =>
  i === 0 || /[^a-z0-9]/.test(lower.charAt(i - 1));

/**
 * Where `query` sits in `label`, or null. A substring is the best kind of match
 * (a prefix first, then a word start, then anywhere). Several words match when
 * each is somewhere in the label, and letters in order match last; those two
 * highlight only a contiguous piece (a whole word, or a run of two or more letters).
 */
export function matchLabel(
  label: string,
  query: string,
  { loose = true }: { loose?: boolean } = {},
): Match | null {
  const needle = query.trim().toLowerCase();
  if (needle === "") return null;
  const lower = label.toLowerCase();

  const at = lower.indexOf(needle);
  if (at >= 0) {
    return {
      from: at,
      to: at + needle.length,
      tier: at === 0 ? 0 : isWordStart(lower, at) ? 1 : 2,
    };
  }
  if (!loose) return null;

  const words = needle.split(/\s+/);
  if (words.length > 1 && words.every((w) => lower.includes(w))) {
    const first = lower.indexOf(words[0] ?? "");
    return { from: first, to: first + (words[0]?.length ?? 0), tier: 3 };
  }

  // Letters in order; keep the longest run that sat together.
  const letters = needle.replace(/\s+/g, "");
  let pos = -1;
  let run = { from: 0, to: 0 };
  let cur = { from: 0, to: 0 };
  for (const ch of letters) {
    const next = lower.indexOf(ch, pos + 1);
    if (next < 0) return null;
    cur =
      next === pos + 1 && cur.to > cur.from
        ? { from: cur.from, to: next + 1 }
        : { from: next, to: next + 1 };
    if (cur.to - cur.from > run.to - run.from) run = cur;
    pos = next;
  }
  return run.to - run.from >= 2
    ? { ...run, tier: 4 }
    : { from: 0, to: 0, tier: 4 };
}

/** `Action: call` filters to the Actions group; the rest is the filter. */
export function parseQuery(raw: string): {
  actionsOnly: boolean;
  query: string;
} {
  const m = /^\s*actions?:\s*/i.exec(raw);
  return m
    ? { actionsOnly: true, query: raw.slice(m[0].length) }
    : { actionsOnly: false, query: raw };
}

/** Keeps the items that match, best first (stable among equals), each with its highlight. */
export function rank<T>(
  items: readonly T[],
  query: string,
  label: (item: T) => string,
  options?: { loose?: boolean },
): { item: T; match: Match | null }[] {
  if (query.trim() === "") return items.map((item) => ({ item, match: null }));
  const hits: { item: T; match: Match; i: number }[] = [];
  items.forEach((item, i) => {
    const match = matchLabel(label(item), query, options);
    if (match) hits.push({ item, match, i });
  });
  return hits
    .sort(
      (a, b) =>
        a.match.tier - b.match.tier ||
        (a.match.tier < 3 ? a.match.from - b.match.from : 0) ||
        a.i - b.i,
    )
    .map(({ item, match }) => ({ item, match }));
}
