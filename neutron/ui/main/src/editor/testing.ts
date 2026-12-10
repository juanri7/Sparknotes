/**
 * Test helpers for the rich body: drive it the way the shell's tests drove
 * the old `<textarea>` (read its Markdown, replace it as a user edit would).
 * Imported by tests only.
 */
import { act } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { parseMarkdown, serializeMarkdown } from "./markdown.js";

// jsdom has no layout: ProseMirror measures a Range when it scrolls the
// caret into view (a picked mention, a jump to a line).
const rangeProto = Range.prototype as Partial<
  Pick<Range, "getClientRects" | "getBoundingClientRect">
>;
if (typeof rangeProto.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", {
    value: () => [],
  });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    value: () => new DOMRect(),
  });
}

/** The TipTap editor behind a rich body element (TipTap sets `dom.editor`). */
export function editorOf(el: HTMLElement): Editor {
  const editor = (el as HTMLElement & { editor?: Editor }).editor;
  if (!editor) throw new Error("not a rich editor");
  return editor;
}

/** The body's Markdown as it would be saved. */
export function markdownOf(el: HTMLElement): string {
  return serializeMarkdown(editorOf(el).getJSON());
}

/** Replace the whole body the way a user edit does (an update event, so autosave runs). */
export function typeMarkdown(el: HTMLElement, markdown: string): void {
  act(() => {
    editorOf(el).commands.setContent(parseMarkdown(markdown));
  });
}
