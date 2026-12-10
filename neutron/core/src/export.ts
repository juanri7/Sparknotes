/**
 * Export format (task 21, CAP-16/FR-36).
 *
 * Pure TypeScript: the documented open export format. Notes serialize to
 * Markdown files with YAML frontmatter (one file per note); app data goes
 * to `manifest.json`. The host (`host/tauri/src-tauri/src/export.rs`) does
 * the file I/O; this module owns the format so the golden round-trip tests
 * pin it.
 *
 * Format spec: `neutron/EXPORT-FORMAT.md`.
 */

export const EXPORT_FORMAT_VERSION = 1;

/** Frontmatter fields written per note. */
export interface NoteFrontmatter {
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rev: number;
  readonly tags: readonly string[];
  readonly legacyId?: string;
  /** Arbitrary schemaless note metadata (EP-2 escape hatch). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** A note as the export sees it. */
export interface ExportableNote {
  readonly id: string;
  readonly rev: number;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly legacyId?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const MAX_FILENAME_STEM_LENGTH = 80;

/** Sanitize a title into a filename stem (no path separators, no leading dots). */
export function sanitizeFilenameStem(
  title: string,
  fallbackId: string,
): string {
  let stem = title
    .trim()
    .toLowerCase()
    .replace(/[\\/]/g, "-")
    .replace(/[^a-z0-9-_.\u00C0-\u024F\u1E00-\u1EFF ]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, MAX_FILENAME_STEM_LENGTH)
    .replace(/[.\-\s]+$/g, "");
  if (stem === "") return fallbackId;
  if (WINDOWS_RESERVED_NAME_RE.test(stem)) {
    stem = `note-${stem}`
      .slice(0, MAX_FILENAME_STEM_LENGTH)
      .replace(/[.\-\s]+$/g, "");
  }
  return stem === "" ? fallbackId : stem;
}

/** Filename for a note: `<stem>-<shortid>.md` (shortid disambiguates). */
export function noteFilename(note: ExportableNote): string {
  const stem = sanitizeFilenameStem(note.title, note.id);
  const short = note.id.slice(-6).toLowerCase();
  return `${stem}-${short}.md`;
}

/** YAML-escape a scalar string (double-quote when needed). */
function yamlScalar(value: string): string {
  if (
    value === "" ||
    /[:#\r\n,[\]{}"\\]/.test(value) ||
    /^[-+?&#*!|>'"%@`~.]/.test(value) ||
    /^\s|\s$/.test(value) ||
    /^(?:true|false|null|~|yes|no|on|off)$/i.test(value) ||
    /^[+-]?(?:\d|\.\d|\.(?:inf|nan)$)/i.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function yamlStringList(items: readonly string[]): string {
  if (items.length === 0) return "[]";
  return `[${items.map((t) => yamlScalar(t)).join(", ")}]`;
}

/** Serialize one note to Markdown + YAML frontmatter. */
export function noteToMarkdown(note: ExportableNote): string {
  const lines = ["---"];
  lines.push(`id: ${yamlScalar(note.id)}`);
  lines.push(`title: ${yamlScalar(note.title)}`);
  lines.push(`createdAt: ${yamlScalar(note.createdAt)}`);
  lines.push(`updatedAt: ${yamlScalar(note.updatedAt)}`);
  lines.push(`rev: ${String(note.rev)}`);
  lines.push(`tags: ${yamlStringList(note.tags)}`);
  if (note.legacyId !== undefined) {
    lines.push(`legacyId: ${yamlScalar(note.legacyId)}`);
  }
  if (note.meta !== undefined) {
    const metaEntries = Object.entries(note.meta).filter(
      ([, v]) => v !== undefined,
    );
    if (metaEntries.length > 0) {
      lines.push("meta:");
      for (const [k, v] of metaEntries) {
        lines.push(`  ${yamlScalar(k)}: ${yamlScalar(JSON.stringify(v))}`);
      }
    }
  }
  lines.push("---");
  lines.push(`${note.body}\n`);
  return lines.join("\n");
}

export interface ParsedNote {
  readonly frontmatter: NoteFrontmatter;
  readonly body: string;
}

/** Parse one exported Markdown file back into frontmatter + body. */
export function markdownToNote(text: string): ParsedNote {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error("export.parse: missing YAML frontmatter");
  }
  const raw = match[1];
  const body = match[2].replace(/\n$/, "");
  const fm: Record<string, unknown> = {};
  const meta: Record<string, unknown> = {};
  let inMeta = false;
  for (const line of raw.split("\n")) {
    if (line === "meta:") {
      inMeta = true;
      continue;
    }
    if (inMeta) {
      if (line.startsWith("  ")) {
        const pair = splitKeyValue(line.slice(2));
        if (pair !== null) {
          const [rawKey, rawVal] = pair;
          meta[unquote(rawKey)] = JSON.parse(unquote(rawVal));
        }
        continue;
      }
      if (line.trim() === "") continue;
      inMeta = false;
    }
    const pair = splitKeyValue(line);
    if (pair !== null) {
      const [rawKey, rawVal] = pair;
      fm[unquote(rawKey)] = parseScalar(rawVal);
    }
  }
  for (const key of ["id", "title", "createdAt", "updatedAt", "rev"]) {
    if (fm[key] === undefined) {
      throw new Error(
        `export.parse: frontmatter missing required field "${key}"`,
      );
    }
  }
  const frontmatter: NoteFrontmatter = {
    id: String(fm["id"]),
    title: String(fm["title"]),
    createdAt: String(fm["createdAt"]),
    updatedAt: String(fm["updatedAt"]),
    rev: Number(fm["rev"]),
    tags: Array.isArray(fm["tags"])
      ? (fm["tags"] as unknown[]).map(String)
      : [],
    ...(typeof fm["legacyId"] === "string" ? { legacyId: fm["legacyId"] } : {}),
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
  return { frontmatter, body };
}

function splitKeyValue(line: string): readonly [string, string] | null {
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
    } else if (ch === ":") {
      const next = line[i + 1];
      if (next === " " || next === undefined) {
        return [line.slice(0, i), next === " " ? line.slice(i + 2) : ""];
      }
    }
  }
  return null;
}

function unescapeDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch ?? "";
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    i++;
    switch (next) {
      case "\\":
        out += "\\";
        break;
      case '"':
        out += '"';
        break;
      case "/":
        out += "/";
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case ",":
        out += ",";
        break;
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          out += "u";
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(t);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Fall back to stateful unescaper for non-JSON escapes such as `\,`.
    }
    return unescapeDoubleQuoted(t.slice(1, -1));
  }
  return t;
}

function splitYamlList(inner: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (inQuote) {
      cur += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      const next = inner[i + 1];
      if (next === "," || next === "\\" || next === '"') {
        escaped = true;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (escaped) cur += "\\";
  parts.push(cur);
  return parts;
}

function parseScalar(s: string): unknown {
  const t = s.trim();
  if (t === "[]") return [];
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1).trim();
    if (inner === "") return [];
    return splitYamlList(inner).map((p) => unquote(p.trim()));
  }
  if (/^-?\d+$/.test(t)) return Number(t);
  return unquote(t);
}

/** Manifest written as `manifest.json` at the export root. */
export interface ExportManifest {
  readonly formatVersion: number;
  readonly exportedAt: string;
  readonly noteCount: number;
  readonly notesDir: string;
  /** Present when the export includes binary image attachments under `assets/`. */
  readonly assetsDir?: string;
  /** Non-secret settings snapshot (providers carry `hasKey`, never keys). */
  readonly settings: unknown;
  /** Chat conversations with their messages. */
  readonly chat: unknown;
  /** Explicit: secrets are never exported. */
  readonly secretsExported: false;
}

export function buildManifest(
  exportedAt: string,
  noteCount: number,
  settings: unknown,
  chat: unknown,
): ExportManifest {
  return {
    formatVersion: EXPORT_FORMAT_VERSION,
    exportedAt,
    noteCount,
    notesDir: "notes",
    settings,
    chat,
    secretsExported: false,
  };
}
