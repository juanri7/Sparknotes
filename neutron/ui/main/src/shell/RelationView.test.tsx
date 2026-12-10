// @vitest-environment jsdom
/**
 * The Project / Entity view (Wave 4A): bullets first, then notes; Enter
 * opens the note at the bullet's line, Esc goes back, and the keys it
 * handles never reach the shell.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import type { RelationTarget } from "../editor/mentions.js";
import { RelationView } from "./RelationView.js";
import { makeShellFake, note } from "./testHost.js";

afterEach(() => {
  cleanup();
});

const A = note(1, "Q3 plan", "- ask @lina #finance");
const B = note(2, "", "#finance");

function mount(
  target: RelationTarget = {
    kind: "project",
    key: "finance",
    label: "#finance",
  },
) {
  const fake = makeShellFake([A, B]);
  fake.on("relations.query", () => ({
    notes: [
      { noteId: A.id, noteTitle: A.title, updatedAt: A.updatedAt },
      { noteId: B.id, noteTitle: "", updatedAt: B.updatedAt },
    ],
    blocks: [
      {
        noteId: A.id,
        noteTitle: A.title,
        blockIndex: 0,
        blockSnippet: "ask @lina #finance",
      },
    ],
  }));
  const onOpen = vi.fn();
  const onClose = vi.fn();
  const listRef = createRef<HTMLDivElement>();
  render(
    <RelationView
      host={fake.host}
      target={target}
      onOpen={onOpen}
      onClose={onClose}
      listRef={listRef}
    />,
  );
  return { fake, onOpen, onClose, listRef };
}

describe("RelationView", () => {
  it("asks the host for the target and lists bullets, then notes", async () => {
    const { fake, listRef } = mount();
    expect(await screen.findByText("ask @lina #finance")).toBeTruthy();
    expect(fake.of("relations.query")).toEqual([
      { targetKind: "project", targetKey: "finance" },
    ]);
    expect(screen.getByRole("heading", { name: "#finance" })).toBeTruthy();
    expect(screen.getByText("2 NOTES · 1 BULLET")).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(
      options.map((o) => o.querySelector(".shell-row-title")?.textContent),
    ).toEqual(["ask @lina #finance", "Q3 plan", "Untitled"]);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(listRef.current);
  });

  it("Enter opens the bullet's note at its line; a note row opens at the top", async () => {
    const { onOpen } = mount();
    await screen.findByText("ask @lina #finance");
    const list = screen.getByRole("listbox");
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    list.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenLastCalledWith(A.id, 0);
    fireEvent.keyDown(list, { key: "ArrowDown" });
    fireEvent.keyDown(list, { key: "Enter" });
    expect(onOpen).toHaveBeenLastCalledWith(A.id, null);
    fireEvent.keyDown(list, { key: "End" });
    fireEvent.click(screen.getByText("Untitled"));
    expect(onOpen).toHaveBeenLastCalledWith(B.id, null);
  });

  it("a visible Inbox button goes back, no keyboard needed", async () => {
    const { onClose } = mount();
    await screen.findByText("ask @lina #finance");
    fireEvent.click(screen.getByRole("button", { name: "Back to Inbox" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Esc goes back; other keys are left to the shell", async () => {
    const { onClose } = mount();
    await screen.findByText("ask @lina #finance");
    const list = screen.getByRole("listbox");
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    list.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    const other = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    list.dispatchEvent(other);
    expect(other.defaultPrevented).toBe(false);
  });

  it("a note target offers the note itself above its backlinks", async () => {
    const { onOpen } = mount({ kind: "note", key: A.id, label: "Q3 plan" });
    expect(await screen.findByText("Open Q3 plan")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Enter" });
    expect(onOpen).toHaveBeenLastCalledWith(A.id, null);
  });

  it("says so when nothing carries the target", async () => {
    const fake = makeShellFake([]);
    fake.on("relations.query", () => ({ notes: [], blocks: [] }));
    render(
      <RelationView
        host={fake.host}
        target={{ kind: "person", key: "nobody", label: "@nobody" }}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        listRef={createRef()}
      />,
    );
    expect(await screen.findByText(/Nothing carries @nobody yet/)).toBeTruthy();
  });
});
