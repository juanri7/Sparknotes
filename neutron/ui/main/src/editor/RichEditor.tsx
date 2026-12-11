/**
 * The note body as a TipTap / ProseMirror editor (Wave 3B, Rich Input
 * Phase 2). Main window only: none of this reaches `capture.html`.
 *
 * `value` is the canonical Markdown in `notes.body` and `onChange` fires only
 * for a real user edit. Loading a document (another note, or a reload the
 * editor did not cause) replaces the whole editor state without an update
 * event: opening or switching notes never marks the note dirty, never writes,
 * and never leaves the previous note in Undo.
 *
 * Pasted and dropped images go to `onImage` (the host's `attachment.put`)
 * and come back as inline `neutron-asset://<ULID>` images.
 *
 * Wave 4A: typing `#` or `@` opens a suggestion menu (`onSuggest`), picks
 * become chips, a clicked chip calls `onOpenMention`, and `jumpTo` puts the
 * caret on a body line (a relation view's bullet).
 *
 * Wave 2 E (line to action): `actions` draw on their lines (`lineActions.ts`),
 * and a "+ Action" button sits at the end of the hovered body line, or of the
 * caret's line, right after the editor in the tab order (`onLineAction`).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { Editor } from "@tiptap/core";
import { Slice, type Node as PMNode, type Schema } from "@tiptap/pm/model";
import { EditorState, Selection, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { EditorContent, useEditor } from "@tiptap/react";
import type { MentionNodeAttrs } from "@tiptap/extension-mention";
import type { SuggestionProps } from "@tiptap/suggestion";
import type { AttachmentMime, PlatformInfo } from "@neutron/contracts";
import { resolveAssetUrl } from "../shell/assetUrl.js";
import {
  editorExtensions,
  type MentionChar,
  type MentionItem,
} from "./extensions.js";
import {
  actionFor,
  lineAt,
  LineActions,
  lineActionsKey,
  lineText,
  type LineAction,
} from "./lineActions.js";
import { parseMarkdown, serializeMarkdown } from "./markdown.js";

const IMAGE_MIMES: ReadonlySet<string> = new Set<AttachmentMime>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export interface ImageFile {
  file: Blob;
  mime: AttachmentMime;
}

/** The allowlisted images on a clipboard or a drop (items first, then files). */
export function imageFiles(data: DataTransfer | null): ImageFile[] {
  if (!data) return [];
  const out: ImageFile[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file" || !IMAGE_MIMES.has(item.type)) continue;
    const file = item.getAsFile();
    if (file) out.push({ file, mime: item.type as AttachmentMime });
  }
  if (out.length > 0) return out;
  for (const file of Array.from(data.files)) {
    if (IMAGE_MIMES.has(file.type)) {
      out.push({ file, mime: file.type as AttachmentMime });
    }
  }
  return out;
}

/** The `#` / `@` menu while it is open. */
interface Menu {
  items: MentionItem[];
  index: number;
  rect: DOMRect | null;
  pick: (item: MentionItem) => void;
}

interface Props {
  /** The note this document belongs to: a new key loads with the caret at the top. */
  docKey: string;
  value: string;
  editable: boolean;
  platformOs: PlatformInfo["os"];
  onChange: (markdown: string) => void;
  /** Stores an image; resolves to its canonical `neutron-asset://<ULID>`, or null. */
  onImage?: (image: ImageFile) => Promise<string | null>;
  /** Receives the editable element, for focus moves from the shell. */
  domRef?: RefObject<HTMLElement | null>;
  /** Menu rows for a typed `#query` / `@query`. Absent: no menu, no chips. */
  onSuggest?: (char: MentionChar, query: string) => Promise<MentionItem[]>;
  /** A chip was clicked. */
  onOpenMention?: (char: MentionChar, id: string) => void;
  /** Put the caret on this body line once the document is loaded (`seq` re-fires it). */
  jumpTo?: { line: number; seq: number } | null;
  /** The note's actions, each drawn on the line that matches it. */
  actions?: readonly LineAction[];
  /** An action's checkbox on its line was ticked. */
  onToggleAction?: (id: string, done: boolean) => void;
  /** Lines just sent to be actions: no "+ Action" on them. */
  sent?: readonly string[];
  /** "+ Action" on a body line. Absent: no "+ Action" (the Original view). */
  onLineAction?: (line: { text: string; anchor: DOMRect }) => void;
  /** While `onLineAction` is set: "+ Action" on the caret's line, for the palette. */
  lineActionRef?: { current: (() => void) | null };
}

const NO_ACTIONS: readonly LineAction[] = [];
const NO_LINES: readonly string[] = [];

/** How long "+ Action" waits for the pointer after it leaves the body. */
const OFFER_GRACE_MS = 400;

/** Where "+ Action" sits: at the end of a body line's first row. */
interface Offer {
  el: HTMLElement;
  top: number;
  left: number;
  /** From the pointer (shown); otherwise the caret's line (shown on focus). */
  hover: boolean;
}

/** "+ Action" for the body line at `pos`, unless it is empty, already an action, or just sent. */
function offerAt(
  view: EditorView,
  pos: number,
  {
    actions,
    sent,
  }: { actions: readonly LineAction[]; sent: readonly string[] },
  hover: boolean,
): Offer | null {
  const line = lineAt(view.state.doc.resolve(pos));
  const text = line ? lineText(line.node) : "";
  if (!line || text === "" || actionFor(text, actions) || sent.includes(text))
    return null;
  const el = view.nodeDOM(line.pos);
  if (!(el instanceof HTMLElement)) return null;
  const r = el.getBoundingClientRect();
  return { el, top: r.top, left: r.right, hover };
}

export function RichEditor({
  docKey,
  value,
  editable,
  platformOs,
  onChange,
  onImage,
  domRef,
  onSuggest,
  onOpenMention,
  jumpTo = null,
  actions = NO_ACTIONS,
  sent = NO_LINES,
  onToggleAction,
  onLineAction,
  lineActionRef,
}: Props): React.JSX.Element {
  // What the editor shows, in Markdown: a `value` equal to it is our own echo.
  const shown = useRef(value);
  const loadedKey = useRef(docKey);
  const latest = useRef({
    onChange,
    onImage,
    platformOs,
    onSuggest,
    onOpenMention,
    actions,
    sent,
    onToggleAction,
  });
  latest.current = {
    onChange,
    onImage,
    platformOs,
    onSuggest,
    onOpenMention,
    actions,
    sent,
    onToggleAction,
  };

  const [offer, setOffer] = useState<Offer | null>(null);
  const offerRef = useRef<HTMLButtonElement | null>(null);
  /** Pending hide after the pointer left the body; reaching the button cancels it. */
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const keepOffer = useCallback(() => {
    clearTimeout(hideTimer.current);
  }, []);
  useEffect(() => keepOffer, [keepOffer]);
  /** "+ Action" for the caret's line: there for the keyboard, shown on focus. */
  const caretOffer = (view: EditorView) =>
    offerAt(view, view.state.selection.head, latest.current, false);

  const [menu, setMenuState] = useState<Menu | null>(null);
  const menuRef = useRef<Menu | null>(null);
  const setMenu = (m: Menu | null) => {
    menuRef.current = m;
    setMenuState(m);
  };

  const [options] = useState(() => ({
    extensions: [
      ...editorExtensions(
        (src) => resolveAssetUrl(src, latest.current.platformOs),
        onSuggest && {
          items: (char: MentionChar, query: string) =>
            latest.current.onSuggest?.(char, query) ?? Promise.resolve([]),
          render: () => {
            type P = SuggestionProps<MentionItem, MentionNodeAttrs>;
            const open = (p: P) => {
              const keep = menuRef.current?.index ?? 0;
              setMenu({
                items: p.items,
                index: Math.min(keep, Math.max(p.items.length - 1, 0)),
                rect: p.clientRect?.() ?? null,
                pick: (item) => {
                  p.command({ id: item.id, label: null });
                },
              });
            };
            return {
              onStart: open,
              onUpdate: open,
              onExit: () => {
                setMenu(null);
              },
              onKeyDown: ({ event }: { event: KeyboardEvent }) => {
                const m = menuRef.current;
                if (!m || m.items.length === 0) return false;
                const n = m.items.length;
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  const step = event.key === "ArrowDown" ? 1 : n - 1;
                  setMenu({ ...m, index: (m.index + step) % n });
                  return true;
                }
                if (event.key === "Enter" || event.key === "Tab") {
                  const item = m.items[m.index];
                  if (item) m.pick(item);
                  return true;
                }
                return false;
              },
            };
          },
        },
      ),
      LineActions.configure({
        actions: () => latest.current.actions,
        onToggle: (id, done) => {
          latest.current.onToggleAction?.(id, done);
        },
      }),
    ],
    content: parseMarkdown(value),
    editable,
    editorProps: {
      attributes: {
        class: "shell-body-input",
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": "Note body",
        spellcheck: "false",
      },
      clipboardTextParser: (
        text: string,
        _$ctx: unknown,
        _plain: boolean,
        view: EditorView,
      ) => markdownSlice(view.state.schema, text),
      handlePaste: (view: EditorView, event: ClipboardEvent) =>
        storeImages(view, imageFiles(event.clipboardData), null),
      handleDrop: (
        view: EditorView,
        event: DragEvent,
        _slice: Slice,
        moved: boolean,
      ) => {
        if (moved) return false;
        const at = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        });
        return storeImages(
          view,
          imageFiles(event.dataTransfer),
          at?.pos ?? null,
        );
      },
      handleClickOn: (_view: EditorView, _pos: number, node: PMNode) => {
        const open = latest.current.onOpenMention;
        if (node.type.name !== "mention" || !open) return false;
        const char = node.attrs["mentionSuggestionChar"] === "#" ? "#" : "@";
        open(char, String(node.attrs["id"] ?? ""));
        return true;
      },
    },
    onUpdate: ({ editor }: { editor: Editor }) => {
      const md = serializeMarkdown(editor.getJSON());
      if (md === shown.current) return;
      shown.current = md;
      latest.current.onChange(md);
    },
    onSelectionUpdate: ({ editor }: { editor: Editor }) => {
      setOffer((o) => (o?.hover ? o : caretOffer(editor.view)));
    },
  }));

  /** Upload, then insert each image on a line of its own at `at` (or the caret). */
  function storeImages(
    view: EditorView,
    images: ImageFile[],
    at: number | null,
  ): boolean {
    const store = latest.current.onImage;
    if (images.length === 0 || !store) return false;
    void (async () => {
      for (const image of images) {
        const src = await store(image).catch(() => null);
        if (src === null || view.isDestroyed) return;
        at = insertImage(view, src, at);
      }
    })();
    return true;
  }

  const editor = useEditor(options);

  useEffect(() => {
    const switched = loadedKey.current !== docKey;
    if (!switched && value === shown.current) return;
    loadedKey.current = docKey;
    shown.current = value;
    load(editor, value, switched);
  }, [editor, value, docKey]);

  useEffect(() => {
    editor.setEditable(editable, false);
  }, [editor, editable]);

  // New actions: redraw their lines; "+ Action" leaves a line that is one
  // now, or was just sent to be one.
  useEffect(() => {
    const { view } = editor;
    view.dispatch(view.state.tr.setMeta(lineActionsKey, true));
    setOffer(caretOffer(view));
  }, [editor, actions, sent]);

  /** Opens "+ Action" on the line `el`, or on no line (an empty text). */
  const pick = useCallback(
    (el: HTMLElement, anchor: DOMRect) => {
      const { view } = editor;
      const line = el.isConnected
        ? lineAt(view.state.doc.resolve(view.posAtDOM(el, 0)))
        : null;
      onLineAction?.({ text: line ? lineText(line.node) : "", anchor });
    },
    [editor, onLineAction],
  );

  useEffect(() => {
    if (!lineActionRef || !onLineAction) return;
    lineActionRef.current = () => {
      const { view } = editor;
      const { $head } = view.state.selection;
      const el = $head.depth > 0 ? view.nodeDOM($head.before()) : null;
      const at = el instanceof HTMLElement ? el : view.dom;
      pick(at, at.getBoundingClientRect());
    };
    return () => {
      lineActionRef.current = null;
    };
  }, [editor, lineActionRef, onLineAction, pick]);

  const onMouseOver = useCallback(
    (e: React.MouseEvent) => {
      const { view } = editor;
      if (!(e.target instanceof Node) || !view.dom.contains(e.target)) return;
      const pos = view.posAtDOM(e.target, 0);
      keepOffer();
      setOffer(offerAt(view, pos, latest.current, true) ?? caretOffer(view));
    },
    [editor, keepOffer],
  );
  /** The body scrolled: the button would float off its line. */
  const hideOffer = useCallback(() => {
    keepOffer();
    setOffer(caretOffer(editor.view));
  }, [editor, keepOffer]);
  /**
   * The pointer left the body and the button. The button sits in the margin
   * past the body's edge, so the way there always leaves the body: hide only
   * if the pointer hasn't reached it (or come back to a line) a moment later.
   */
  const onMouseLeave = useCallback(
    (e: React.MouseEvent) => {
      const to = e.relatedTarget;
      if (
        to instanceof Node &&
        (editor.view.dom.contains(to) || offerRef.current?.contains(to))
      ) {
        return;
      }
      keepOffer();
      hideTimer.current = setTimeout(hideOffer, OFFER_GRACE_MS);
    },
    [editor, keepOffer, hideOffer],
  );

  useEffect(() => {
    if (!domRef) return;
    domRef.current = editor.view.dom;
    return () => {
      if (domRef.current === editor.view.dom) domRef.current = null;
    };
  }, [editor, domRef]);

  // Jump once the note is loaded: `editable` flips on when loading ends.
  const jumped = useRef<number | null>(null);
  useEffect(() => {
    if (!jumpTo || !editable || jumped.current === jumpTo.seq) return;
    const pos = posOfLine(editor.state.doc, jumpTo.line);
    if (pos === null) return;
    jumped.current = jumpTo.seq;
    editor.chain().setTextSelection(pos).scrollIntoView().run();
    editor.view.focus();
  }, [editor, editable, jumpTo, value]);

  return (
    <>
      <EditorContent
        editor={editor}
        className="shell-body"
        {...(onLineAction && {
          onMouseOver,
          onMouseLeave,
          onScroll: hideOffer,
        })}
      />
      {offer && onLineAction && (
        <button
          ref={offerRef}
          type="button"
          className={`shell-line-add${offer.hover ? " is-shown" : ""}`}
          style={{ top: offer.top, left: offer.left }}
          onMouseEnter={keepOffer}
          onMouseLeave={onMouseLeave}
          onClick={(e) => {
            pick(offer.el, e.currentTarget.getBoundingClientRect());
          }}
        >
          + Action
        </button>
      )}
      {menu && menu.items.length > 0 && (
        <MentionMenu
          menu={menu}
          onHover={(index) => {
            setMenu({ ...menu, index });
          }}
        />
      )}
    </>
  );
}

/** The flat Gallery menu under a `#` / `@` token. Keys stay in the editor. */
function MentionMenu({
  menu,
  onHover,
}: {
  menu: Menu;
  onHover: (index: number) => void;
}): React.JSX.Element {
  const style = menu.rect
    ? { left: menu.rect.left, top: menu.rect.bottom + 4 }
    : undefined;
  return (
    <div
      className="shell-mention-menu"
      role="listbox"
      aria-label="Suggestions"
      style={style}
    >
      {menu.items.map((item, i) => (
        <div
          key={`${item.id}:${item.hint}`}
          role="option"
          aria-selected={i === menu.index}
          className={`shell-mention-option${i === menu.index ? " is-active" : ""}`}
          onMouseEnter={() => {
            onHover(i);
          }}
          onMouseDown={(e) => {
            // Keep focus (and the selection) in the editor.
            e.preventDefault();
            menu.pick(item);
          }}
        >
          <span>{item.label}</span>
          <span className="shell-mention-hint">{item.hint}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * The caret position at the start of body line `line`, walking the document
 * in the order `serializeMarkdown` writes it (one line per paragraph, heading
 * and item; a fence spans its lines). Null when the body is shorter.
 */
export function posOfLine(doc: PMNode, line: number): number | null {
  let at = 0;
  let hit: number | null = null;
  const blocks = (parent: PMNode, start: number) => {
    parent.forEach((node, offset) => {
      if (hit !== null) return;
      const pos = start + offset;
      if (node.type.name.endsWith("List")) {
        node.forEach((item, itemOffset) => {
          if (hit === null) blocks(item, pos + 1 + itemOffset + 1);
        });
        return;
      }
      const text = node.textContent;
      const lines =
        node.type.name === "codeBlock"
          ? 2 + (text === "" ? 0 : text.split("\n").length)
          : 1;
      if (line < at + lines) hit = pos + 1;
      at += lines;
    });
  };
  blocks(doc, 0);
  return hit;
}

/** Swap in a new document: no transaction, so no update event and no Undo entry. */
function load(editor: Editor, markdown: string, toTop: boolean) {
  const { state, view } = editor;
  const doc = state.schema.nodeFromJSON(parseMarkdown(markdown));
  const head = toTop ? 0 : Math.min(state.selection.head, doc.content.size);
  view.updateState(
    EditorState.create({
      doc,
      plugins: state.plugins,
      selection: Selection.near(doc.resolve(head)),
    }),
  );
}

/** Pasted text is Markdown: lists, tasks and blank lines survive the paste. */
function markdownSlice(schema: Schema, text: string): Slice {
  const doc = schema.nodeFromJSON(parseMarkdown(text));
  return new Slice(
    doc.content,
    doc.firstChild?.isTextblock ? 1 : 0,
    doc.lastChild?.isTextblock ? 1 : 0,
  );
}

/** Insert an image at `at`, starting a new line if it lands mid-line; returns the position after it. */
function insertImage(view: EditorView, src: string, at: number | null): number {
  const { state } = view;
  const image = state.schema.nodes["image"]?.create({ src, alt: "image" });
  if (!image) return at ?? state.selection.to;
  let pos = Math.min(at ?? state.selection.to, state.doc.content.size);
  let tr = state.tr;
  const $pos = state.doc.resolve(pos);
  if ($pos.parent.isTextblock && $pos.parentOffset > 0) {
    tr = tr.split(pos);
    pos += 2;
  }
  tr = tr.insert(pos, image);
  const after = pos + image.nodeSize;
  tr.setSelection(TextSelection.near(tr.doc.resolve(after)));
  view.dispatch(tr);
  return after;
}
