/**
 * @neutron/core — pure domain logic (AD-2).
 *
 * RULES (enforced by dependency-cruiser + tsc):
 * - May import only @neutron/contracts (and relative files within core).
 * - No I/O, no DOM, no Node builtins, no `@tauri-apps/*`.
 * - `lib` is ES2022 only and `types` is empty, so `document`/`window`/
 *   `process` fail typecheck here.
 */

export interface Note {
  readonly id: string;
  readonly rev: number;
  readonly body: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Pure constructor — no I/O, no clock reads (caller supplies `now`). */
export function createNote(id: string, body: string, now: string): Note {
  return { id, rev: 1, body, createdAt: now, updatedAt: now };
}

/** Pure revision bump — returns a new Note, never mutates. */
export function applyBody(note: Note, body: string, now: string): Note {
  return { ...note, body, rev: note.rev + 1, updatedAt: now };
}

// search — query parsing and note matching (task 11 slice 3; ported from
// task-6-core verbatim — pure functions, host owns indexing).
export { matchesNote, parseSearchQuery } from "./search.js";
export type { SearchQuery, SearchTerm, SearchTermKind } from "./search.js";

// actions — CAP-11 action items: parse from note meta, group by due date,
// toggle/reorder/filter (task 19).
export {
  addDays,
  filterActionItems,
  groupActionItems,
  isDueDate,
  parseActionItems,
  reorderActionItem,
  serializeActionItems,
  toggleActionItem,
} from "./actions.js";
export type { ActionGroup, ActionItem, GroupedActions } from "./actions.js";

// export — documented open format: Markdown + YAML frontmatter per note,
// manifest.json for app data, secrets never exported (task 21, CAP-16).
export {
  EXPORT_FORMAT_VERSION,
  buildManifest,
  markdownToNote,
  noteFilename,
  noteToMarkdown,
  sanitizeFilenameStem,
} from "./export.js";
export type {
  ExportManifest,
  ExportableNote,
  NoteFrontmatter,
  ParsedNote,
} from "./export.js";

// markdown-edit — zero-dependency smart Markdown list & inline formatting
// helpers for plain <textarea> surfaces (Wave 2B / Rich Input Phase 1).
export {
  NEUTRON_ASSET_SCHEME,
  applyMarkdownKeyDown,
  handleMarkdownEnter,
  handleMarkdownIndent,
  handleSmartUrlPaste,
  insertAttachmentMarkdown,
  stripAttachmentMarkdown,
  toggleMarkdownWrap,
} from "./markdown-edit.js";
export type {
  IndentOptions,
  MarkdownKeyInput,
  TextEditResult,
  TextState,
} from "./markdown-edit.js";
