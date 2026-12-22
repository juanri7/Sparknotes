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
 * and a flag sits in the margin left of the hovered body line, or of the
 * caret's line, right after the editor in the tab order: pressed on an
 * action's line (`onRemoveAction`), not on a plain one (`onFlag`).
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
  lineAt,
  lineRoleFor,
  LineActions,
  lineActionsKey,
  lineFlashKey,
  linesAt,
  lineText,
  selectedLines,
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
  /**
   * Put the caret on this body line, or on the first of an action's `lines`
   * (and flash them all), once the document is loaded (`seq` re-fires it).
   */
  jumpTo?: { seq: number; line?: number; lines?: readonly string[] } | null;
  /** The jump `seq` was used: it landed, or nothing matched. It never fires again. */
  onJumped?: (seq: number) => void;
  /** The note's actions, each drawn on the line that matches it. */
  actions?: readonly LineAction[];
  /** An action's checkbox on its line was ticked. */
  onToggleAction?: (id: string, done: boolean) => void;
  /** Lines just sent to be actions: no flag on them. */
  sent?: readonly string[];
  /** The flag on a plain body line. Absent: no flag (the Original view). */
  onFlag?: (text: string) => void;
  /** "As one" on a selection across lines: one action standing for them all. */
  onAsOne?: (lines: readonly string[]) => void;
  /** "Each line" on a selection across lines: one action per line (the ones that aren't actions yet). */
  onEachLine?: (lines: readonly string[]) => void;
  /** An action's due chip on its line was clicked. */
  onDue?: (actionId: string, due: string | undefined, anchor: DOMRect) => void;
  /** While `onFlag` is set: the flag of the caret's line, for Mod+Enter and the palette. */
  lineActionRef?: { current: (() => void) | null };
  /** The pressed flag of an action's line. Absent: none (the Original view). */
  onRemoveAction?: (actionId: string) => void;
  /** While `onRemoveAction` is set: "Remove action" on the caret's line, null off an action's line. */
  removeActionRef?: { current: (() => void) | null };
}

const NO_ACTIONS: readonly LineAction[] = [];
const NO_LINES: readonly string[] = [];

/** How long the flag waits for the pointer after it leaves the body. */
const OFFER_GRACE_MS = 400;
/** How long the lines of a jumped-to action stay lit. */
const FLASH_MS = 1100;

/** Where the flag sits: in the margin, level with a body line's first row. */
interface Offer {
  el: HTMLElement;
  top: number;
  left: number;
  /** The line's text, for the flag on a plain line. */
  text?: string;
  /** The line is this open action's first: the flag is pressed. */
  remove?: string;
  /** The lines of a selection across several: the button makes one action of them. */
  lines?: readonly string[];
  /** Of `lines`, the ones "Each line" would make actions of; none: no such button. */
  each?: readonly string[];
  /** From the pointer (shown); otherwise the caret's line (shown on focus). */
  hover: boolean;
}

/**
 * The flag for the body line at `pos`: pressed on an open action's first
 * line. None on an empty line, one just sent, a done action's line or an
 * action's later line. A task line only ever gets the pressed one.
 */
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
  if (!line || text === "") return null;
  const role = lineRoleFor(text, actions);
  if (role && (!role.first || role.action.done)) return null;
  if (!role && (line.task || sent.includes(text))) return null;
  const el = view.nodeDOM(line.pos);
  if (!(el instanceof HTMLElement)) return null;
  return {
    el,
    top: el.getBoundingClientRect().top,
    left: view.dom.getBoundingClientRect().left,
    hover,
    text,
    ...(role && { remove: role.action.id }),
  };
}

/** The caret line's flag, clicked: Mod+Enter and the palette. */
function flagCaretLine(
  view: EditorView,
  l: {
    actions: readonly LineAction[];
    sent: readonly string[];
    onFlag?: ((text: string) => void) | undefined;
    onRemoveAction?: ((actionId: string) => void) | undefined;
  },
): void {
  const o = offerAt(view, view.state.selection.head, l, false);
  if (o?.remove !== undefined) l.onRemoveAction?.(o.remove);
  else if (o?.text) l.onFlag?.(o.text);
}

/** "Each line" and "As one" at the end of a selection that touches two or more body lines; none if they were all just sent or already belong to one action. */
function selectionOffer(
  view: EditorView,
  {
    actions,
    sent,
  }: { actions: readonly LineAction[]; sent: readonly string[] },
): Offer | null {
  const { from, to, empty } = view.state.selection;
  if (empty) return null;
  const lines = selectedLines(view.state.doc, from, to);
  if (lines.length < 2) return null;
  if (lines.every((l) => sent.includes(l))) return null;
  const owner = lineRoleFor(lines[0] ?? "", actions)?.action.id;
  if (
    owner !== undefined &&
    lines.every((l) => lineRoleFor(l, actions)?.action.id === owner)
  ) {
    return null;
  }
  const each = lines.filter(
    (l) => !sent.includes(l) && !lineRoleFor(l, actions),
  );
  const end = view.coordsAtPos(to);
  return {
    el: view.dom,
    top: end.top,
    left: end.right,
    hover: true,
    lines,
    each,
  };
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
  onJumped,
  actions = NO_ACTIONS,
  sent = NO_LINES,
  onToggleAction,
  onFlag,
  onAsOne,
  onEachLine,
  onDue,
  lineActionRef,
  onRemoveAction,
  removeActionRef,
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
    onRemoveAction,
    onFlag,
    onDue,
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
    onRemoveAction,
    onFlag,
    onDue,
  };

  const [offer, setOffer] = useState<Offer | null>(null);
  const offerRef = useRef<HTMLDivElement | null>(null);
  /** Pending hide after the pointer left the body; reaching the button cancels it. */
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const keepOffer = useCallback(() => {
    clearTimeout(hideTimer.current);
  }, []);
  useEffect(() => keepOffer, [keepOffer]);
  /** Typing hides the hover flag until the pointer really moves (`pointer`). */
  const typing = useRef(false);
  const pointer = useRef({ x: -1, y: -1 });
  /** The flag for the caret's line: there for the keyboard, shown on focus. */
  const caretOffer = (view: EditorView) =>
    selectionOffer(view, latest.current) ??
    offerAt(view, view.state.selection.head, latest.current, false);

  /** Publishes (or clears) `removeActionRef` for the caret's line; set below. */
  const syncRemove = useRef(() => {});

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
        onDue: (id, due, anchor) => {
          latest.current.onDue?.(id, due, anchor);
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
      handleKeyDown: (view: EditorView, e: KeyboardEvent) => {
        const mod = e.ctrlKey || e.metaKey;
        // ProseMirror claims every Enter, so the shell never hears this one;
        // in a code block it still leaves the block.
        if (
          mod &&
          e.key === "Enter" &&
          !e.shiftKey &&
          !e.altKey &&
          latest.current.onFlag &&
          !view.state.selection.$head.parent.type.spec.code
        ) {
          flagCaretLine(view, latest.current);
          return true;
        }
        // Typing, not a shortcut or a lone modifier, hides the hover flag.
        const typed =
          !mod &&
          !e.altKey &&
          (e.key.length === 1 ||
            ["Backspace", "Delete", "Enter"].includes(e.key));
        if (typed && !typing.current) {
          typing.current = true;
          setOffer((o) => (o?.hover && !o.lines ? caretOffer(view) : o));
        }
        return false;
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
      const sel = selectionOffer(editor.view, latest.current);
      setOffer(
        (o) =>
          sel ??
          (o?.hover && !o.lines && !typing.current
            ? o
            : caretOffer(editor.view)),
      );
      syncRemove.current();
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

  // New actions: redraw their lines; the flag follows a line that is one
  // now, or was just sent to be one.
  useEffect(() => {
    const { view } = editor;
    view.dispatch(view.state.tr.setMeta(lineActionsKey, true));
    setOffer(caretOffer(view));
    syncRemove.current();
  }, [editor, actions, sent]);

  useEffect(() => {
    if (!removeActionRef || !onRemoveAction) return;
    syncRemove.current = () => {
      const { view } = editor;
      const line = lineAt(view.state.selection.$head);
      const role =
        line && lineRoleFor(lineText(line.node), latest.current.actions);
      removeActionRef.current = role
        ? () => {
            latest.current.onRemoveAction?.(role.action.id);
          }
        : null;
    };
    syncRemove.current();
    return () => {
      syncRemove.current = () => {};
      removeActionRef.current = null;
    };
  }, [editor, removeActionRef, onRemoveAction]);

  useEffect(() => {
    if (!lineActionRef || !onFlag) return;
    lineActionRef.current = () => {
      flagCaretLine(editor.view, latest.current);
    };
    return () => {
      lineActionRef.current = null;
    };
  }, [editor, lineActionRef, onFlag]);

  const onMouseOver = useCallback(
    (e: React.MouseEvent) => {
      const { view } = editor;
      if (typing.current) return;
      if (!(e.target instanceof Node)) return;
      let pos: number;
      if (e.target === e.currentTarget) {
        // The margin left of the note: the line beside the pointer.
        const at = view.posAtCoords({
          left: view.dom.getBoundingClientRect().left + 1,
          top: e.clientY,
        });
        if (!at) return;
        pos = at.pos;
      } else {
        if (!view.dom.contains(e.target)) return;
        // A list's bullet column, on the way to the flag: no line there, so
        // the flag stays where it is.
        if (
          e.target instanceof Element &&
          /^(UL|OL|LI)$/.test(e.target.tagName)
        )
          return;
        pos = view.posAtDOM(e.target, 0);
      }
      keepOffer();
      const next =
        selectionOffer(view, latest.current) ??
        offerAt(view, pos, latest.current, true) ??
        caretOffer(view);
      // Down the margin this runs on every move: the same flag, no render.
      setOffer((o) =>
        o &&
        next &&
        !o.lines &&
        !next.lines &&
        o.el === next.el &&
        o.top === next.top &&
        o.hover === next.hover &&
        o.remove === next.remove
          ? o
          : next,
      );
    },
    [editor, keepOffer],
  );
  /** The margin's buttons leave focus (and the caret) in the note. */
  const keepFocus = (e: React.MouseEvent) => {
    e.preventDefault();
  };
  /** A real move after typing brings the hover flag back. */
  const onMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const moved =
        e.clientX !== pointer.current.x || e.clientY !== pointer.current.y;
      pointer.current = { x: e.clientX, y: e.clientY };
      if (!moved) return;
      // The margin is one element: moving down it crosses no line.
      if (!typing.current && e.target !== e.currentTarget) return;
      typing.current = false;
      onMouseOver(e);
    },
    [onMouseOver],
  );
  /** The body scrolled: the flag would float off its line. */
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

  // Jump once the note is loaded: `editable` flips on when loading ends. A
  // jump is used up the first time it runs, found or not, so a later edit
  // can't make it fire.
  const jumped = useRef<number | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => {
    if (!jumpTo || !editable || jumped.current === jumpTo.seq) return;
    jumped.current = jumpTo.seq;
    onJumped?.(jumpTo.seq);
    const { doc } = editor.state;
    const at = jumpTo.lines ? linesAt(doc, jumpTo.lines) : [];
    const first = at[0];
    const pos =
      jumpTo.lines !== undefined
        ? first === undefined
          ? null
          : first + 1
        : posOfLine(doc, jumpTo.line ?? -1);
    if (pos === null) return;
    editor.chain().setTextSelection(pos).scrollIntoView().run();
    editor.view.focus();
    if (at.length === 0) return;
    const flash = (positions: number[]) => {
      editor.view.dispatch(editor.state.tr.setMeta(lineFlashKey, positions));
    };
    flash(at);
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      flash([]);
    }, FLASH_MS);
  }, [editor, editable, jumpTo, onJumped]);
  useEffect(
    () => () => {
      clearTimeout(flashTimer.current);
    },
    [],
  );

  return (
    <>
      <EditorContent
        editor={editor}
        className="shell-body"
        {...(onFlag && {
          onMouseOver,
          onMouseMove,
          onMouseLeave,
          onScroll: hideOffer,
        })}
      />
      {offer && onFlag && (
        <div
          ref={offerRef}
          className={`shell-line-adds${offer.lines ? "" : " is-flag"}`}
          style={{ top: offer.top, left: offer.left }}
        >
          {offer.lines ? (
            <>
              {offer.each && offer.each.length > 0 && (
                <button
                  type="button"
                  className={`shell-line-add${offer.hover ? " is-shown" : ""}`}
                  onMouseEnter={keepOffer}
                  onMouseLeave={onMouseLeave}
                  onMouseDown={keepFocus}
                  onClick={() => {
                    onEachLine?.(offer.each ?? NO_LINES);
                    editor.view.focus();
                  }}
                >
                  Each line
                </button>
              )}
              <button
                type="button"
                className={`shell-line-add${offer.hover ? " is-shown" : ""}`}
                onMouseEnter={keepOffer}
                onMouseLeave={onMouseLeave}
                onMouseDown={keepFocus}
                onClick={() => {
                  onAsOne?.(offer.lines ?? NO_LINES);
                  editor.view.focus();
                }}
              >
                As one
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`shell-line-flag${offer.hover ? " is-shown" : ""}`}
              aria-label="Action"
              aria-pressed={offer.remove !== undefined}
              title={`${offer.remove !== undefined ? "Not an action" : "Make it an action"} (${platformOs === "macos" ? "⌘↵" : "Ctrl+Enter"})`}
              onMouseEnter={keepOffer}
              onMouseLeave={onMouseLeave}
              onMouseDown={keepFocus}
              onClick={() => {
                if (offer.remove !== undefined) onRemoveAction?.(offer.remove);
                else if (offer.text) onFlag(offer.text);
                // From the keyboard the flag may go with its line: back to writing.
                editor.view.focus();
              }}
            >
              <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden="true"
              >
                <path d="M3 15V1.5" />
                <path
                  d="M3 2.5h9.5l-2.5 3.5 2.5 3.5H3"
                  fill={offer.remove !== undefined ? "currentColor" : "none"}
                />
              </svg>
            </button>
          )}
        </div>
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
