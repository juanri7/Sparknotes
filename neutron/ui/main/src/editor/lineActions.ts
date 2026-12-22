/**
 * Line to action (wave 2 E). A body line is a paragraph on its own or in a
 * bullet or numbered item; a task item already has its own checkbox. While a
 * body line's text matches an action's first line (trimmed, case-sensitive),
 * the line shows a square checkbox before it and the due chip after it (an
 * undated one's "No date" shows only while the line is hovered; a click opens
 * the date menu); its other lines get a quiet bar. All are decorations: never
 * in the document, the saved Markdown or the selection.
 */
import { Extension, getText, getTextSerializersFromSchema } from "@tiptap/core";
import type { Node as PMNode, ResolvedPos } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { dueLabel } from "../shell/due.js";

/** One of the note's actions, as its line shows it. */
export interface LineAction {
  id: string;
  text: string;
  done: boolean;
  due?: string;
  /** The lines the action stands for; the first is its text. */
  lines: readonly string[];
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A note's `meta.actions`, read leniently like the host's parser; removed ones are skipped. */
export function lineActionsOf(raw: unknown): LineAction[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((v: unknown, i): LineAction[] => {
    const o = (typeof v === "object" && v !== null ? v : {}) as Record<
      string,
      unknown
    >;
    if (o["removed"] === true) return [];
    const text = typeof o["text"] === "string" ? o["text"].trim() : "";
    if (text === "") return [];
    const raw = o["lines"];
    // An empty line is never one of an action's: it would mark every blank line.
    const kept =
      Array.isArray(raw) &&
      raw.length >= 2 &&
      raw.every((l): l is string => typeof l === "string")
        ? raw.map((l) => l.trim()).filter((l) => l !== "")
        : [];
    const lines = kept.length > 0 ? kept : [text];
    const id = o["id"];
    const due = o["due"];
    return [
      {
        id: typeof id === "string" && id !== "" ? id : `a${String(i)}`,
        text,
        done: o["done"] === true,
        lines,
        ...(typeof due === "string" && DUE_RE.test(due) && { due }),
      },
    ];
  });
}

/** What a line with this text is to an action: its first line or a later one. An open action first. */
export function lineRoleFor(
  text: string,
  actions: readonly LineAction[],
): { action: LineAction; first: boolean } | undefined {
  const same = actions.filter((a) => a.lines.includes(text));
  const action = same.find((a) => !a.done) ?? same[0];
  return action && { action, first: text === action.lines[0] };
}

/** A line's plain text, `#tag` and `@name` chips included. */
export function lineText(node: PMNode): string {
  return getText(node, {
    textSerializers: getTextSerializersFromSchema(node.type.schema),
  }).trim();
}

const LINE_PARENTS: ReadonlySet<string> = new Set(["doc", "listItem"]);

/** The body line at `$pos` and where it starts, `task` for a task item's line; null off a line. */
export function lineAt(
  $pos: ResolvedPos,
): { node: PMNode; pos: number; task: boolean } | null {
  const { depth, parent } = $pos;
  if (depth === 0 || parent.type.name !== "paragraph") return null;
  const up = $pos.node(depth - 1).type.name;
  const task = up === "taskItem";
  if (!task && !LINE_PARENTS.has(up)) return null;
  return { node: parent, pos: $pos.before(), task };
}

/** The text of each line a selection touches, a partly selected one included; a task item's line counts, an empty one doesn't. */
export function selectedLines(doc: PMNode, from: number, to: number): string[] {
  const lines: string[] = [];
  doc.nodesBetween(from, to, (node, _pos, parent) => {
    if (node.type.name !== "paragraph") return !node.isTextblock;
    const text = lineText(node);
    if (
      text !== "" &&
      parent &&
      (LINE_PARENTS.has(parent.type.name) || parent.type.name === "taskItem")
    ) {
      lines.push(text);
    }
    return false;
  });
  return lines;
}

/**
 * Where an action's lines sit in the note: the start of each matching
 * paragraph (a task item's too). The first is the first match of `lines[0]`;
 * each next one is the next match after the one before. Empty when the first
 * line isn't there; a later line that isn't there is skipped.
 */
export function linesAt(doc: PMNode, lines: readonly string[]): number[] {
  const body: { pos: number; text: string }[] = [];
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== "paragraph") return !node.isTextblock;
    if (
      parent &&
      (LINE_PARENTS.has(parent.type.name) || parent.type.name === "taskItem")
    ) {
      body.push({ pos, text: lineText(node) });
    }
    return false;
  });
  const found: number[] = [];
  let from = 0;
  for (const [i, want] of lines.entries()) {
    const at = body.findIndex((l, j) => j >= from && l.text === want);
    const hit = body[at];
    if (!hit) {
      if (i === 0) return [];
      continue;
    }
    found.push(hit.pos);
    from = at + 1;
  }
  return found;
}

/** The square checkbox before an action's line. */
function checkbox(
  a: LineAction,
  onToggle: (id: string, done: boolean) => void,
): HTMLElement {
  const box = document.createElement("button");
  box.type = "button";
  box.className = "shell-line-check";
  box.setAttribute("role", "checkbox");
  box.setAttribute("aria-checked", String(a.done));
  box.setAttribute("aria-label", a.text);
  // The caret and the focus stay where they are.
  box.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  box.addEventListener("click", () => {
    onToggle(a.id, !a.done);
  });
  return box;
}

type OnDue = (id: string, due: string | undefined, anchor: DOMRect) => void;

/** The due chip after an action's line; a click opens the date menu. */
function chip(a: LineAction, label: string, onDue: OnDue): HTMLElement {
  const el = document.createElement("button");
  el.type = "button";
  el.className = a.due ? "shell-line-due" : "shell-line-due is-empty";
  el.tabIndex = -1;
  el.textContent = label;
  // The caret and the focus stay where they are.
  el.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  el.addEventListener("click", () => {
    onDue(a.id, a.due, el.getBoundingClientRect());
  });
  return el;
}

function decorations(
  doc: PMNode,
  actions: readonly LineAction[],
  onToggle: (id: string, done: boolean) => void,
  onDue: OnDue,
): DecorationSet {
  if (actions.length === 0) return DecorationSet.empty;
  const now = new Date();
  const found: Decoration[] = [];
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== "paragraph") return !node.isTextblock;
    const role =
      parent && LINE_PARENTS.has(parent.type.name)
        ? lineRoleFor(lineText(node), actions)
        : undefined;
    if (!role) return false;
    const { action: a } = role;
    const end = pos + node.nodeSize;
    if (!role.first) {
      found.push(
        Decoration.node(pos, end, {
          class: a.done ? "shell-line-member is-done" : "shell-line-member",
        }),
      );
      return false;
    }
    const label = a.due ? dueLabel(a.due, now) : "No date";
    found.push(
      Decoration.widget(pos + 1, () => checkbox(a, onToggle), {
        side: -1,
        key: `check:${a.id}:${String(a.done)}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
      Decoration.node(pos, end, {
        class: a.done ? "shell-line-action is-done" : "shell-line-action",
      }),
    );
    // A done action keeps its date's chip; an undated one shows none.
    if (a.due || !a.done) {
      found.push(
        Decoration.widget(end - 1, () => chip(a, label, onDue), {
          side: 1,
          key: `due:${a.id}:${a.due ?? ""}:${label}`,
          ignoreSelection: true,
          stopEvent: () => true,
        }),
      );
    }
    return false;
  });
  return DecorationSet.create(doc, found);
}

export const lineActionsKey = new PluginKey<DecorationSet>("lineActions");

/** Meta: the start positions of the lines to flash (a jump to an action); `[]` ends it. */
export const lineFlashKey = new PluginKey<DecorationSet>("lineFlash");

export interface LineActionsOptions {
  /** The note's actions now; re-read on every edit and on a `lineActionsKey` meta. */
  actions: () => readonly LineAction[];
  onToggle: (id: string, done: boolean) => void;
  /** An action's due chip was clicked, at `anchor`. */
  onDue: OnDue;
}

export const LineActions = Extension.create<LineActionsOptions>({
  name: "lineActions",
  addOptions: () => ({
    actions: () => [],
    onToggle: () => undefined,
    onDue: () => undefined,
  }),
  addProseMirrorPlugins() {
    const { actions, onToggle, onDue } = this.options;
    const decorate = (doc: PMNode) =>
      decorations(doc, actions(), onToggle, onDue);
    return [
      new Plugin<DecorationSet>({
        key: lineActionsKey,
        state: {
          init: (_, { doc }) => decorate(doc),
          apply: (tr, set, _old, { doc }) =>
            tr.docChanged || tr.getMeta(lineActionsKey) ? decorate(doc) : set,
        },
        props: { decorations: (state) => lineActionsKey.getState(state) },
      }),
      new Plugin<DecorationSet>({
        key: lineFlashKey,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, set) => {
            const at = tr.getMeta(lineFlashKey) as number[] | undefined;
            if (!at) return set.map(tr.mapping, tr.doc);
            return DecorationSet.create(
              tr.doc,
              at.flatMap((pos) => {
                const node = tr.doc.nodeAt(pos);
                return node
                  ? [
                      Decoration.node(pos, pos + node.nodeSize, {
                        class: "shell-line-flash",
                      }),
                    ]
                  : [];
              }),
            );
          },
        },
        props: { decorations: (state) => lineFlashKey.getState(state) },
      }),
    ];
  },
});
