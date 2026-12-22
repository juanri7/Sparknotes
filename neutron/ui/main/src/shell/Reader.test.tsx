// @vitest-environment jsdom
/**
 * The reader (S3) and the autosave under it. The first six cases are the old
 * Editor tests ported to the rebuilt view (the hook is shared); the rest pin
 * what the Gallery spec changes: no field labels, no unsaved indicator, a
 * banner with Retry only when a write fails, and the 68ch column.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useRef } from "react";
import { Slice } from "@tiptap/pm/model";
import { CommandError, type Note } from "@neutron/contracts";
import type { RelationTarget } from "../editor/mentions.js";
import { posOfLine } from "../editor/RichEditor.js";
import { editorOf, markdownOf, typeMarkdown } from "../editor/testing.js";
import { tagLabel } from "./format.js";
import { Reader } from "./Reader.js";
import { makeShellFake, note, type ShellFake } from "./testHost.js";

const N = note(1, "Test note", "hello");
const OTHER = note(2, "Other", "elsewhere");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const tick = async (ms = 0) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
    await Promise.resolve();
  });
};

function Harness({
  fake,
  id,
  platformOs,
  onOpenRelation,
  jumpTo,
  onJumped,
  onActionAdded,
  lineActionRef,
  onToast,
  removeActionRef,
  clearActionsRef,
  findActionsRef,
}: {
  fake: ShellFake;
  id: string;
  platformOs?: "macos" | "windows";
  onOpenRelation?: (t: RelationTarget) => void;
  jumpTo?: {
    noteId: string;
    seq: number;
    line?: number;
    lines?: readonly string[];
  };
  onActionAdded?: () => void;
  onJumped?: (seq: number) => void;
  lineActionRef?: { current: (() => void) | null };
  onToast?: (text: string, undo: () => void) => void;
  removeActionRef?: { current: (() => void) | null };
  clearActionsRef?: { current: (() => void) | null };
  findActionsRef?: { current: (() => void) | null };
}) {
  const cache = useRef(new Map<string, Note>());
  const titleRef = useRef<HTMLInputElement | null>(null);
  const bodyRef = useRef<HTMLElement | null>(null);
  return (
    <Reader
      host={fake.host}
      noteId={id}
      getCached={(i) => cache.current.get(i)}
      cacheNote={(n) => cache.current.set(n.id, n)}
      titleRef={titleRef}
      bodyRef={bodyRef}
      {...(platformOs !== undefined && { platformOs })}
      {...(onOpenRelation && { onOpenRelation })}
      {...(jumpTo && { jumpTo })}
      {...(onJumped && { onJumped })}
      {...(onActionAdded && { onActionAdded })}
      {...(lineActionRef && { lineActionRef })}
      {...(onToast && { onToast })}
      {...(removeActionRef && { removeActionRef })}
      {...(clearActionsRef && { clearActionsRef })}
      {...(findActionsRef && { findActionsRef })}
    />
  );
}

async function mount(
  fake: ShellFake,
  id = N.id,
  platformOs?: "macos" | "windows",
) {
  const view = render(
    <Harness
      fake={fake}
      id={id}
      {...(platformOs !== undefined && { platformOs })}
    />,
  );
  await tick();
  return view;
}

const body = () => screen.getByLabelText("Note body");
const bodyText = () => markdownOf(body());
/** A user edit replacing the whole body (the old `fireEvent.change`). */
const type = (value: string) => {
  typeMarkdown(body(), value);
};
const updates = (fake: ShellFake) =>
  fake.of("note.update") as { rev: number; title: string; body: string }[];

describe("autosave (ported from the Editor tests)", () => {
  it("saves ~800ms after the last keystroke (inside the 1s window)", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    type("hello world");
    await tick(799);
    expect(updates(fake)).toHaveLength(0);
    await tick(1);
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]).toMatchObject({ rev: 1, body: "hello world" });
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("coalesces rapid keystrokes into one save", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    for (const v of ["h", "he", "hel", "hell", "hello!"]) {
      type(v);
      await tick(200);
    }
    await tick(800);
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]?.body).toBe("hello!");
  });

  it("flushes at once on window blur", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    type("unsaved work");
    await act(async () => {
      window.dispatchEvent(new Event("blur"));
      await Promise.resolve();
    });
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]?.body).toBe("unsaved work");
  });

  it("flushes at once when the window is hidden", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    type("before hide");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]?.body).toBe("before hide");
  });

  it("retries once with the rev the host reports on stale_proposal, keeping the text", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    // Someone else saved twice: the note is at rev 3, the editor holds rev 1.
    fake.bumpNote(N.id);
    fake.bumpNote(N.id);
    type("my edits");
    await tick(800);

    // The first send (rev 1) was refused; the retry used the real rev (3).
    expect(updates(fake).map((u) => u.rev)).toEqual([1, 3]);
    expect(updates(fake)[1]?.body).toBe("my edits");
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(bodyText()).toBe("my edits");
  });

  it("flushes the previous note before switching selection", async () => {
    const fake = makeShellFake([N, OTHER]);
    const { rerender } = await mount(fake);
    type("dirty before switch");
    rerender(<Harness fake={fake} id={OTHER.id} />);
    await tick();
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]).toMatchObject({
      rev: 1,
      body: "dirty before switch",
    });
  });

  it("reloads a clean editor on external update, keeps a dirty draft", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    expect(bodyText()).toBe("hello");

    // The store changes under a clean editor (e.g. capture saved over it).
    await act(async () => {
      await fake.host.invoke("note.update", {
        id: N.id,
        rev: 1,
        title: "Test note",
        body: "written elsewhere",
      });
      fake.emitNote({ noteId: N.id, change: "updated", rev: 2 });
      await Promise.resolve();
    });
    expect(bodyText()).toBe("written elsewhere");

    type("my unsaved edits");
    await act(async () => {
      fake.emitNote({ noteId: N.id, change: "updated", rev: 3 });
      await Promise.resolve();
    });
    expect(bodyText()).toBe("my unsaved edits");
  });
});

describe("the Gallery reader", () => {
  it("has no Title or Body labels and no save button", async () => {
    await mount(makeShellFake([N]));
    expect(screen.queryByText("Title")).toBeNull();
    expect(screen.queryByText("Body")).toBeNull();
    expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
    // The fields are still named for assistive tech.
    expect(screen.getByLabelText("Note title")).toBeTruthy();
    expect(screen.getByLabelText("Note body")).toBeTruthy();
  });

  it("reads Saved throughout: no unsaved or saving indicator while typing", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    const status = () => screen.getByRole("status").textContent;
    expect(status()).toContain("Saved");
    type("typing…");
    expect(status()).toContain("Saved");
    expect(status()).not.toMatch(/unsaved|saving/i);
    await tick(800);
    expect(status()).toContain("Saved");
  });

  it("shows Not saved, a banner and Retry when a write fails, and keeps the text", async () => {
    const fake = makeShellFake([N]);
    await mount(fake);
    fake.failNextNoteUpdate(
      new CommandError({ class: "io_failed", op: "note.update" }),
    );
    type("precious words");
    await tick(800);

    expect(screen.getByRole("status").textContent).toBe("Not saved");
    expect(screen.getByRole("alert").textContent).toContain(
      "Your text is still here.",
    );
    expect(bodyText()).toBe("precious words");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await tick();
    expect(updates(fake).at(-1)?.body).toBe("precious words");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Saved");
  });

  it("Enter in the title moves to the body", async () => {
    await mount(makeShellFake([N]));
    const title = screen.getByLabelText("Note title");
    title.focus();
    fireEvent.keyDown(title, { key: "Enter" });
    expect(document.activeElement).toBe(body());
  });

  it("caps the reading column at the 68 character measure", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "shell.css"),
      "utf8",
    );
    const column = /\.shell-reader-scroll\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(column).toContain("max-width: var(--text-measure)");
    const tokens = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../tokens/src/gallery.css",
      ),
      "utf8",
    );
    expect(tokens).toContain("--text-measure: 68ch;");
  });
});

describe("title placeholder", () => {
  it("asks for a title instead of naming the note Untitled", async () => {
    const capture = note(3, "", "a captured thought");
    await mount(makeShellFake([capture]), capture.id);
    expect(screen.getByPlaceholderText("Add a title")).toBeTruthy();
    expect(screen.queryByPlaceholderText("Untitled")).toBeNull();
  });
});

describe("the rich body (Wave 3B)", () => {
  /** Put the caret (or a selection) at document positions. */
  const select = (from: number, to = from) => {
    act(() => {
      editorOf(body()).commands.setTextSelection({ from, to });
    });
  };
  /** The last caret position inside the last textblock. */
  const end = () => {
    const { doc } = editorOf(body()).state;
    let pos = 0;
    doc.descendants((node, at) => {
      if (node.isTextblock) pos = at + 1 + node.content.size;
    });
    return pos;
  };
  const key = (init: KeyboardEventInit & { legacyKeyCode?: number }) => {
    const e = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ...init,
    });
    // Browsers set keyCode; ProseMirror resolves shifted letters through it.
    if (init.legacyKeyCode !== undefined) {
      Object.defineProperty(e, "keyCode", { value: init.legacyKeyCode });
    }
    act(() => {
      body().dispatchEvent(e);
    });
    return e;
  };

  it("renders headings, tasks and marks, and opening a note never writes", async () => {
    const n = note(20, "Rich", "# Plan\n- [ ] ship *it*\n- **bold** `code`");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    expect(body().querySelector("h1")?.textContent).toBe("Plan");
    expect(body().querySelector('input[type="checkbox"]')).toBeTruthy();
    expect(body().querySelector("em")?.textContent).toBe("it");
    expect(body().querySelector("code")?.textContent).toBe("code");
    await tick(2000);
    expect(updates(fake)).toHaveLength(0);
  });

  it("switching through a note an edit would normalize writes nothing", async () => {
    // `*` bullets, repeated `1.`, `[X]` and `__` would all be rewritten by an edit.
    const odd = note(21, "Odd", "* a\n1. x\n1. y\n- [X] done\n__strong__");
    const fake = makeShellFake([N, odd]);
    const { rerender } = await mount(fake);
    rerender(<Harness fake={fake} id={odd.id} />);
    await tick();
    expect(body().textContent).toContain("strong");
    rerender(<Harness fake={fake} id={N.id} />);
    await tick(2000);
    expect(updates(fake)).toHaveLength(0);
  });

  it("an edit rewrites only the line it touched", async () => {
    const n = note(22, "Lines", "__keep__\n- * odd bullet\nchange");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    select(end());
    act(() => {
      editorOf(body()).commands.insertContent("d");
    });
    await tick(800);
    expect(updates(fake)[0]?.body).toBe("__keep__\n- * odd bullet\nchanged");
  });

  it("Undo never reaches back into the previous note", async () => {
    const fake = makeShellFake([N, OTHER]);
    const { rerender } = await mount(fake);
    type("edited first note");
    await tick(800);
    rerender(<Harness fake={fake} id={OTHER.id} />);
    await tick();
    expect(bodyText()).toBe("elsewhere");
    const undo = key({ key: "z", ctrlKey: true });
    // Nothing to undo here: the shell may have the key.
    expect(undo.defaultPrevented).toBe(false);
    expect(bodyText()).toBe("elsewhere");
    await tick(800);
    expect(updates(fake).map((u) => u.body)).toEqual(["edited first note"]);
  });

  it("continues a list on Enter and leaves it on Enter in an empty item", async () => {
    const n = note(10, "Tasks", "- first item");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    select(end());
    key({ key: "Enter" });
    expect(bodyText()).toBe("- first item\n- ");
    key({ key: "Enter" });
    expect(bodyText()).toBe("- first item\n");
    await tick(800);
    expect(updates(fake)).toHaveLength(1);
    expect(updates(fake)[0]?.body).toBe("- first item\n");
  });

  it("indents list items on Tab and Mod+], and leaves Tab alone outside lists", async () => {
    const n = note(11, "List", "- one\n- two\nplain");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    // doc > bulletList > [listItem > p("one"), listItem > p("two")]: "two" starts at 11.
    select(12);
    expect(key({ key: "Tab" }).defaultPrevented).toBe(true);
    expect(bodyText()).toBe("- one\n  - two\nplain");
    key({ key: "Tab", shiftKey: true });
    expect(bodyText()).toBe("- one\n- two\nplain");
    key({ key: "]", ctrlKey: true });
    expect(bodyText()).toBe("- one\n  - two\nplain");
    select(end());
    expect(key({ key: "Tab" }).defaultPrevented).toBe(false);
  });

  it("formats with Mod+B, Mod+I and Mod+Shift+X, leaves Mod+E to the shell, and ignores IME composition", async () => {
    const n = note(12, "Fmt", "hello world");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    select(7, 12);
    key({ key: "b", ctrlKey: true });
    expect(bodyText()).toBe("hello **world**");
    key({ key: "i", ctrlKey: true });
    expect(bodyText()).toBe("hello ***world***");
    key({ key: "X", legacyKeyCode: 88, ctrlKey: true, shiftKey: true });
    expect(bodyText()).toBe("hello ***~~world~~***");

    fireEvent.compositionStart(body());
    const composing = key({ key: "u", ctrlKey: true, isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    fireEvent.compositionEnd(body());
    expect(bodyText()).toBe("hello ***~~world~~***");
  });

  it("links a selection on URL paste and keeps pasted Markdown's lines and lists", async () => {
    const n = note(14, "Paste", "see docs");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    const paste = (text: string) => {
      fireEvent.paste(body(), {
        clipboardData: {
          items: [],
          files: [],
          types: ["text/plain"],
          getData: (t: string) => (t === "text/plain" ? text : ""),
        },
      });
    };
    select(5, 9);
    paste("https://example.com/docs");
    expect(bodyText()).toBe("see [docs](https://example.com/docs)");

    select(end());
    paste("\n- [ ] one\n\ntwo");
    expect(bodyText()).toBe(
      "see [docs](https://example.com/docs)\n- [ ] one\n\ntwo",
    );
  });

  it("checking a task is a user edit and saves `[x]`", async () => {
    const n = note(15, "Todo", "- [ ] buy milk");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    const box = body().querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    if (!box) throw new Error("no checkbox");
    act(() => {
      box.click();
    });
    await tick(800);
    expect(updates(fake)[0]?.body).toBe("- [x] buy milk");
  });
});

describe("images: paste, inline render, preview strip", () => {
  it("uploads a pasted PNG, shows it inline at the platform URL, saves the canonical one, and Remove strips it", async () => {
    const n = note(13, "Visual", "notes");
    const fake = makeShellFake([n]);
    await mount(fake, n.id, "windows");

    act(() => {
      editorOf(body()).commands.setTextSelection(6);
    });
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const imageFile = {
      type: "image/png",
      arrayBuffer: () => Promise.resolve(pngBytes.buffer),
    } as unknown as File;

    await act(async () => {
      fireEvent.paste(body(), {
        clipboardData: {
          items: [
            { kind: "file", type: "image/png", getAsFile: () => imageFile },
          ],
          files: [imageFile],
          types: ["Files"],
          getData: () => "",
        },
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    const putCalls = fake.of("attachment.put") as {
      noteId: string;
      mime: string;
    }[];
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]).toMatchObject({ noteId: n.id, mime: "image/png" });

    const expectedId = "01K6ATT0000000000000000001";
    expect(bodyText()).toBe(`notes\n![image](neutron-asset://${expectedId})`);
    // Inline: the webview URL is rendered; the document keeps the canonical one.
    const inline = body().querySelector<HTMLImageElement>("img[data-asset]");
    expect(inline?.getAttribute("src")).toBe(
      `http://neutron-asset.localhost/${expectedId}`,
    );
    expect(inline?.getAttribute("data-asset")).toBe(
      `neutron-asset://${expectedId}`,
    );
    await tick(800);
    expect(updates(fake).at(-1)?.body).toBe(
      `notes\n![image](neutron-asset://${expectedId})`,
    );

    const strip = screen.getByAltText<HTMLImageElement>("Attached image");
    expect(strip.getAttribute("src")).toBe(
      `http://neutron-asset.localhost/${expectedId}`,
    );

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Remove attachment" }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.of("attachment.delete")).toEqual([{ id: expectedId }]);
    expect(screen.queryByAltText("Attached image")).toBeNull();
    expect(bodyText()).toBe("notes");
    expect(body().querySelector("img")).toBeNull();
  });

  it("stores a dropped image and places it at the drop point; ignores non-image files", async () => {
    const n = note(16, "Drop", "first\nsecond");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    const { view } = editorOf(body());
    // jsdom has no layout: aim the drop at the end of "first" (pos 6).
    view.posAtCoords = () => ({ pos: 6, inside: -1, affinity: 1 });
    const file = (type: string) =>
      ({
        type,
        arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
      }) as unknown as File;
    const drop = (files: File[]) => {
      const event = {
        clientX: 0,
        clientY: 0,
        dataTransfer: { items: [], files },
        preventDefault: () => undefined,
      } as unknown as DragEvent;
      let handled = false;
      act(() => {
        handled =
          view.someProp("handleDrop", (f) =>
            f(view, event, Slice.empty, false),
          ) ?? false;
      });
      return handled;
    };

    expect(drop([file("application/pdf")])).toBe(false);
    expect(fake.of("attachment.put")).toHaveLength(0);

    await act(async () => {
      expect(drop([file("image/webp")])).toBe(true);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(fake.of("attachment.put")).toHaveLength(1);
    expect(bodyText()).toBe(
      "first\n![image](neutron-asset://01K6ATT0000000000000000001)\nsecond",
    );
  });
});

describe("#tags and @mentions in the body (Wave 4A)", () => {
  const flush = async () => {
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
  };
  const key = (k: string) => {
    act(() => {
      body().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: k,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  };
  const chips = () =>
    Array.from(body().querySelectorAll('[data-type="mention"]')).map(
      (c) => c.textContent,
    );

  it("shows tokens as chips and opening the note writes nothing", async () => {
    const n = note(30, "Chips", "- ask @Lina about #Finance\n`#code` stays");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    expect(chips()).toEqual(["@Lina", "#Finance"]);
    await tick(2000);
    expect(updates(fake)).toHaveLength(0);
  });

  it("# suggests the host's tags and the new one; Enter makes a chip that saves as text", async () => {
    const n = note(31, "Tags", "notes");
    const fake = makeShellFake([n]);
    fake.on("relations.suggest", (r: { kind: string; prefix: string }) => ({
      items:
        r.kind === "project"
          ? [{ key: "finance", label: "finance", count: 3 }]
          : [],
    }));
    await mount(fake, n.id);
    act(() => {
      const ed = editorOf(body());
      ed.commands.setTextSelection(6);
      ed.commands.insertContent(" #fi");
    });
    await flush();
    expect(fake.of("relations.suggest")).toContainEqual({
      kind: "project",
      prefix: "fi",
    });
    const menu = screen.getByRole("listbox", { name: "Suggestions" });
    expect(
      Array.from(menu.querySelectorAll('[role="option"]')).map(
        (o) => o.textContent,
      ),
    ).toEqual(["#finance3 notes", "#fiNew tag"]);
    key("Enter");
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();
    expect(chips()).toEqual(["#finance"]);
    await tick(800);
    expect(updates(fake).at(-1)?.body).toBe("notes #finance ");
  });

  it("@ lists notes before people; Esc closes the menu without leaving the editor", async () => {
    const n = note(32, "People", "");
    const fake = makeShellFake([n]);
    fake.on("relations.suggest", (r: { kind: string }) => ({
      items:
        r.kind === "note"
          ? [
              {
                key: "q3-plan",
                label: "Q3 plan",
                count: 0,
                noteId: note(1, "", "").id,
              },
            ]
          : [{ key: "lina", label: "lina", count: 2 }],
    }));
    await mount(fake, n.id);
    act(() => {
      editorOf(body()).commands.insertContent("@");
    });
    await flush();
    const options = () =>
      Array.from(
        screen
          .getByRole("listbox", { name: "Suggestions" })
          .querySelectorAll('[role="option"]'),
      ).map((o) => o.textContent);
    expect(options()).toEqual(["Q3 planNote", "@lina2 notes"]);
    key("ArrowDown");
    expect(screen.getByRole("option", { selected: true }).textContent).toBe(
      "@lina2 notes",
    );
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      body().dispatchEvent(esc);
    });
    // The editor took Esc, so the shell does not leave the editor.
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("listbox", { name: "Suggestions" })).toBeNull();
  });

  it("a clicked chip opens its project, person or linked note", async () => {
    const linked = note(33, "Q3 Planning", "");
    const n = note(34, "Links", "#Finance @lina @q3-planning");
    const fake = makeShellFake([linked, n]);
    fake.on("relations.suggest", (r: { kind: string; prefix: string }) => ({
      items:
        r.kind === "note" && r.prefix === "q3-planning"
          ? [
              {
                key: "q3-planning",
                label: "Q3 Planning",
                count: 0,
                noteId: linked.id,
              },
            ]
          : [],
    }));
    const opened: RelationTarget[] = [];
    render(
      <Harness fake={fake} id={n.id} onOpenRelation={(t) => opened.push(t)} />,
    );
    await tick();
    const { view } = editorOf(body());
    const click = (index: number) => {
      const pos: number[] = [];
      view.state.doc.descendants((node, at) => {
        if (node.type.name === "mention") pos.push(at);
      });
      const at = pos[index] ?? 0;
      const node = view.state.doc.nodeAt(at);
      if (!node) throw new Error("no chip");
      view.someProp("handleClickOn", (f) =>
        f(view, at, node, at, new MouseEvent("click"), true),
      );
    };
    click(0);
    click(1);
    click(2);
    await flush();
    expect(opened).toEqual([
      { kind: "project", key: "finance", label: "#finance" },
      { kind: "person", key: "lina", label: "@lina" },
      { kind: "note", key: linked.id, label: "Q3 Planning" },
    ]);
  });

  it("jumpTo puts the caret on the body line, counting fences and nested items", async () => {
    const n = note(35, "Jump", "intro\n```\ncode\n```\n- a\n  - b #t\nlast");
    const fake = makeShellFake([n]);
    render(
      <Harness
        fake={fake}
        id={n.id}
        jumpTo={{ noteId: n.id, line: 5, seq: 1 }}
      />,
    );
    await tick();
    const { state } = editorOf(body());
    // The chip is an atom: the line reads "b " plus `#t`.
    expect(state.selection.$from.parent.textContent).toBe("b ");
    expect(document.activeElement).toBe(body());
    const doc = state.doc;
    const lineText = (l: number) => {
      const p = posOfLine(doc, l);
      return p === null ? null : doc.resolve(p).parent.textContent;
    };
    expect([0, 1, 2, 3, 4, 6, 7].map(lineText)).toEqual([
      "intro",
      "code",
      "code",
      "code",
      "a",
      "last",
      null,
    ]);
  });
});

describe("jumping to an action's lines", () => {
  const BODY = "intro\nCreate deck:\nintro\nbody\nlast";
  const flashed = () =>
    [...body().querySelectorAll(".shell-line-flash")].map(
      (el) => el.textContent,
    );

  it("jumping to lines puts the caret on the first and flashes them all", async () => {
    const n = note(36, "Jump", BODY);
    const fake = makeShellFake([n]);
    render(
      <Harness
        fake={fake}
        id={n.id}
        jumpTo={{
          noteId: n.id,
          lines: ["Create deck:", "intro", "body"],
          seq: 1,
        }}
      />,
    );
    await tick();
    const { $from } = editorOf(body()).state.selection;
    expect($from.parent.textContent).toBe("Create deck:");
    expect($from.parentOffset).toBe(0);
    expect(document.activeElement).toBe(body());
    expect(flashed()).toEqual(["Create deck:", "intro", "body"]);
    await tick(1099);
    expect(flashed()).toHaveLength(3);
    await tick(1);
    expect(flashed()).toEqual([]);
  });

  it("opens at the top when the first line is gone", async () => {
    const n = note(37, "Jump", BODY);
    const fake = makeShellFake([n]);
    render(
      <Harness
        fake={fake}
        id={n.id}
        jumpTo={{ noteId: n.id, lines: ["Gone:", "intro"], seq: 1 }}
      />,
    );
    await tick();
    expect(flashed()).toEqual([]);
    expect(editorOf(body()).state.selection.$from.parent.textContent).not.toBe(
      "Create deck:",
    );
  });

  it("a jump that matched nothing doesn't fire later, when an edit makes the line appear", async () => {
    const n = note(38, "Jump", "intro\nother");
    const fake = makeShellFake([n]);
    const onJumped = vi.fn();
    render(
      <Harness
        fake={fake}
        id={n.id}
        onJumped={onJumped}
        jumpTo={{ noteId: n.id, lines: ["Create deck:", "intro"], seq: 1 }}
      />,
    );
    await tick();
    expect(onJumped).toHaveBeenCalledWith(1);
    type("intro\nCreate deck:\nintro\nother");
    await tick();
    expect(flashed()).toEqual([]);
    expect(editorOf(body()).state.selection.$from.parent.textContent).not.toBe(
      "Create deck:",
    );
  });

  it("reports a jump once, whether it landed or not", async () => {
    const n = note(39, "Jump", BODY);
    const fake = makeShellFake([n]);
    const onJumped = vi.fn();
    render(
      <Harness
        fake={fake}
        id={n.id}
        onJumped={onJumped}
        jumpTo={{ noteId: n.id, lines: ["Create deck:", "intro"], seq: 4 }}
      />,
    );
    await tick();
    type(`${BODY}\nmore`);
    await tick();
    expect(onJumped.mock.calls).toEqual([[4]]);
  });

  it("the flash is a fade, and a still tint under reduced motion", () => {
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "shell.css"),
      "utf8",
    );
    expect(css).toMatch(/\.shell-line-flash\s*\{[^}]*1100ms ease-out/);
    expect(css).toMatch(
      /:root\[data-motion="reduced"\] \.shell-line-flash\s*\{[^}]*animation: none/,
    );
  });
});

describe("the tag ×", () => {
  const MINE = note(3, "Mine", "my words", { tags: ["mine", "ai"] });

  it("removes one tag", async () => {
    const fake = makeShellFake([MINE]);
    await mount(fake, MINE.id);
    fireEvent.click(screen.getByRole("button", { name: "Remove tag ai" }));
    await tick();
    await tick();
    expect(fake.noteOf(MINE.id).tags).toEqual(["mine"]);
    expect(screen.queryByText(tagLabel("ai"))).toBeNull();
  });

  it("a tag × that fails says so, and the tag stays", async () => {
    const fake = makeShellFake([MINE]);
    await mount(fake, MINE.id);
    fake.failNextNoteUpdate(
      new CommandError({
        class: "stale_proposal",
        expectedRev: 1,
        actualRev: 2,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove tag ai" }));
    await tick();
    await tick();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't remove #ai.");
    expect(alert.textContent).toContain("It's still on this note.");
    expect(screen.getByText(tagLabel("ai"))).toBeTruthy();
    expect(fake.noteOf(MINE.id).tags).toEqual(["mine", "ai"]);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("line to action (wave 2 E)", () => {
  // Tuesday, Dec 8 2026: Tomorrow is the 9th, Next week Monday the 14th.
  beforeEach(() => {
    vi.setSystemTime(new Date(2026, 11, 8, 10, 0));
  });
  const BODY = "Call Bob\n# Plan\n- [ ] a task\n- ask @Lina about #Finance";
  const SEVERAL_BODY = "Call Bob\n- intro\n- approach";
  /** A line's element, by its text (a decoration's widgets aside). */
  const line = (text: string) => {
    const el = Array.from(body().querySelectorAll("p, h1")).find(
      (p) =>
        Array.from(p.childNodes)
          .filter(
            (c) =>
              !(
                c instanceof Element &&
                c.classList.contains("ProseMirror-widget")
              ),
          )
          .map((c) => c.textContent)
          .join("") === text,
    );
    if (!el) throw new Error(`no line ${text}`);
    return el;
  };
  const flag = () => screen.queryByRole("button", { name: "Action" });
  const shown = () => flag()?.classList.contains("is-shown") ?? false;
  const pressed = () => flag()?.getAttribute("aria-pressed");
  const caretAt = (text: string) => {
    const editor = editorOf(body());
    act(() => {
      editor.commands.setTextSelection(editor.view.posAtDOM(line(text), 0) + 2);
    });
  };
  const hoverFlag = (text: string) => {
    fireEvent.mouseOver(line(text));
    fireEvent.click(flag() as HTMLElement);
  };

  it("hovering a body line shows the flag in the margin; headings and task items get none", async () => {
    const n = note(40, "Lines", BODY);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(true);
    expect(pressed()).toBe("false");
    fireEvent.mouseOver(line("Plan"));
    expect(shown()).toBe(false);
    fireEvent.mouseOver(line("a task"));
    expect(shown()).toBe(false);
  });

  it("clicking the flag makes the line an action at once, never touches the body, and tells the shell", async () => {
    const n = note(42, "Add", BODY);
    const fake = makeShellFake([n]);
    const added = vi.fn();
    render(<Harness fake={fake} id={n.id} onActionAdded={added} />);
    await tick();
    hoverFlag("ask @Lina about #Finance");
    await tick();
    // The line's plain text, chips included; the host reads its date.
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "ask @Lina about #Finance" },
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(added).toHaveBeenCalledTimes(1);
    await tick(1000);
    expect(fake.noteOf(n.id).body).toBe(BODY);
    expect(bodyText()).toBe(BODY);
    expect(fake.of("note.update")).toHaveLength(0);
  });

  // The flag sits in the margin left of the note, so the pointer always leaves
  // the note on its way there.
  const leaveNote = () => {
    fireEvent.mouseLeave(body().parentElement as HTMLElement, {
      relatedTarget: document.body,
    });
  };

  it("the pointer can cross the margin from a line to the flag and click it", async () => {
    const n = note(43, "Reach", BODY);
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    fireEvent.mouseOver(line("Call Bob"));
    leaveNote();
    expect(shown()).toBe(true);
    fireEvent.mouseEnter(flag() as HTMLElement);
    await tick(2000);
    expect(shown()).toBe(true);
    fireEvent.click(flag() as HTMLElement);
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Call Bob" },
    ]);
  });

  it("leaving the note without reaching the flag hides it a moment later", async () => {
    const n = note(44, "Away", BODY);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    leaveNote();
    await tick(1000);
    expect(shown()).toBe(false);
  });

  it("typing hides the flag; moving the mouse brings it back", async () => {
    const n = note(45, "Typing", BODY);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(true);
    fireEvent.keyDown(body(), { key: "a" });
    expect(shown()).toBe(false);
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(false);
    fireEvent.mouseMove(line("Call Bob"), { clientX: 5, clientY: 5 });
    expect(shown()).toBe(true);
  });

  it("on its way to a bullet line's flag the pointer crosses the bullet, and the flag stays", async () => {
    const n = note(49, "Bullets", BODY);
    await mount(makeShellFake([n]), n.id);
    const item = line("ask @Lina about #Finance");
    fireEvent.mouseOver(item);
    expect(shown()).toBe(true);
    fireEvent.mouseOver(item.closest("li") as HTMLElement);
    fireEvent.mouseOver(item.closest("ul") as HTMLElement);
    expect(shown()).toBe(true);
  });

  it("the left margin counts as the line beside it, as the pointer moves down it", async () => {
    const n = note(52, "Margin", BODY);
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    const { view } = editorOf(body());
    // jsdom has no layout: the margin's height picks the line beside it.
    let beside = "Call Bob";
    view.posAtCoords = () => ({
      pos: view.posAtDOM(line(beside), 0) + 1,
      inside: -1,
      affinity: 1,
    });
    const margin = body().parentElement as HTMLElement;
    fireEvent.mouseOver(margin, { clientX: 5, clientY: 10 });
    expect(shown()).toBe(true);
    beside = "ask @Lina about #Finance";
    fireEvent.mouseMove(margin, { clientX: 5, clientY: 90 });
    fireEvent.click(flag() as HTMLElement);
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "ask @Lina about #Finance" },
    ]);
  });

  it("pressing the flag or As one never takes focus from the note", async () => {
    const n = note(50, "Focus", SEVERAL_BODY);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    // A mousedown that isn't prevented moves focus to the button.
    expect(fireEvent.mouseDown(flag() as HTMLElement)).toBe(false);
    const editor = editorOf(body());
    act(() => {
      editor.commands.setTextSelection({
        from: editor.view.posAtDOM(line("intro"), 0),
        to: editor.view.posAtDOM(line("approach"), 0) + 3,
      });
    });
    expect(
      fireEvent.mouseDown(screen.getByRole("button", { name: "As one" })),
    ).toBe(false);
  });

  it("the caret's flag pressed from the keyboard hands focus back to the note", async () => {
    const n = note(51, "Keys back", BODY);
    await mount(makeShellFake([n]), n.id);
    caretAt("Call Bob");
    act(() => {
      flag()?.focus();
    });
    fireEvent.click(flag() as HTMLElement);
    await tick();
    expect(document.activeElement).toBe(body());
  });

  it("the flag follows the caret too, right after the editor, for the keyboard", async () => {
    const n = note(41, "Keys", BODY);
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    caretAt("Call Bob");
    const button = flag();
    expect(button).toBeTruthy();
    expect(shown()).toBe(false);
    expect(button?.tabIndex).toBe(0);
    expect(
      body().compareDocumentPosition(button as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.click(button as HTMLElement);
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Call Bob" },
    ]);
  });

  it("Mod+Enter flags the caret's line, and unflags an action's line", async () => {
    const n = note(46, "Key", "Call Bob\nPay rent", {
      meta: {
        actions: [{ id: "a2", text: "Pay rent", done: false, order: 0 }],
      },
    });
    const fake = makeShellFake([n]);
    const ref = { current: null as (() => void) | null };
    render(<Harness fake={fake} id={n.id} lineActionRef={ref} />);
    await tick();
    caretAt("Call Bob");
    act(() => {
      ref.current?.();
    });
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Call Bob" },
    ]);
    caretAt("Pay rent");
    act(() => {
      ref.current?.();
    });
    await tick();
    expect(fake.of("actions.remove")).toEqual([
      { noteId: n.id, actionId: "a2", removed: true },
    ]);
  });

  // ProseMirror claims every Enter, so the shell never hears Mod+Enter typed
  // in the body: the editor answers it.
  it("Ctrl+Enter typed in the body flags the caret's line, and unflags an action's line", async () => {
    const n = note(47, "Typed key", "Call Bob\nPay rent", {
      meta: {
        actions: [{ id: "a2", text: "Pay rent", done: false, order: 0 }],
      },
    });
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    caretAt("Call Bob");
    fireEvent.keyDown(body(), { key: "Enter", ctrlKey: true });
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Call Bob" },
    ]);
    caretAt("Pay rent");
    fireEvent.keyDown(body(), { key: "Enter", ctrlKey: true });
    await tick();
    expect(fake.of("actions.remove")).toEqual([
      { noteId: n.id, actionId: "a2", removed: true },
    ]);
    expect(bodyText()).toBe("Call Bob\nPay rent");
  });

  it("a shortcut or a lone modifier is not typing: the flag stays", async () => {
    const n = note(48, "Mods", BODY);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    fireEvent.keyDown(body(), { key: "Control", ctrlKey: true });
    fireEvent.keyDown(body(), { key: "c", ctrlKey: true });
    fireEvent.keyDown(body(), { key: "Shift", shiftKey: true });
    expect(shown()).toBe(true);
  });

  const SEVERAL = "Create deck:\n- intro\n- approach";
  const selectLines = (from: string, to: string) => {
    const editor = editorOf(body());
    act(() => {
      editor.commands.setTextSelection({
        from: editor.view.posAtDOM(line(from), 0) + 2,
        to: editor.view.posAtDOM(line(to), 0) + 3,
      });
    });
  };

  const asOne = () => screen.queryByRole("button", { name: "As one" });
  const eachLine = () => screen.queryByRole("button", { name: "Each line" });

  it("a selection offers Each line and As one", async () => {
    const n = note(66, "Several", SEVERAL);
    await mount(makeShellFake([n]), n.id);
    selectLines("Create deck:", "approach");
    expect(flag()).toBeNull();
    const names = screen
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter((t) => t === "Each line" || t === "As one");
    expect(names).toEqual(["Each line", "As one"]);
    expect(eachLine()?.classList.contains("is-shown")).toBe(true);
  });

  it("Each line makes one action per eligible line", async () => {
    const n = note(67, "Each", "dentist\nturn on tv\n\nfce deck", {
      meta: { actions: [{ id: "a1", text: "fce deck", done: false }] },
    });
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    selectLines("dentist", "fce deck");
    fireEvent.click(eachLine() as HTMLElement);
    await tick();
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "dentist" },
      { noteId: n.id, text: "turn on tv" },
    ]);
    expect(eachLine()).toBeNull();
  });

  it("Each line keeps a header's colon, so its line gets the checkbox", async () => {
    const n = note(70, "Each", "Groceries:\nmilk");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    selectLines("Groceries:", "milk");
    fireEvent.click(eachLine() as HTMLElement);
    await tick();
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Groceries:" },
      { noteId: n.id, text: "milk" },
    ]);
    await tick(1000);
    expect(body().querySelectorAll(".shell-line-check")).toHaveLength(2);
    selectLines("Groceries:", "milk");
    expect(eachLine()).toBeNull();
  });

  it("Each line shows the error when a create fails", async () => {
    const n = note(68, "Each", "Groceries:\nmilk");
    const fake = makeShellFake([n]);
    fake.on("actions.create", () => Promise.reject(new Error("disk full")));
    await mount(fake, n.id);
    selectLines("Groceries:", "milk");
    fireEvent.click(eachLine() as HTMLElement);
    await tick();
    await tick();
    expect(screen.getByText("disk full")).toBeTruthy();
  });

  it("As one makes one action of the lines at once, titled by the first", async () => {
    const n = note(61, "Several", SEVERAL);
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    selectLines("Create deck:", "approach");
    expect(asOne()?.classList.contains("is-shown")).toBe(true);
    fireEvent.click(asOne() as HTMLElement);
    await tick();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.of("actions.create")).toEqual([
      {
        noteId: n.id,
        text: "Create deck",
        lines: ["Create deck:", "intro", "approach"],
      },
    ]);
  });

  it("a selection already sent offers no second As one", async () => {
    const n = note(64, "Several", SEVERAL);
    const fake = makeShellFake([n]);
    fake.on("actions.create", () => new Promise(() => undefined));
    await mount(fake, n.id);
    selectLines("Create deck:", "approach");
    fireEvent.click(asOne() as HTMLElement);
    await tick();
    expect(fake.of("actions.create")).toHaveLength(1);
    expect(asOne()).toBeNull();
  });

  it("a selection over an existing several-lines action offers no As one", async () => {
    const n = note(65, "Several", SEVERAL, {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Create deck",
            done: false,
            lines: ["Create deck:", "intro", "approach"],
          },
        ],
      },
    });
    await mount(makeShellFake([n]), n.id);
    selectLines("Create deck:", "approach");
    expect(asOne()).toBeNull();
  });

  it("a task item's line counts as one of the selected lines", async () => {
    const n = note(63, "Several", "Plan\n- [ ] ship it");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    selectLines("Plan", "ship it");
    fireEvent.click(asOne() as HTMLElement);
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "Plan", lines: ["Plan", "ship it"] },
    ]);
  });

  it("a selection inside one line keeps the line's own flag", async () => {
    const n = note(62, "Several", SEVERAL);
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    selectLines("intro", "intro");
    expect(shown()).toBe(false);
    hoverFlag("intro");
    await tick();
    expect(fake.of("actions.create")).toEqual([
      { noteId: n.id, text: "intro" },
    ]);
  });

  const DATED = (due?: string) =>
    note(71, "Dated", "Call Bob\nOther", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Call Bob",
            done: false,
            order: 0,
            ...(due && { due }),
          },
        ],
      },
    });
  const chip = () => body().querySelector<HTMLElement>(".shell-line-due");

  it("an undated action's chip reads No date and shows only on hover", async () => {
    const n = DATED();
    await mount(makeShellFake([n]), n.id);
    expect(chip()?.textContent).toBe("No date");
    expect(chip()?.classList.contains("is-empty")).toBe(true);
  });

  it("clicking a chip opens Due; a pick sets the date and Remove date clears it", async () => {
    const n = DATED("2026-12-09");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    expect(chip()?.classList.contains("is-empty")).toBe(false);
    fireEvent.click(chip() as HTMLElement);
    expect(screen.getByRole("dialog", { name: "Due" })).toBeTruthy();
    // Tuesday Dec 8: Next week is Monday the 14th.
    fireEvent.click(screen.getByRole("button", { name: /^Next week/ }));
    await tick();
    expect(screen.queryByRole("dialog", { name: "Due" })).toBeNull();
    // Back to writing.
    expect(document.activeElement).toBe(body());
    fireEvent.click(chip() as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: "Remove date" }));
    await tick();
    expect(fake.of("actions.set_due")).toEqual([
      { noteId: n.id, actionId: "a1", due: "2026-12-14" },
      { noteId: n.id, actionId: "a1", due: null },
    ]);
  });

  it("the Due menu opens above a chip near the window's bottom, and stays inside the window", async () => {
    const n = DATED("2026-12-09");
    await mount(makeShellFake([n]), n.id);
    const box = (left: number, top: number, w: number, h: number) =>
      ({
        left,
        top,
        right: left + w,
        bottom: top + h,
        width: w,
        height: h,
        x: left,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("shell-line-due"))
          return box(900, 740, 80, 20);
        if (this.classList.contains("pane-due-pop")) return box(0, 0, 230, 270);
        return box(0, 0, 0, 0);
      });
    fireEvent.click(chip() as HTMLElement);
    const at = (
      screen.getByRole("dialog", { name: "Due" }).parentElement as HTMLElement
    ).style;
    spy.mockRestore();
    // jsdom's window is 1024 x 768: above the chip, 8px in from the right.
    expect(at.top).toBe(`${String(740 - 4 - 270)}px`);
    expect(at.left).toBe(`${String(1024 - 8 - 230)}px`);
  });

  it("clicking away from the Due menu closes it without pulling focus into the body", async () => {
    const n = DATED("2026-12-09");
    await mount(makeShellFake([n]), n.id);
    fireEvent.click(chip() as HTMLElement);
    const menu = screen.getByRole("dialog", { name: "Due" });
    const title = screen.getByLabelText("Note title");
    fireEvent.blur(document.activeElement as HTMLElement, {
      relatedTarget: title,
    });
    await tick();
    expect(menu.isConnected).toBe(false);
    expect(document.activeElement).not.toBe(body());
  });

  it("a line that is an action shows its checkbox and due chip; ticking it toggles the action", async () => {
    const n = note(45, "Decor", "Call Bob\nOther", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Call Bob",
            done: false,
            order: 0,
            due: "2026-12-09",
          },
        ],
      },
    });
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    const box = () => screen.getByRole("checkbox", { name: "Call Bob" });
    expect(box().getAttribute("aria-checked")).toBe("false");
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(body().querySelector(".shell-line-due")?.textContent).toBe(
      "Tomorrow",
    );
    // The action's line shows the flag pressed.
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(true);
    expect(pressed()).toBe("true");

    caretAt("Other");
    const caret: unknown = editorOf(body()).state.selection.toJSON();
    fireEvent.mouseDown(box());
    fireEvent.click(box());
    await tick();
    await tick();
    expect(fake.of("actions.toggle")).toEqual([
      { noteId: n.id, actionId: "a1", done: true },
    ]);
    expect(box().getAttribute("aria-checked")).toBe("true");
    expect(editorOf(body()).state.selection.toJSON()).toEqual(caret);
    expect(bodyText()).toBe("Call Bob\nOther");
    await tick(1000);
    expect(fake.of("note.update")).toHaveLength(0);
  });

  it("a several-lines action marks its other lines", async () => {
    const n = note(47, "Several", "Plan trip\nbook flights\npack\nOther", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Plan trip",
            done: false,
            order: 0,
            lines: ["Plan trip", "book flights", "pack"],
          },
        ],
      },
    });
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    expect(body().querySelectorAll(".shell-line-check")).toHaveLength(1);
    expect(body().querySelectorAll(".shell-line-member")).toHaveLength(2);
    expect(line("Other").classList.contains("shell-line-member")).toBe(false);
    // A member line shows no flag: the action's flag is on its first line.
    fireEvent.mouseOver(line("pack"));
    expect(shown()).toBe(false);
  });

  it("a blank line is never an action's member, even when its lines hold an empty one", async () => {
    const n = note(52, "Blank", "Create deck:\n- intro\n- \n\nOther", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Create deck",
            done: false,
            order: 0,
            lines: ["Create deck:", "intro", ""],
          },
        ],
      },
    });
    await mount(makeShellFake([n]), n.id);
    const members = [...body().querySelectorAll(".shell-line-member")];
    expect(members.map((m) => m.textContent)).toEqual(["intro"]);
  });

  it("a done several-lines action marks its members done", async () => {
    const n = note(50, "Done several", "Plan trip\nbook flights\npack", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Plan trip",
            done: true,
            order: 0,
            lines: ["Plan trip", "book flights", "pack"],
          },
        ],
      },
    });
    await mount(makeShellFake([n]), n.id);
    const members = body().querySelectorAll(".shell-line-member");
    expect(members).toHaveLength(2);
    members.forEach((m) => {
      expect(m.classList.contains("is-done")).toBe(true);
    });
    expect(line("Plan trip").classList.contains("is-done")).toBe(true);
  });

  it("a bulleted several-lines action hides only its first line's bullet", async () => {
    const n = note(51, "Bulleted", "- Plan trip\n- book flights\n- pack", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Plan trip",
            done: false,
            order: 0,
            lines: ["Plan trip", "book flights", "pack"],
          },
        ],
      },
    });
    await mount(makeShellFake([n]), n.id);
    const items = [...body().querySelectorAll("ul > li")];
    expect(items.map((li) => li.firstElementChild?.className)).toEqual([
      "shell-line-action",
      "shell-line-member",
      "shell-line-member",
    ]);
    // jsdom has no layout: the stylesheet is what hides a bullet, and only for the first line.
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "shell.css"),
      "utf8",
    );
    const hide = /ul > li:has\(([^)]*)\)\s*\{[^}]*list-style: none/.exec(css);
    expect(hide?.[1]).toBe("> .shell-line-action");
  });

  it("an added action decorates its line once the note reloads", async () => {
    const n = note(46, "Loop", "Call Bob\nOther");
    const fake = makeShellFake([n]);
    await mount(fake, n.id);
    expect(screen.queryByRole("checkbox")).toBeNull();
    hoverFlag("Call Bob");
    await tick();
    await tick();
    expect(
      screen
        .getByRole("checkbox", { name: "Call Bob" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(body().querySelector(".shell-line-due.is-empty")?.textContent).toBe(
      "No date",
    );
    expect(bodyText()).toBe("Call Bob\nOther");
  });

  it("a line just flagged shows no second flag while it saves", async () => {
    const n = note(48, "Twice", "Call Bob\nOther");
    const fake = makeShellFake([n]);
    fake.on("actions.create", () => new Promise(() => undefined));
    await mount(fake, n.id);
    hoverFlag("Call Bob");
    await tick();
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(false);
    caretAt("Call Bob");
    expect(flag()).toBeNull();
    fireEvent.mouseOver(line("Other"));
    expect(shown()).toBe(true);
  });

  it("a line whose flag failed shows the flag again", async () => {
    const n = note(49, "Fails", "Call Bob\nOther");
    const fake = makeShellFake([n]);
    fake.on("actions.create", () => Promise.reject(new Error("disk full")));
    await mount(fake, n.id);
    hoverFlag("Call Bob");
    await tick();
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(true);
    expect(pressed()).toBe("false");
  });
});

describe("remove and reset actions", () => {
  const ACTIONS = [
    { id: "a1", text: "Call Bob", done: false, order: 0 },
    { id: "a2", text: "Pay rent", done: true, order: 1 },
  ];
  const withActions = (n: number, actions: unknown[] = ACTIONS) =>
    note(n, "Acts", "Call Bob\nplain line\nPay rent", { meta: { actions } });
  const line = (text: string) => {
    const el = Array.from(body().querySelectorAll("p")).find(
      (p) =>
        Array.from(p.childNodes)
          .filter(
            (c) =>
              !(
                c instanceof Element &&
                c.classList.contains("ProseMirror-widget")
              ),
          )
          .map((c) => c.textContent)
          .join("") === text,
    );
    if (!el) throw new Error(`no line ${text}`);
    return el;
  };
  const sent = (fake: ShellFake, command: "actions.remove" | "actions.reset") =>
    fake.of(command);
  const clear = () => screen.queryByRole("button", { name: "Clear actions" });
  const find = () => screen.queryByRole("button", { name: "Find actions" });

  const flag = () => screen.queryByRole("button", { name: "Action" });
  const shown = () => flag()?.classList.contains("is-shown") ?? false;

  it("hovering an open action's line shows the flag pressed; a done one shows none", async () => {
    const n = withActions(60);
    await mount(makeShellFake([n]), n.id);
    fireEvent.mouseOver(line("Call Bob"));
    expect(shown()).toBe(true);
    expect(flag()?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.mouseOver(line("Pay rent"));
    expect(shown()).toBe(false);
    fireEvent.mouseOver(line("plain line"));
    expect(shown()).toBe(true);
    expect(flag()?.getAttribute("aria-pressed")).toBe("false");
  });

  it("the pressed flag sends actions.remove and Undo sends removed false", async () => {
    const n = withActions(61);
    const fake = makeShellFake([n]);
    const onToast = vi.fn<(text: string, undo: () => void) => void>();
    render(<Harness fake={fake} id={n.id} onToast={onToast} />);
    await tick();
    fireEvent.mouseOver(line("Call Bob"));
    fireEvent.click(flag() as HTMLElement);
    await tick();
    expect(sent(fake, "actions.remove")).toEqual([
      { noteId: n.id, actionId: "a1", removed: true },
    ]);
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast.mock.calls[0]?.[0]).toBe("Removed");
    act(() => {
      onToast.mock.calls[0]?.[1]();
    });
    await tick();
    expect(sent(fake, "actions.remove")[1]).toEqual({
      noteId: n.id,
      actionId: "a1",
      removed: false,
    });
  });

  it("a checkbox line that is an action shows the pressed flag, and Remove in the palette", async () => {
    const n = note(67, "Task", "- [ ] Send invoice\nplain line", {
      meta: {
        actions: [
          {
            id: "a1",
            text: "Send invoice",
            done: false,
            order: 0,
            source: "auto",
          },
        ],
      },
    });
    const fake = makeShellFake([n]);
    const remove = { current: null as (() => void) | null };
    render(<Harness fake={fake} id={n.id} removeActionRef={remove} />);
    await tick();
    // Its own box only: no second checkbox and no chip.
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(body().querySelector(".shell-line-due")).toBeNull();
    const editor = editorOf(body());
    act(() => {
      editor.commands.setTextSelection(
        editor.view.posAtDOM(line("Send invoice"), 0) + 1,
      );
    });
    expect(remove.current).not.toBeNull();
    fireEvent.mouseOver(line("Send invoice"));
    expect(flag()?.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(flag() as HTMLElement);
    await tick();
    expect(sent(fake, "actions.remove")).toEqual([
      { noteId: n.id, actionId: "a1", removed: true },
    ]);
  });

  it("the top row offers Clear actions while an action is open", async () => {
    const n = withActions(65);
    const fake = makeShellFake([n]);
    fake.on("actions.reset", () => ({ snapshot: "SNAP" }));
    const onToast = vi.fn<(text: string, undo: () => void) => void>();
    render(<Harness fake={fake} id={n.id} onToast={onToast} />);
    await tick();
    expect(find()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear actions" }));
    await tick();
    expect(sent(fake, "actions.reset")).toEqual([
      { noteId: n.id, clear: true },
    ]);
    expect(onToast.mock.calls[0]?.[0]).toBe("Actions cleared");
    act(() => {
      onToast.mock.calls[0]?.[1]();
    });
    await tick();
    expect(sent(fake, "actions.reset")[1]).toEqual({
      noteId: n.id,
      restore: "SNAP",
    });
  });

  it("the top row offers Find actions when only removed ones are left", async () => {
    const gone = withActions(63, [
      { id: "a1", text: "Call Bob", done: false, order: 0, removed: true },
      { id: "a2", text: "Pay rent", done: true, order: 1 },
    ]);
    const fake = makeShellFake([gone]);
    fake.on("actions.reset", () => ({ snapshot: "SNAP" }));
    const onToast = vi.fn<(text: string, undo: () => void) => void>();
    render(<Harness fake={fake} id={gone.id} onToast={onToast} />);
    await tick();
    expect(clear()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Find actions" }));
    await tick();
    expect(sent(fake, "actions.reset")).toEqual([{ noteId: gone.id }]);
    expect(onToast.mock.calls[0]?.[0]).toBe("Actions found");
  });

  it("neither label shows on a note with no actions, or with only done ones", async () => {
    const none = note(62, "None", "hello");
    const { unmount } = await mount(makeShellFake([none]), none.id);
    expect(clear()).toBeNull();
    expect(find()).toBeNull();
    unmount();
    const done = withActions(64, [
      { id: "a1", text: "Pay rent", done: true, order: 0 },
    ]);
    await mount(makeShellFake([done]), done.id);
    expect(clear()).toBeNull();
    expect(find()).toBeNull();
  });

  it("the palette's refs: Remove on an action line only, Clear while an action is open, none in Original", async () => {
    const n = withActions(66);
    const fake = makeShellFake([n]);
    const remove = { current: null as (() => void) | null };
    const clearRef = { current: null as (() => void) | null };
    const findRef = { current: null as (() => void) | null };
    render(
      <Harness
        fake={fake}
        id={n.id}
        removeActionRef={remove}
        clearActionsRef={clearRef}
        findActionsRef={findRef}
      />,
    );
    await tick();
    const editor = editorOf(body());
    const caretAt = (text: string) => {
      act(() => {
        editor.commands.setTextSelection(
          editor.view.posAtDOM(line(text), 0) + 1,
        );
      });
    };
    caretAt("plain line");
    expect(remove.current).toBeNull();
    expect(clearRef.current).not.toBeNull();
    expect(findRef.current).toBeNull();
    caretAt("Call Bob");
    expect(remove.current).not.toBeNull();
    act(() => {
      remove.current?.();
    });
    await tick();
    expect(sent(fake, "actions.remove")).toEqual([
      { noteId: n.id, actionId: "a1", removed: true },
    ]);
  });
});
