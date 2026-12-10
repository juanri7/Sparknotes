/**
 * The editor's schema: only what `markdown.ts` can write back. No hard
 * breaks (a line is a block), no blockquotes, rules or underline (no clean
 * Markdown for them in the line model), and no autolinking (a bare URL stays
 * the text the user typed).
 */
import { Extension, Node, type AnyExtension } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { Link } from "@tiptap/extension-link";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Mention, type MentionNodeAttrs } from "@tiptap/extension-mention";
import { StarterKit } from "@tiptap/starter-kit";
import type { SuggestionOptions } from "@tiptap/suggestion";
import { NEUTRON_ASSET_SRC_RE } from "./markdown.js";

/** One row of the `#` / `@` suggestion menu (Wave 4A). */
export interface MentionItem {
  /** The token to insert after the sigil. */
  id: string;
  /** What the row reads: the token, or a note's title. */
  label: string;
  /** Quiet detail: "3 notes", "Note", "New tag". */
  hint: string;
}

export type MentionChar = "#" | "@";

/** How the editor gets suggestions and shows the menu (see `RichEditor`). */
export interface MentionHooks {
  items: (char: MentionChar, query: string) => Promise<MentionItem[]>;
  render: NonNullable<
    SuggestionOptions<MentionItem, MentionNodeAttrs>["render"]
  >;
}

/** Same openers as the token rules in `markdown.ts` / the host's `relations.rs`. */
const MENTION_PREFIXES = [
  " ",
  "(",
  "[",
  "{",
  '"',
  "'",
  "*",
  "_",
  "~",
  "`",
  "!",
  "?",
  ",",
  ";",
];

/** Keeps each line's Markdown source (see `markdown.ts`) and list bullets. */
const MarkdownSource = Extension.create({
  name: "markdownSource",
  addGlobalAttributes() {
    return [
      {
        types: ["paragraph", "heading"],
        attributes: {
          md: {
            default: null,
            rendered: false,
            keepOnSplit: false,
            parseHTML: () => null,
          },
        },
      },
      {
        types: ["bulletList", "taskList"],
        attributes: {
          bullet: { default: "-", rendered: false, parseHTML: () => "-" },
        },
      },
    ];
  },
});

/**
 * An inline `![alt](neutron-asset://<ULID>)`. The document always holds the
 * canonical URL; only the rendered `<img>` gets the webview-loadable one.
 */
const AssetImage = Node.create<{ resolveSrc: (src: string) => string }>({
  name: "image",
  inline: true,
  group: "inline",
  atom: true,
  draggable: true,
  addOptions() {
    return { resolveSrc: (src: string) => src };
  },
  addAttributes() {
    return {
      src: { default: null, rendered: false },
      alt: { default: "", rendered: false },
    };
  },
  parseHTML() {
    return [
      {
        tag: "img[data-asset]",
        getAttrs: (el) => {
          const src = el.getAttribute("data-asset") ?? "";
          return NEUTRON_ASSET_SRC_RE.test(src)
            ? { src, alt: el.getAttribute("alt") ?? "" }
            : false;
        },
      },
    ];
  },
  renderHTML({ node }) {
    const src = String(node.attrs["src"] ?? "");
    return [
      "img",
      {
        src: this.options.resolveSrc(src),
        alt: String(node.attrs["alt"] ?? "") || "image",
        "data-asset": src,
        class: "shell-inline-image",
      },
    ];
  },
});

/** Wave 2B's list and strike keys, kept for muscle memory. */
const NeutronKeys = Extension.create({
  name: "neutronKeys",
  addKeyboardShortcuts() {
    // `editor.commands` binds the current state: read it per keypress.
    const cmd = () => this.editor.commands;
    return {
      "Mod-]": () =>
        cmd().sinkListItem("listItem") || cmd().sinkListItem("taskItem"),
      "Mod-[": () =>
        cmd().liftListItem("listItem") || cmd().liftListItem("taskItem"),
      "Mod-Shift-x": () => cmd().toggleStrike(),
    };
  },
});

/**
 * `#project` and `@person` / `@note` chips. They write back as the plain
 * token (`markdown.ts`), and the host indexes the text, so a chip is only a
 * nicer way to show and insert what the Markdown already says.
 */
function mentions(hooks: MentionHooks): AnyExtension {
  return Mention.configure({
    HTMLAttributes: { class: "shell-mention" },
    suggestions: (["#", "@"] as const).map((char) => ({
      char,
      allowedPrefixes: MENTION_PREFIXES,
      items: ({ query }: { query: string }) => hooks.items(char, query),
      render: hooks.render,
      // Never inside a code block or inline code: the host skips code too.
      allow: ({ state, range }) => {
        const $from = state.doc.resolve(range.from);
        const type = state.schema.nodes["mention"];
        const code = state.schema.marks["code"];
        return (
          type !== undefined &&
          $from.parent.type.contentMatch.matchType(type) !== null &&
          !$from.marks().some((m) => m.type === code)
        );
      },
    })),
  });
}

export function editorExtensions(
  resolveSrc: (src: string) => string,
  mentionHooks?: MentionHooks,
): AnyExtension[] {
  return [
    StarterKit.configure({
      blockquote: false,
      code: false,
      hardBreak: false,
      horizontalRule: false,
      link: false,
      trailingNode: false,
      underline: false,
    }),
    // Code has no Mod+E shortcut; it keeps its backtick input rule.
    // Code may sit under other marks (`**`x`**`), as Markdown allows.
    Code.extend({
      excludes: "code",
      addKeyboardShortcuts: () => ({}),
    }),
    Link.extend({ addPasteRules: () => [] }).configure({
      autolink: false,
      openOnClick: false,
      linkOnPaste: true,
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    AssetImage.configure({ resolveSrc }),
    MarkdownSource,
    NeutronKeys,
    ...(mentionHooks ? [mentions(mentionHooks)] : []),
  ];
}
