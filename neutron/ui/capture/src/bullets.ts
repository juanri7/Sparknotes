/**
 * List markers carry on in the capture field, the way Word, Slack and Teams
 * do it. Enter on a line that starts with `- `, `* `, `1. ` or `1) ` starts
 * the next line with the same marker (the next number for a numbered list).
 * Enter on a line that is only a marker removes it and ends the list.
 * The text stays plain: the saved note renders the markers as bullets.
 */
const MARKER = /^(\s*)([-*]|(\d+)([.)]))[ \t]+/;

/**
 * What Enter does at `start..end` in `value`, or `null` for a plain Enter
 * (no marker, a selection, or a caret inside the marker itself).
 */
export function continueList(
  value: string,
  start: number,
  end: number,
): { value: string; caret: number } | null {
  if (start !== end) return null;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const next = value.indexOf("\n", start);
  const lineEnd = next === -1 ? value.length : next;
  const line = value.slice(lineStart, lineEnd);
  const m = MARKER.exec(line);
  if (!m || start < lineStart + m[0].length) return null;
  if (m[0].length === line.length) {
    // Only a marker: the second Enter ends the list.
    return {
      value: value.slice(0, lineStart) + value.slice(lineEnd),
      caret: lineStart,
    };
  }
  const [, indent = "", bullet = "", num, delim] = m;
  const marker =
    num === undefined ? bullet : `${String(Number(num) + 1)}${delim ?? "."}`;
  const insert = `\n${indent}${marker} `;
  return {
    value: value.slice(0, start) + insert + value.slice(end),
    caret: start + insert.length,
  };
}
