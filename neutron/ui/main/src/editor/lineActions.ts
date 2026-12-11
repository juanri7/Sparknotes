/**
 * Line to action (wave 2 E). A body line is a paragraph on its own or in a
 * bullet or numbered item; a task item already has its own checkbox. While a
 * body line's text matches one of the note's actions (trimmed,
 * case-sensitive), the line shows a square checkbox before it and the due
 * chip after it. Both are decorations: never in the document, the saved
 * Markdown or the selection.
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
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A note's `meta.actions`, read leniently like the host's parser. */
export function lineActionsOf(raw: unknown): LineAction[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((v: unknown, i): LineAction[] => {
    const o = (typeof v === "object" && v !== null ? v : {}) as Record<
      string,
      unknown
    >;
    const text = typeof o["text"] === "string" ? o["text"].trim() : "";
    if (text === "") return [];
    const id = o["id"];
    const due = o["due"];
    return [
      {
        id: typeof id === "string" && id !== "" ? id : `a${String(i)}`,
        text,
        done: o["done"] === true,
        ...(typeof due === "string" && DUE_RE.test(due) && { due }),
      },
    ];
  });
}

/** The action a line with this text shows: an open one first. */
export function actionFor(
  text: string,
  actions: readonly LineAction[],
): LineAction | undefined {
  const same = actions.filter((a) => a.text === text);
  return same.find((a) => !a.done) ?? same[0];
}

/** A line's plain text, `#tag` and `@name` chips included. */
export function lineText(node: PMNode): string {
  return getText(node, {
    textSerializers: getTextSerializersFromSchema(node.type.schema),
  }).trim();
}

const LINE_PARENTS: ReadonlySet<string> = new Set(["doc", "listItem"]);

/** The body line at `$pos` and where it starts; null off a body line. */
export function lineAt(
  $pos: ResolvedPos,
): { node: PMNode; pos: number } | null {
  const { depth, parent } = $pos;
  if (depth === 0 || parent.type.name !== "paragraph") return null;
  if (!LINE_PARENTS.has($pos.node(depth - 1).type.name)) return null;
  return { node: parent, pos: $pos.before() };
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

function chip(label: string): HTMLElement {
  const el = document.createElement("span");
  el.className = "shell-line-due";
  el.textContent = label;
  return el;
}

function decorations(
  doc: PMNode,
  actions: readonly LineAction[],
  onToggle: (id: string, done: boolean) => void,
): DecorationSet {
  if (actions.length === 0) return DecorationSet.empty;
  const now = new Date();
  const found: Decoration[] = [];
  doc.descendants((node, pos, parent) => {
    if (node.type.name !== "paragraph") return !node.isTextblock;
    const a =
      parent && LINE_PARENTS.has(parent.type.name)
        ? actionFor(lineText(node), actions)
        : undefined;
    if (!a) return false;
    const label = a.due ? dueLabel(a.due, now) : "No date";
    const end = pos + node.nodeSize;
    found.push(
      Decoration.widget(pos + 1, () => checkbox(a, onToggle), {
        side: -1,
        key: `check:${a.id}:${String(a.done)}`,
        ignoreSelection: true,
        stopEvent: () => true,
      }),
      Decoration.widget(end - 1, () => chip(label), {
        side: 1,
        key: `due:${label}`,
        ignoreSelection: true,
      }),
      Decoration.node(pos, end, {
        class: a.done ? "shell-line-action is-done" : "shell-line-action",
      }),
    );
    return false;
  });
  return DecorationSet.create(doc, found);
}

export const lineActionsKey = new PluginKey<DecorationSet>("lineActions");

export interface LineActionsOptions {
  /** The note's actions now; re-read on every edit and on a `lineActionsKey` meta. */
  actions: () => readonly LineAction[];
  onToggle: (id: string, done: boolean) => void;
}

export const LineActions = Extension.create<LineActionsOptions>({
  name: "lineActions",
  addOptions: () => ({ actions: () => [], onToggle: () => undefined }),
  addProseMirrorPlugins() {
    const { actions, onToggle } = this.options;
    const decorate = (doc: PMNode) => decorations(doc, actions(), onToggle);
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
    ];
  },
});
