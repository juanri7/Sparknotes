import { describe, expect, it } from "vitest";
import {
  applyMarkdownKeyDown,
  handleMarkdownEnter,
  handleMarkdownIndent,
  handleSmartUrlPaste,
  insertAttachmentMarkdown,
  stripAttachmentMarkdown,
  toggleMarkdownWrap,
  type TextState,
} from "./markdown-edit.js";

const caret = (value: string, pos = value.length): TextState => ({
  value,
  selectionStart: pos,
  selectionEnd: pos,
});

const sel = (value: string, start: number, end: number): TextState => ({
  value,
  selectionStart: start,
  selectionEnd: end,
});

describe("handleMarkdownEnter", () => {
  it("continues unordered `- ` and `* ` lists with indentation preserved", () => {
    expect(handleMarkdownEnter(caret("- milk"))).toEqual({
      value: "- milk\n- ",
      selectionStart: 9,
      selectionEnd: 9,
    });
    expect(handleMarkdownEnter(caret("  * eggs"))).toEqual({
      value: "  * eggs\n  * ",
      selectionStart: 13,
      selectionEnd: 13,
    });
  });

  it("increments ordered lists (`1. ` -> `2. `, `9. ` -> `10. `)", () => {
    expect(handleMarkdownEnter(caret("1. first"))).toEqual({
      value: "1. first\n2. ",
      selectionStart: 12,
      selectionEnd: 12,
    });
    expect(handleMarkdownEnter(caret("  9. ninth"))).toEqual({
      value: "  9. ninth\n  10. ",
      selectionStart: 17,
      selectionEnd: 17,
    });
  });

  it("continues task lists (`- [ ] ` and `- [x] `) with an unchecked checkbox", () => {
    expect(handleMarkdownEnter(caret("- [ ] ship"))).toEqual({
      value: "- [ ] ship\n- [ ] ",
      selectionStart: 17,
      selectionEnd: 17,
    });
    expect(handleMarkdownEnter(caret("  - [x] done"))).toEqual({
      value: "  - [x] done\n  - [ ] ",
      selectionStart: 21,
      selectionEnd: 21,
    });
    expect(handleMarkdownEnter(caret("* [X] done"))).toEqual({
      value: "* [X] done\n* [ ] ",
      selectionStart: 17,
      selectionEnd: 17,
    });
  });

  it("splits text cleanly when caret is in the middle of a list item", () => {
    const res = handleMarkdownEnter(caret("- hello world", 8));
    expect(res).toEqual({
      value: "- hello \n- world",
      selectionStart: 11,
      selectionEnd: 11,
    });
  });

  it("exits the list cleanly on an empty list item (strips marker)", () => {
    expect(handleMarkdownEnter(caret("- "))).toEqual({
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(handleMarkdownEnter(caret("first\n- "))).toEqual({
      value: "first\n",
      selectionStart: 6,
      selectionEnd: 6,
    });
    expect(handleMarkdownEnter(caret("first\n  3.   "))).toEqual({
      value: "first\n",
      selectionStart: 6,
      selectionEnd: 6,
    });
    expect(handleMarkdownEnter(caret("- [ ] "))).toEqual({
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    expect(handleMarkdownEnter(caret("- [x] "))).toEqual({
      value: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
  });

  it("returns null on plain text, before the marker, or with non-empty selection", () => {
    expect(handleMarkdownEnter(caret("plain paragraph"))).toBeNull();
    expect(handleMarkdownEnter(caret("-no-space"))).toBeNull();
    expect(handleMarkdownEnter(caret("- item", 0))).toBeNull();
    expect(handleMarkdownEnter(sel("- item", 2, 6))).toBeNull();
  });
});

describe("handleMarkdownIndent", () => {
  it("indents and outdents single list lines while keeping caret aligned", () => {
    const indented = handleMarkdownIndent(caret("- item", 4), false);
    expect(indented).toEqual({
      value: "  - item",
      selectionStart: 6,
      selectionEnd: 6,
    });
    const outdented = handleMarkdownIndent(indented as TextState, true);
    expect(outdented).toEqual({
      value: "- item",
      selectionStart: 4,
      selectionEnd: 4,
    });
  });

  it("outdents a single leading tab or partial space indent", () => {
    expect(handleMarkdownIndent(caret("\t- item", 3), true)).toEqual({
      value: "- item",
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(handleMarkdownIndent(caret(" - item", 3), true)).toEqual({
      value: "- item",
      selectionStart: 2,
      selectionEnd: 2,
    });
  });

  it("returns null on non-list lines when listOnly is true (preserves focus navigation)", () => {
    expect(handleMarkdownIndent(caret("hello world", 5), false)).toBeNull();
    expect(handleMarkdownIndent(caret("hello world", 5), true)).toBeNull();
  });

  it("indents/outdents non-list lines when listOnly is false (Mod+] / Mod+[)", () => {
    const indented = handleMarkdownIndent(caret("hello", 2), false, {
      listOnly: false,
    });
    expect(indented).toEqual({
      value: "  hello",
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(
      handleMarkdownIndent(indented as TextState, true, { listOnly: false }),
    ).toEqual({
      value: "hello",
      selectionStart: 2,
      selectionEnd: 2,
    });
  });

  it("indents and outdents multi-line list selections", () => {
    const text = "- one\n- two\n- three";
    const res = handleMarkdownIndent(sel(text, 2, 10), false);
    expect(res).toEqual({
      value: "  - one\n  - two\n- three",
      selectionStart: 4,
      selectionEnd: 14,
    });
    const back = handleMarkdownIndent(res as TextState, true);
    expect(back).toEqual({
      value: text,
      selectionStart: 2,
      selectionEnd: 10,
    });
  });

  it("handles Shift+Tab on an already unindented list line without leaking focus", () => {
    expect(handleMarkdownIndent(caret("- root", 6), true)).toEqual({
      value: "- root",
      selectionStart: 6,
      selectionEnd: 6,
    });
  });
});

describe("toggleMarkdownWrap", () => {
  it("wraps and unwraps bold, italic, and strikethrough around selected text", () => {
    const bold = toggleMarkdownWrap(sel("hello world", 6, 11), "**");
    expect(bold).toEqual({
      value: "hello **world**",
      selectionStart: 8,
      selectionEnd: 13,
    });
    expect(toggleMarkdownWrap(bold, "**")).toEqual({
      value: "hello world",
      selectionStart: 6,
      selectionEnd: 11,
    });

    const strike = toggleMarkdownWrap(sel("hello world", 6, 11), "~~");
    expect(strike).toEqual({
      value: "hello ~~world~~",
      selectionStart: 8,
      selectionEnd: 13,
    });
    expect(toggleMarkdownWrap(strike, "~~")).toEqual({
      value: "hello world",
      selectionStart: 6,
      selectionEnd: 11,
    });
  });

  it("distinguishes italic `*` from bold `**` when toggling", () => {
    const italicOnBold = toggleMarkdownWrap(sel("**world**", 2, 7), "*");
    expect(italicOnBold).toEqual({
      value: "***world***",
      selectionStart: 3,
      selectionEnd: 8,
    });
    expect(toggleMarkdownWrap(italicOnBold, "*")).toEqual({
      value: "**world**",
      selectionStart: 2,
      selectionEnd: 7,
    });
  });

  it("unwraps when the markers themselves are included in the selection", () => {
    expect(toggleMarkdownWrap(sel("**world**", 0, 9), "**")).toEqual({
      value: "world",
      selectionStart: 0,
      selectionEnd: 5,
    });
  });

  it("inserts an empty marker pair with caret inside when selection is collapsed", () => {
    expect(toggleMarkdownWrap(caret("hi ", 3), "**")).toEqual({
      value: "hi ****",
      selectionStart: 5,
      selectionEnd: 5,
    });
  });
});

describe("handleSmartUrlPaste", () => {
  it("wraps selected text into a Markdown link when pasting an http/https URL", () => {
    expect(
      handleSmartUrlPaste(
        sel("read the docs now", 9, 13),
        "https://example.com/a",
      ),
    ).toEqual({
      value: "read the [docs](https://example.com/a) now",
      selectionStart: 38,
      selectionEnd: 38,
    });
  });

  it("returns null on collapsed caret, non-URL paste, or URL-on-URL paste", () => {
    expect(
      handleSmartUrlPaste(caret("docs", 4), "https://example.com"),
    ).toBeNull();
    expect(handleSmartUrlPaste(sel("docs", 0, 4), "not a url")).toBeNull();
    expect(
      handleSmartUrlPaste(sel("docs", 0, 4), "javascript:alert(1)"),
    ).toBeNull();
    expect(
      handleSmartUrlPaste(
        sel("https://old.example.com", 0, 23),
        "https://new.example.com",
      ),
    ).toBeNull();
  });
});

describe("applyMarkdownKeyDown", () => {
  it("routes shortcuts and ignores IME composition or Mod+Enter", () => {
    expect(
      applyMarkdownKeyDown(caret("- item"), {
        key: "Enter",
        modKey: false,
        shiftKey: false,
        altKey: false,
        isComposing: true,
      }),
    ).toBeNull();

    // Mod+Enter belongs to Review in the shell — never intercepted.
    expect(
      applyMarkdownKeyDown(caret("- item"), {
        key: "Enter",
        modKey: true,
        shiftKey: false,
        altKey: false,
      }),
    ).toBeNull();

    expect(
      applyMarkdownKeyDown(sel("word", 0, 4), {
        key: "b",
        modKey: true,
        shiftKey: false,
        altKey: false,
      })?.value,
    ).toBe("**word**");

    expect(
      applyMarkdownKeyDown(sel("word", 0, 4), {
        key: "I",
        modKey: true,
        shiftKey: false,
        altKey: false,
      })?.value,
    ).toBe("*word*");

    expect(
      applyMarkdownKeyDown(sel("word", 0, 4), {
        key: "X",
        modKey: true,
        shiftKey: true,
        altKey: false,
      })?.value,
    ).toBe("~~word~~");

    expect(
      applyMarkdownKeyDown(caret("plain"), {
        key: "]",
        modKey: true,
        shiftKey: false,
        altKey: false,
      })?.value,
    ).toBe("  plain");

    expect(
      applyMarkdownKeyDown(caret("  plain"), {
        key: "[",
        modKey: true,
        shiftKey: false,
        altKey: false,
      })?.value,
    ).toBe("plain");
  });
});

describe("attachment markdown helpers", () => {
  const id = "01J00000000000000000000001";

  it("inserts and strips canonical neutron-asset:// markdown references", () => {
    const inserted = insertAttachmentMarkdown(caret("hello"), id);
    expect(inserted.value).toBe(`hello\n![image](neutron-asset://${id})`);
    expect(stripAttachmentMarkdown(inserted.value, id)).toBe("hello");
  });

  it("does not add an extra newline at start of body or after whitespace", () => {
    expect(insertAttachmentMarkdown(caret(""), id).value).toBe(
      `![image](neutron-asset://${id})`,
    );
    expect(insertAttachmentMarkdown(caret("hello\n"), id).value).toBe(
      `hello\n![image](neutron-asset://${id})`,
    );
  });
});
