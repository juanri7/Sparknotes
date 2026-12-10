/**
 * Canonical Markdown <-> editor document (Wave 3B, Rich Input Phase 2).
 *
 * `notes.body` stays clean Markdown: FTS5, export/import and
 * the Wave 4A relations index all read it. The model is line-based on purpose:
 * one line is one block, so plain captures (single newlines, runs of blank
 * lines) round-trip byte for byte, which CommonMark paragraphs would not.
 *
 * Blocks: paragraphs, ATX headings (`# `), `-`/`*`/`+` bullets, `1.` ordered
 * items and `- [ ]` tasks (nested by indentation), and closed ``` fences.
 * Inline: `**bold**`, `*italic*` / `_italic_`, `~~strike~~`, `` `code` ``,
 * `[text](url)`, `![alt](neutron-asset://<ULID>)`, and (Wave 4A) `#project`
 * tags and `@person` / `@note` mentions as chips that write back as the
 * plain token. Everything else is text.
 *
 * Paragraphs and headings carry the exact source of their line in a
 * non-rendered `md` attribute. Serializing re-emits that source whenever the
 * content still parses to the same thing, so editing one line never rewrites
 * another line's emphasis style or escapes. Changed lines go through the
 * canonical writer, which escapes a delimiter only when the plain form would
 * parse back differently. Known normalizations, on changed documents only:
 * list indentation becomes two spaces per level, ordered lists renumber from
 * their first number, and `[X]` becomes `[x]`.
 */
import type { JSONContent } from "@tiptap/core";

export const NEUTRON_ASSET_SRC_RE =
  /^neutron-asset:\/\/[0-9A-HJKMNP-TV-Z]{26}$/;

const HEADING_RE = /^(#{1,6}) (.*)$/;
const FENCE_OPEN_RE = /^```([^`]*)$/;
const FENCE_CLOSE_RE = /^```[ \t]*$/;
const TASK_RE = /^( *)([-*+]) \[([ xX])\] (.*)$/;
const BULLET_RE = /^( *)([-*+]) (.*)$/;
const ORDERED_RE = /^( *)(\d{1,9})\. (.*)$/;
/** A paragraph line that would read as a block is written with a leading `\`. */
const BLOCK_START_RE = /^(?:#{1,6} | *[-*+] | *\d{1,9}\. |```)/;
/** Block syntax that reads as a block on its own line (a fence needs a closer). */
const BLOCK_LINE_RE = /^(?:#{1,6} | *[-*+] | *\d{1,9}\. )/;
const IMAGE_RE =
  /^!\[([^\]\n]*)\]\((neutron-asset:\/\/[0-9A-HJKMNP-TV-Z]{26})\)/;
/** Link text may hold escapes and code spans (whose `]` does not end it). */
const LINK_RE = /^\[((?:`[^`\n]*`|\\.|[^\\\]\n`])+)\]\(([^()\s]+)\)/;
const ESCAPABLE = new Set(["*", "_", "~", "`", "[", "]"]);
/**
 * `#tag` / `@handle` tokens, the same rules as the host's `relations.rs`
 * (which indexes them): after whitespace, the line start or one of these;
 * a letter first; letters, digits, `_`, `-` (and `.` in a handle) after;
 * trailing `-`, `_`, `.` excluded; at most 64 characters.
 */
const MENTION_OPENERS = "([{\"'*_~`!?,;";
const MENTION_FIRST_RE = /\p{Alphabetic}/u;
const TAG_CHAR_RE = /[\p{Alphabetic}\p{N}_-]/u;
const HANDLE_CHAR_RE = /[\p{Alphabetic}\p{N}_.-]/u;
export const MAX_MENTION_CHARS = 64;
const PUNCT_RE = /[\p{P}\p{S}]/u;
const SPACE_RE = /\s/u;

type ListKind = "bulletList" | "orderedList" | "taskList";

interface Mark {
  type: string;
  attrs?: Record<string, unknown>;
}

// ---------------------------------------------------------------- parsing

/** Parse a note body into the editor's document JSON. */
export function parseMarkdown(markdown: string): JSONContent {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const content: JSONContent[] = [];
  let lists: ListFrame[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = FENCE_OPEN_RE.exec(line);
    if (fence) {
      let end = i + 1;
      while (end < lines.length && !FENCE_CLOSE_RE.test(lines[end] ?? "")) {
        end++;
      }
      // An unclosed fence is just text.
      if (end < lines.length) {
        const code = lines.slice(i + 1, end).join("\n");
        content.push({
          type: "codeBlock",
          attrs: { language: fence[1] === "" ? null : fence[1] },
          ...(code !== "" && { content: [{ type: "text", text: code }] }),
        });
        lists = [];
        i = end;
        continue;
      }
    }
    const item = parseListLine(line);
    if (item) {
      addListItem(content, lists, item);
      continue;
    }
    lists = [];
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const text = heading[2] ?? "";
      content.push(
        block(
          "heading",
          { level: heading[1]?.length ?? 1, md: text },
          parseInline(text),
        ),
      );
      continue;
    }
    content.push(block("paragraph", { md: line }, parseLine(line)));
  }
  return { type: "doc", content };
}

function block(
  type: string,
  attrs: Record<string, unknown>,
  inline: JSONContent[],
): JSONContent {
  return { type, attrs, ...(inline.length > 0 && { content: inline }) };
}

/** A top-level paragraph line: a leading `\` before block syntax is an escape. */
function parseLine(line: string): JSONContent[] {
  return parseInline(
    line.startsWith("\\") && BLOCK_START_RE.test(line.slice(1))
      ? line.slice(1)
      : line,
  );
}

interface ListLine {
  indent: number;
  kind: ListKind;
  bullet: string;
  start: number;
  checked: boolean;
  text: string;
}

interface ListFrame {
  indent: number;
  kind: ListKind;
  bullet: string;
  list: JSONContent[];
  item: JSONContent[];
}

function parseListLine(line: string): ListLine | null {
  const task = TASK_RE.exec(line);
  if (task) {
    return {
      indent: task[1]?.length ?? 0,
      kind: "taskList",
      bullet: task[2] ?? "-",
      start: 1,
      checked: task[3] !== " ",
      text: task[4] ?? "",
    };
  }
  const bullet = BULLET_RE.exec(line);
  if (bullet) {
    return {
      indent: bullet[1]?.length ?? 0,
      kind: "bulletList",
      bullet: bullet[2] ?? "-",
      start: 1,
      checked: false,
      text: bullet[3] ?? "",
    };
  }
  const ordered = ORDERED_RE.exec(line);
  if (ordered) {
    return {
      indent: ordered[1]?.length ?? 0,
      kind: "orderedList",
      bullet: ".",
      start: Number(ordered[2]),
      checked: false,
      text: ordered[3] ?? "",
    };
  }
  return null;
}

/**
 * Indentation nests: a deeper line opens a list inside the last item above
 * it, a shallower one closes lists down to its own depth, and a change of
 * kind or bullet at the same depth starts a sibling list.
 */
function addListItem(doc: JSONContent[], stack: ListFrame[], l: ListLine) {
  while (stack.length > 0 && (stack.at(-1)?.indent ?? 0) > l.indent) {
    stack.pop();
  }
  const paragraph = block("paragraph", { md: l.text }, parseInline(l.text));
  const item: JSONContent =
    l.kind === "taskList"
      ? {
          type: "taskItem",
          attrs: { checked: l.checked },
          content: [paragraph],
        }
      : { type: "listItem", content: [paragraph] };
  const top = stack.at(-1);
  if (
    top &&
    top.indent === l.indent &&
    top.kind === l.kind &&
    top.bullet === l.bullet
  ) {
    top.list.push(item);
    top.item = item.content ?? [];
    return;
  }
  if (top && top.indent === l.indent) stack.pop();
  const items = [item];
  const list: JSONContent = {
    type: l.kind,
    attrs: l.kind === "orderedList" ? { start: l.start } : { bullet: l.bullet },
    content: items,
  };
  (stack.at(-1)?.item ?? doc).push(list);
  stack.push({
    indent: l.indent,
    kind: l.kind,
    bullet: l.bullet,
    list: items,
    item: item.content ?? [],
  });
}

interface TextTok {
  k: "text";
  text: string;
  marks: Mark[];
}
interface NodeTok {
  k: "node";
  node: JSONContent;
  marks: Mark[];
}
interface DelimTok {
  k: "delim";
  ch: string;
  n: number;
  open: boolean;
  close: boolean;
  marks: Mark[];
}
type Tok = TextTok | NodeTok | DelimTok;

const isSpace = (c: string) => SPACE_RE.test(c);
const isPunct = (c: string) => PUNCT_RE.test(c);

/** Parse one line of inline Markdown into text nodes with marks. */
export function parseInline(src: string): JSONContent[] {
  const toks: Tok[] = [];
  let text = "";
  const flush = () => {
    if (text !== "") toks.push({ k: "text", text, marks: [] });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? "";
    const next = src[i + 1] ?? "";
    if (c === "\\" && ESCAPABLE.has(next)) {
      text += next;
      i += 2;
      continue;
    }
    if (c === "`") {
      const run = runLength(src, i, "`");
      const close = findBacktickRun(src, i + run, run);
      if (close >= 0) {
        flush();
        toks.push({
          k: "text",
          text: unpadCode(src.slice(i + run, close)),
          marks: [{ type: "code" }],
        });
        i = close + run;
      } else {
        text += src.slice(i, i + run);
        i += run;
      }
      continue;
    }
    if (c === "!" && next === "[") {
      const m = IMAGE_RE.exec(src.slice(i));
      if (m) {
        flush();
        toks.push({
          k: "node",
          node: { type: "image", attrs: { src: m[2], alt: m[1] ?? "" } },
          marks: [],
        });
        i += m[0].length;
        continue;
      }
    }
    if (c === "[") {
      const m = LINK_RE.exec(src.slice(i));
      if (m) {
        flush();
        const link: Mark = { type: "link", attrs: { href: m[2] } };
        for (const n of parseInline(m[1] ?? "")) {
          const marks = [link, ...((n.marks ?? []) as Mark[])];
          toks.push(
            n.type === "text"
              ? { k: "text", text: n.text ?? "", marks }
              : { k: "node", node: n, marks },
          );
        }
        i += m[0].length;
        continue;
      }
    }
    if (c === "#" || c === "@") {
      const key = mentionAt(src, i);
      if (key !== null) {
        flush();
        toks.push({
          k: "node",
          node: {
            type: "mention",
            attrs: { id: key, label: null, mentionSuggestionChar: c },
          },
          marks: [],
        });
        i += 1 + key.length;
        continue;
      }
    }
    if (c === "*" || c === "_" || c === "~") {
      const n = runLength(src, i, c);
      if (c === "~" && n !== 2) {
        text += src.slice(i, i + n);
        i += n;
        continue;
      }
      const before = i === 0 ? " " : (src[i - 1] ?? " ");
      const after = src[i + n] ?? " ";
      const left =
        !isSpace(after) &&
        (!isPunct(after) || isSpace(before) || isPunct(before));
      const right =
        !isSpace(before) &&
        (!isPunct(before) || isSpace(after) || isPunct(after));
      flush();
      toks.push({
        k: "delim",
        ch: c,
        n,
        // `_` never opens or closes inside a word (snake_case stays text).
        open: c === "_" ? left && (!right || isPunct(before)) : left,
        close: c === "_" ? right && (!left || isPunct(after)) : right,
        marks: [],
      });
      i += n;
      continue;
    }
    text += c;
    i++;
  }
  flush();
  matchDelimiters(toks);
  return toNodes(toks);
}

/** Whether typing `${char}${key}` reads back as exactly that token. */
export function isMentionKey(char: "#" | "@", key: string): boolean {
  return key !== "" && mentionAt(`${char}${key}`, 0) === key;
}

/** The token (as typed, without its sigil) starting at `src[at]`, if any. */
function mentionAt(src: string, at: number): string | null {
  const prev = at === 0 ? " " : (src[at - 1] ?? " ");
  if (!isSpace(prev) && !MENTION_OPENERS.includes(prev)) return null;
  const chars = Array.from(src.slice(at + 1));
  if (!MENTION_FIRST_RE.test(chars[0] ?? "")) return null;
  const re = src[at] === "@" ? HANDLE_CHAR_RE : TAG_CHAR_RE;
  let n = 0;
  while (n < chars.length && re.test(chars[n] ?? "")) n++;
  while (n > 0 && "-_.".includes(chars[n - 1] ?? "")) n--;
  return n <= MAX_MENTION_CHARS ? chars.slice(0, n).join("") : null;
}

function runLength(s: string, at: number, ch: string): number {
  let n = 0;
  while (s[at + n] === ch) n++;
  return n;
}

function findBacktickRun(s: string, from: number, run: number): number {
  for (let i = from; i < s.length;) {
    if (s[i] === "`") {
      const n = runLength(s, i, "`");
      if (n === run) return i;
      i += n;
    } else {
      i++;
    }
  }
  return -1;
}

function unpadCode(s: string): string {
  return s.length > 2 && s.startsWith(" ") && s.endsWith(" ") && s.trim() !== ""
    ? s.slice(1, -1)
    : s;
}

/**
 * CommonMark's emphasis pass, cut down: each closer takes the nearest
 * matching opener, two characters make bold and one italic, `~~` makes
 * strike, and unmatched delimiters between them turn back into text.
 */
function matchDelimiters(toks: Tok[]) {
  for (let c = 0; c < toks.length; c++) {
    const closer = toks[c];
    if (closer?.k !== "delim" || !closer.close || closer.n === 0) continue;
    let o = c - 1;
    for (; o >= 0; o--) {
      const t = toks[o];
      if (t?.k === "delim" && t.ch === closer.ch && t.open && t.n > 0) break;
    }
    const opener = toks[o];
    if (opener?.k !== "delim") continue;
    const use = closer.ch === "~" ? 2 : opener.n >= 2 && closer.n >= 2 ? 2 : 1;
    const type = closer.ch === "~" ? "strike" : use === 2 ? "bold" : "italic";
    for (let k = o + 1; k < c; k++) {
      const t = toks[k];
      if (!t) continue;
      const tok: Tok =
        t.k === "delim"
          ? { k: "text", text: t.ch.repeat(t.n), marks: t.marks }
          : t;
      if (!tok.marks.some((m) => m.type === type)) tok.marks.push({ type });
      toks[k] = tok;
    }
    opener.n -= use;
    closer.n -= use;
    // The rest of a long closer may still close an earlier opener.
    if (closer.n > 0) c--;
  }
}

function toNodes(toks: Tok[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const t of toks) {
    if (t.k === "node") {
      out.push(withMarks({ ...t.node }, t.marks));
      continue;
    }
    const text = t.k === "delim" ? t.ch.repeat(t.n) : t.text;
    if (text === "") continue;
    const prev = out.at(-1);
    if (prev?.type === "text" && markKey(prev.marks) === markKey(t.marks)) {
      prev.text = (prev.text ?? "") + text;
    } else {
      out.push(withMarks({ type: "text", text }, t.marks));
    }
  }
  return out;
}

function withMarks(node: JSONContent, marks: Mark[]): JSONContent {
  if (marks.length > 0) node.marks = marks.map((m) => ({ ...m }));
  return node;
}

// ------------------------------------------------------------ serializing

/** Write the editor's document JSON back as a note body. */
export function serializeMarkdown(doc: JSONContent): string {
  const out: string[] = [];
  writeBlocks(doc.content ?? [], "", out);
  return out.join("\n");
}

function writeBlocks(nodes: JSONContent[], indent: string, out: string[]) {
  for (const node of nodes) {
    switch (node.type) {
      case "paragraph":
        out.push(indent + (indent === "" ? lineSource(node) : inline(node)));
        break;
      case "heading": {
        const level = Number(node.attrs?.["level"] ?? 1);
        out.push(`${indent}${"#".repeat(level)} ${inline(node)}`);
        break;
      }
      case "codeBlock": {
        const lang: unknown = node.attrs?.["language"];
        const code = textOf(node);
        out.push(`${indent}\`\`\`${typeof lang === "string" ? lang : ""}`);
        if (code !== "") {
          for (const l of code.split("\n")) out.push(indent + l);
        }
        out.push(`${indent}\`\`\``);
        break;
      }
      case "bulletList":
      case "orderedList":
      case "taskList":
        writeList(node, indent, out);
        break;
      default:
        out.push(indent + textOf(node));
    }
  }
}

function writeList(list: JSONContent, indent: string, out: string[]) {
  const start = Number(list.attrs?.["start"] ?? 1);
  const raw: unknown = list.attrs?.["bullet"];
  const bullet = typeof raw === "string" && raw !== "" ? raw : "-";
  (list.content ?? []).forEach((item, i) => {
    const marker =
      list.type === "orderedList"
        ? `${String(start + i)}. `
        : list.type === "taskList"
          ? `${bullet} [${item.attrs?.["checked"] === true ? "x" : " "}] `
          : `${bullet} `;
    const [first, ...rest] = item.content ?? [];
    if (first?.type === "paragraph") {
      out.push(indent + marker + inline(first));
      writeBlocks(rest, `${indent}  `, out);
    } else {
      out.push(indent + marker.trimEnd());
      writeBlocks(item.content ?? [], `${indent}  `, out);
    }
  });
}

function textOf(node: JSONContent): string {
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? []).map(textOf).join("");
}

/** A top-level paragraph line: its own source when still accurate. */
function lineSource(node: JSONContent): string {
  const md: unknown = node.attrs?.["md"];
  // A list item's source moved to the top level (lifted out) is not a line.
  if (
    typeof md === "string" &&
    !BLOCK_LINE_RE.test(md) &&
    sameInline(parseLine(md), node.content)
  ) {
    return md;
  }
  const s = writeInline(node.content ?? []);
  const blocky =
    BLOCK_START_RE.test(s) ||
    (s.startsWith("\\") && BLOCK_START_RE.test(s.slice(1)));
  return blocky ? `\\${s}` : s;
}

/** Inline content of a heading or list item: its own source when still accurate. */
function inline(node: JSONContent): string {
  const md: unknown = node.attrs?.["md"];
  if (typeof md === "string" && sameInline(parseInline(md), node.content)) {
    return md;
  }
  return writeInline(node.content ?? []);
}

/** Canonical inline Markdown: plain first, escaped only if plain reads back wrong. */
export function writeInline(nodes: JSONContent[]): string {
  const plain = serializeInline(nodes, false);
  if (sameInline(parseInline(plain), nodes)) return plain;
  return serializeInline(nodes, true);
}

const MARK_RANK: Record<string, number> = {
  link: 0,
  bold: 1,
  italic: 2,
  strike: 3,
};
const DELIM: Record<string, string> = { bold: "**", italic: "*", strike: "~~" };

function serializeInline(nodes: JSONContent[], escape: boolean): string {
  let out = "";
  const stack: Mark[] = [];
  for (const node of expelWhitespace(nodes)) {
    const all = (node.marks ?? []) as Mark[];
    const marks = all
      .filter((m) => m.type in MARK_RANK)
      .sort((a, b) => (MARK_RANK[a.type] ?? 0) - (MARK_RANK[b.type] ?? 0));
    let keep = 0;
    while (
      keep < stack.length &&
      keep < marks.length &&
      markKey([stack[keep] as Mark]) === markKey([marks[keep] as Mark])
    ) {
      keep++;
    }
    while (stack.length > keep) out += closeMark(stack.pop() as Mark);
    for (const m of marks.slice(keep)) {
      out += m.type === "link" ? "[" : (DELIM[m.type] ?? "");
      stack.push(m);
    }
    if (node.type === "text") {
      const text = node.text ?? "";
      out += all.some((m) => m.type === "code")
        ? codeSpan(text)
        : escape
          ? escapeText(text)
          : text;
    } else {
      out += atomSource(node);
    }
  }
  while (stack.length > 0) out += closeMark(stack.pop() as Mark);
  return out;
}

function hrefOf(m: Mark): string {
  const href = m.attrs?.["href"];
  return typeof href === "string" ? href : "";
}

function closeMark(m: Mark): string {
  return m.type === "link" ? `](${hrefOf(m)})` : (DELIM[m.type] ?? "");
}

/** Inline atoms (images, mention chips) written as Markdown. */
function atomSource(node: JSONContent): string {
  if (node.type === "mention") {
    const char: unknown = node.attrs?.["mentionSuggestionChar"];
    const id: unknown = node.attrs?.["id"];
    return `${char === "#" ? "#" : "@"}${typeof id === "string" ? id : ""}`;
  }
  if (node.type === "image") {
    return `![${String(node.attrs?.["alt"] ?? "")}](${String(node.attrs?.["src"] ?? "")})`;
  }
  return textOf(node);
}

function escapeText(text: string): string {
  let out = "";
  for (const c of text) out += ESCAPABLE.has(c) ? `\\${c}` : c;
  return out;
}

function codeSpan(text: string): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) {
    longest = Math.max(longest, m[0].length);
  }
  const fence = "`".repeat(longest + 1);
  const pad =
    text.startsWith("`") ||
    text.endsWith("`") ||
    (text.length > 2 &&
      text.startsWith(" ") &&
      text.endsWith(" ") &&
      text.trim() !== "");
  return pad ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

/**
 * `**bold **` does not read back as bold, so edge spaces always step outside
 * emphasis (`sameInline` ignores emphasis on whitespace to match). Adjacent
 * text with the same marks is merged first, as ProseMirror would, so two
 * code spans never butt their backticks together.
 */
function expelWhitespace(nodes: JSONContent[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const node of mergeText(nodes)) {
    const marks = (node.marks ?? []) as Mark[];
    const emphasis = marks.some((m) => m.type in DELIM);
    if (
      node.type !== "text" ||
      !emphasis ||
      marks.some((m) => m.type === "code")
    ) {
      out.push(node);
      continue;
    }
    const [lead, core, trail] = splitEdges(node.text ?? "");
    const plain = marks.filter((mk) => !(mk.type in DELIM));
    if (lead !== "") out.push(withMarks({ type: "text", text: lead }, plain));
    if (core !== "") out.push({ ...node, text: core });
    if (trail !== "") out.push(withMarks({ type: "text", text: trail }, plain));
  }
  return out;
}

function mergeText(nodes: JSONContent[]): JSONContent[] {
  const merged: JSONContent[] = [];
  for (const node of nodes) {
    const prev = merged.at(-1);
    if (
      node.type === "text" &&
      prev?.type === "text" &&
      markKey(prev.marks) === markKey(node.marks)
    ) {
      merged[merged.length - 1] = {
        ...prev,
        text: (prev.text ?? "") + (node.text ?? ""),
      };
    } else {
      merged.push(node);
    }
  }
  return merged;
}

function splitEdges(text: string): [string, string, string] {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return [m?.[1] ?? "", m?.[2] ?? "", m?.[3] ?? ""];
}

// ------------------------------------------------------------ comparing

function markKey(marks: Mark[] | undefined): string {
  return (marks ?? [])
    .map((m) => (m.type === "link" ? `link:${hrefOf(m)}` : m.type))
    .sort()
    .join("|");
}

/** Whether two inline runs read the same (marks as sets, adjacent text merged). */
export function sameInline(
  a: JSONContent[] | undefined,
  b: JSONContent[] | undefined,
): boolean {
  return inlineKey(a) === inlineKey(b);
}

function inlineKey(nodes: JSONContent[] | undefined): string {
  const parts: [string, string][] = [];
  const push = (key: string, text: string) => {
    const last = parts.at(-1);
    if (last && last[0] === key) last[1] += text;
    else if (text !== "") parts.push([key, text]);
  };
  for (const n of mergeText(nodes ?? [])) {
    const all = (n.marks ?? []) as Mark[];
    if (n.type === "mention") {
      push(`t${markKey(all)}`, atomSource(n));
      continue;
    }
    if (n.type !== "text") {
      parts.push([`${n.type ?? ""}${markKey(all)}`, atomSource(n)]);
      continue;
    }
    if (all.some((m) => m.type === "code")) {
      push(`t${markKey(all)}`, n.text ?? "");
      continue;
    }
    // Emphasis on edge whitespace is invisible and does not survive writing.
    const plain = `t${markKey(all.filter((m) => !(m.type in DELIM)))}`;
    const [lead, core, trail] = splitEdges(n.text ?? "");
    push(plain, lead);
    push(`t${markKey(all)}`, core);
    push(plain, trail);
  }
  return JSON.stringify(parts);
}
