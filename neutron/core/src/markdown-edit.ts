/**
 * Zero-dependency smart Markdown textarea editing helpers (Wave 2B / Rich Input Phase 1).
 *
 * Pure ES2022 functions operating on `{ value, selectionStart, selectionEnd }`
 * — no DOM, no Node builtins, no Tauri APIs (AD-2). Powering `ui/main` now
 * and reusable by `ui/capture` later while keeping capture well under the
 * 100 KB gzip budget.
 */

export interface TextState {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export interface TextEditResult {
  readonly value: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export interface MarkdownKeyInput {
  readonly key: string;
  readonly modKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
}

export interface IndentOptions {
  /**
   * When true (default for Tab / Shift+Tab), only handle when the caret or
   * selection touches a Markdown list line so keyboard focus navigation
   * remains untouched on normal paragraphs.
   */
  readonly listOnly?: boolean;
  readonly tabSize?: number;
}

const TASK_LIST_RE = /^([ \t]*)([-*]) \[( |x|X)\] (.*)$/;
const UNORDERED_LIST_RE = /^([ \t]*)([-*]) (.*)$/;
const ORDERED_LIST_RE = /^([ \t]*)(\d+)\. (.*)$/;
const ANY_LIST_LINE_RE = /^[ \t]*(?:[-*] (?:\[[ xX]\] )?|\d+\. )/;

/** Canonical Markdown image URL scheme for host-managed blobs. */
export const NEUTRON_ASSET_SCHEME = "neutron-asset://";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function lineStartOf(value: string, index: number): number {
  if (index <= 0) return 0;
  const nl = value.lastIndexOf("\n", index - 1);
  return nl === -1 ? 0 : nl + 1;
}

function lineEndOf(value: string, index: number): number {
  const nl = value.indexOf("\n", index);
  return nl === -1 ? value.length : nl;
}

/**
 * Handle `Enter` inside a Markdown list:
 * - `- item`, `* item` -> continues with same indent and bullet marker.
 * - `1. item` -> continues with same indent and incremented number (`2. `).
 * - `- [ ] item` / `- [x] item` -> continues with unchecked `- [ ] `.
 * - Pressing `Enter` on an empty list item exits the list cleanly (strips marker).
 *
 * Returns `null` when the caret is not on a list item (or before the marker),
 * letting the browser insert a regular newline.
 */
export function handleMarkdownEnter(state: TextState): TextEditResult | null {
  const { value, selectionStart, selectionEnd } = state;
  if (selectionStart !== selectionEnd) return null;

  const lineStart = lineStartOf(value, selectionStart);
  const lineEnd = lineEndOf(value, selectionStart);
  const line = value.slice(lineStart, lineEnd);
  const col = selectionStart - lineStart;

  let markerLength = 0;
  let content = "";
  let nextMarker = "";

  const taskMatch = TASK_LIST_RE.exec(line);
  if (taskMatch !== null) {
    const indent = taskMatch[1] ?? "";
    const bullet = taskMatch[2] ?? "-";
    content = taskMatch[4] ?? "";
    markerLength = indent.length + bullet.length + 5; // `${bullet} [ ] `
    nextMarker = `${indent}${bullet} [ ] `;
  } else {
    const unorderedMatch = UNORDERED_LIST_RE.exec(line);
    if (unorderedMatch !== null) {
      const indent = unorderedMatch[1] ?? "";
      const bullet = unorderedMatch[2] ?? "-";
      content = unorderedMatch[3] ?? "";
      markerLength = indent.length + bullet.length + 1; // `${bullet} `
      nextMarker = `${indent}${bullet} `;
    } else {
      const orderedMatch = ORDERED_LIST_RE.exec(line);
      if (orderedMatch !== null) {
        const indent = orderedMatch[1] ?? "";
        const numStr = orderedMatch[2] ?? "1";
        content = orderedMatch[3] ?? "";
        markerLength = indent.length + numStr.length + 2; // `${num}. `
        const nextNum = Number.parseInt(numStr, 10) + 1;
        nextMarker = `${indent}${String(nextNum)}. `;
      } else {
        return null;
      }
    }
  }

  // Caret is inside the indentation or marker itself: keep default newline.
  if (col < markerLength) return null;

  // Empty list item -> exit the list cleanly by stripping the marker.
  if (content.trim() === "") {
    const nextValue = value.slice(0, lineStart) + value.slice(lineEnd);
    return {
      value: nextValue,
      selectionStart: lineStart,
      selectionEnd: lineStart,
    };
  }

  const insertion = `\n${nextMarker}`;
  const nextValue =
    value.slice(0, selectionStart) + insertion + value.slice(selectionEnd);
  const nextPos = selectionStart + insertion.length;
  return {
    value: nextValue,
    selectionStart: nextPos,
    selectionEnd: nextPos,
  };
}

/**
 * Indent or outdent the line(s) covered by the caret or selection.
 *
 * When `options.listOnly` is true (default), returns `null` if none of the
 * covered lines is a Markdown list line so `Tab` / `Shift+Tab` preserve normal
 * keyboard focus navigation outside lists.
 */
export function handleMarkdownIndent(
  state: TextState,
  outdent: boolean,
  options: IndentOptions = {},
): TextEditResult | null {
  const { value, selectionStart, selectionEnd } = state;
  const listOnly = options.listOnly ?? true;
  const tabSize = options.tabSize ?? 2;
  const indentUnit = " ".repeat(tabSize);

  const blockStart = lineStartOf(value, selectionStart);
  const effectiveEnd =
    selectionEnd > selectionStart && value[selectionEnd - 1] === "\n"
      ? selectionEnd - 1
      : selectionEnd;
  const blockEnd = lineEndOf(value, effectiveEnd);
  const block = value.slice(blockStart, blockEnd);
  const lines = block.split("\n");

  if (listOnly) {
    const touchesList = lines.some((line) => ANY_LIST_LINE_RE.test(line));
    if (!touchesList) return null;
  }

  let newSelectionStart = selectionStart;
  let newSelectionEnd = selectionEnd;
  let offset = blockStart;
  let totalDelta = 0;

  const updatedLines = lines.map((line, index) => {
    const lineStart = offset;
    offset += line.length + 1;

    if (!outdent) {
      const added = indentUnit.length;
      if (index === 0) {
        newSelectionStart = selectionStart + added;
      }
      totalDelta += added;
      return indentUnit + line;
    }

    let removed = 0;
    if (line.startsWith("\t")) {
      removed = 1;
    } else {
      while (removed < tabSize && line[removed] === " ") {
        removed += 1;
      }
    }

    if (index === 0) {
      const relStart = selectionStart - lineStart;
      newSelectionStart = lineStart + Math.max(0, relStart - removed);
    }
    totalDelta -= removed;
    return line.slice(removed);
  });

  if (selectionStart === selectionEnd) {
    newSelectionEnd = newSelectionStart;
  } else {
    // Clamp selectionEnd so outdenting the last line never shifts it before that line's start.
    const lastLineOrigStart = blockEnd - (lines[lines.length - 1]?.length ?? 0);
    const shiftedEnd = selectionEnd + totalDelta;
    const lastLineNewStart =
      lastLineOrigStart +
      (totalDelta -
        (() => {
          const last = lines[lines.length - 1] ?? "";
          if (!outdent) return indentUnit.length;
          if (last.startsWith("\t")) return -1;
          let r = 0;
          while (r < tabSize && last[r] === " ") r += 1;
          return -r;
        })());
    newSelectionEnd = Math.max(
      newSelectionStart,
      selectionEnd > effectiveEnd
        ? shiftedEnd
        : Math.max(lastLineNewStart, shiftedEnd),
    );
  }

  const nextValue =
    value.slice(0, blockStart) +
    updatedLines.join("\n") +
    value.slice(blockEnd);

  return {
    value: nextValue,
    selectionStart: newSelectionStart,
    selectionEnd: newSelectionEnd,
  };
}

function countTrailing(text: string, ch: string): number {
  let n = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === ch; i--) n += 1;
  return n;
}

function countLeading(text: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < text.length && text[i] === ch; i++) n += 1;
  return n;
}

function hasExactOutsideMarker(
  before: string,
  after: string,
  marker: string,
): boolean {
  if (!before.endsWith(marker) || !after.startsWith(marker)) return false;
  // Distinguish `*italic*` from `**bold**` while still allowing `***bold italic***`.
  if (marker === "*") {
    return (
      countTrailing(before, "*") % 2 === 1 && countLeading(after, "*") % 2 === 1
    );
  }
  return true;
}

function hasExactInsideMarker(selected: string, marker: string): boolean {
  if (selected.length < marker.length * 2) return false;
  if (!selected.startsWith(marker) || !selected.endsWith(marker)) return false;
  if (marker === "*") {
    return (
      countLeading(selected, "*") % 2 === 1 &&
      countTrailing(selected, "*") % 2 === 1
    );
  }
  return true;
}

/**
 * Toggle an inline Markdown wrapper (`**`, `*`, `~~`) around the selection or
 * insert an empty pair at the collapsed caret.
 */
export function toggleMarkdownWrap(
  state: TextState,
  marker: string,
): TextEditResult {
  const { value, selectionStart, selectionEnd } = state;
  const before = value.slice(0, selectionStart);
  const selected = value.slice(selectionStart, selectionEnd);
  const after = value.slice(selectionEnd);
  const mLen = marker.length;

  // Unwrap when the marker immediately surrounds the selection.
  if (hasExactOutsideMarker(before, after, marker)) {
    return {
      value: before.slice(0, -mLen) + selected + after.slice(mLen),
      selectionStart: selectionStart - mLen,
      selectionEnd: selectionEnd - mLen,
    };
  }

  // Unwrap when the selection itself includes the surrounding markers.
  if (hasExactInsideMarker(selected, marker)) {
    const inner = selected.slice(mLen, -mLen);
    return {
      value: before + inner + after,
      selectionStart,
      selectionEnd: selectionStart + inner.length,
    };
  }

  // Wrap selection (or insert empty pair with caret between markers).
  const nextValue = before + marker + selected + marker + after;
  return {
    value: nextValue,
    selectionStart: selectionStart + mLen,
    selectionEnd: selectionEnd + mLen,
  };
}

function isHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    if (parsed.hostname === "") return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Smart URL paste: pasting an `http://` or `https://` URL onto a non-empty
 * non-URL selection converts it into `[selection](url)`.
 */
export function handleSmartUrlPaste(
  state: TextState,
  pastedText: string,
): TextEditResult | null {
  const { value, selectionStart, selectionEnd } = state;
  if (selectionStart >= selectionEnd) return null;

  const url = isHttpUrl(pastedText);
  if (url === null) return null;

  const selected = value.slice(selectionStart, selectionEnd);
  if (selected.trim() === "" || isHttpUrl(selected) !== null) return null;

  const link = `[${selected}](${url})`;
  const nextValue =
    value.slice(0, selectionStart) + link + value.slice(selectionEnd);
  const caret = selectionStart + link.length;
  return {
    value: nextValue,
    selectionStart: caret,
    selectionEnd: caret,
  };
}

/**
 * Unified keyboard dispatcher for smart Markdown textarea shortcuts:
 * - `Enter`: continue/increment/exit list items.
 * - `Tab` / `Shift+Tab`: indent/outdent list lines (preserves focus tabbing elsewhere).
 * - `Mod+]` / `Mod+[`: indent/outdent current/selected lines anywhere.
 * - `Mod+B`: bold `**...**`.
 * - `Mod+I`: italic `*...*`.
 * - `Mod+Shift+X`: strikethrough `~~...~~`.
 *
 * Respects IME composition (`isComposing`) and never intercepts `Mod+Enter`
 * or shell navigation keys.
 */
export function applyMarkdownKeyDown(
  state: TextState,
  input: MarkdownKeyInput,
): TextEditResult | null {
  if (input.isComposing || input.altKey) return null;

  const { key, modKey, shiftKey } = input;
  const lower = key.toLowerCase();

  if (key === "Enter" && !modKey && !shiftKey) {
    return handleMarkdownEnter(state);
  }

  if (key === "Tab" && !modKey) {
    return handleMarkdownIndent(state, shiftKey, { listOnly: true });
  }

  if (modKey && !shiftKey && key === "]") {
    return handleMarkdownIndent(state, false, { listOnly: false });
  }

  if (modKey && !shiftKey && key === "[") {
    return handleMarkdownIndent(state, true, { listOnly: false });
  }

  if (modKey && !shiftKey && lower === "b") {
    return toggleMarkdownWrap(state, "**");
  }

  if (modKey && !shiftKey && lower === "i") {
    return toggleMarkdownWrap(state, "*");
  }

  if (modKey && shiftKey && lower === "x") {
    return toggleMarkdownWrap(state, "~~");
  }

  return null;
}

/**
 * Insert `![image](neutron-asset://<id>)` at the caret/selection cleanly.
 */
export function insertAttachmentMarkdown(
  state: TextState,
  attachmentId: string,
  alt = "image",
): TextEditResult {
  const { value, selectionStart, selectionEnd } = state;
  const snippet = `![${alt}](${NEUTRON_ASSET_SCHEME}${attachmentId})`;
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  const needsLeadingSpace = before.length > 0 && !/[\s([]$/.test(before);
  const prefix = needsLeadingSpace ? "\n" : "";
  const inserted = `${prefix}${snippet}`;
  const nextValue = before + inserted + after;
  const caret = selectionStart + inserted.length;
  return {
    value: nextValue,
    selectionStart: caret,
    selectionEnd: caret,
  };
}

/**
 * Remove Markdown image references targeting a deleted attachment ULID and
 * collapse any double blank line left behind.
 */
export function stripAttachmentMarkdown(
  body: string,
  attachmentId: string,
): string {
  if (!ULID_RE.test(attachmentId)) return body;
  const escaped = attachmentId;
  const re = new RegExp(
    `!\\[[^\\]]*\\]\\(${NEUTRON_ASSET_SCHEME}${escaped}\\)`,
    "g",
  );
  return body
    .replace(re, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
}
