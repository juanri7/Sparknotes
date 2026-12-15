// @vitest-environment jsdom
/**
 * The Edition dialog: what the next Edition brings, Start, and a way out.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { CommandError } from "@neutron/contracts";
import { EditionDialog } from "./EditionDialog.js";

afterEach(() => {
  cleanup();
});

function mount(
  pts: number,
  prestige: number,
  onStart: () => Promise<void> = () => Promise.resolve(),
) {
  const onClose = vi.fn();
  const start = vi.fn(onStart);
  render(
    <EditionDialog
      prestige={prestige}
      pts={pts}
      look={{ head: "tomatoStem" }}
      onStart={start}
      onClose={onClose}
    />,
  );
  return { start, onClose };
}

const dialog = () => screen.getByRole("dialog");

describe("EditionDialog", () => {
  it("at I to II: no companion joins, and points past level 10 carry over", () => {
    mount(112, 0);
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(screen.getByRole("heading", { name: "Edition II" })).toBeTruthy();
    expect(dialog().textContent).toContain("Edition I · Fruit Stand complete");
    expect(dialog().textContent).toContain(
      "Your level starts over with a new collection, Focus Mode, and everything you've collected stays yours.",
    );
    expect(dialog().textContent).toContain(
      "A bronze medal stamped I, pinned to Mur",
    );
    expect(dialog().textContent).not.toMatch(/tally/i);
    expect(dialog().textContent).toContain(
      "12 points you earned past level 10 carry over",
    );
    expect(dialog().textContent).toContain(
      "One medal per Edition: bronze, then silver from IV, gold from VII, holo at X.",
    );
    // Ten medals, this one marked.
    expect(dialog().querySelectorAll(".cp-medals svg")).toHaveLength(10);
    expect(dialog().querySelectorAll(".cp-medals .now")).toHaveLength(1);
  });

  it("at II to III: 20 points a level", () => {
    mount(300, 1);
    expect(screen.getByRole("heading", { name: "Edition III" })).toBeTruthy();
    expect(dialog().textContent).toContain(
      "A bronze medal stamped II, pinned to Mur",
    );
    expect(dialog().textContent).not.toContain("Tally joins");
    expect(dialog().textContent).toContain("20 points a level from here");
  });

  it("focuses Start on open and Esc closes", () => {
    const { onClose } = mount(100, 0);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Start Edition II" }),
    );
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Not yet and a click on the scrim close", () => {
    const { onClose } = mount(100, 0);
    fireEvent.click(screen.getByRole("button", { name: "Not yet" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(document.querySelector(".cp-scrim") as Element);
    expect(onClose).toHaveBeenCalledTimes(2);
    // A click inside the dialog doesn't.
    fireEvent.mouseDown(dialog());
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("Tab stays inside the dialog", () => {
    mount(100, 0);
    const notYet = screen.getByRole("button", { name: "Not yet" });
    notYet.focus();
    fireEvent.keyDown(notYet, { key: "Tab" });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Start Edition II" }),
    );
    fireEvent.keyDown(document.activeElement as Element, {
      key: "Tab",
      shiftKey: true,
    });
    expect(document.activeElement).toBe(notYet);
  });

  it("Start runs once, even when clicked twice, and is disabled meanwhile", async () => {
    let done: () => void = () => {};
    const { start } = mount(
      100,
      0,
      () =>
        new Promise<void>((r) => {
          done = r;
        }),
    );
    const go = screen.getByRole("button", { name: "Start Edition II" });
    fireEvent.click(go);
    fireEvent.click(go);
    expect(start).toHaveBeenCalledTimes(1);
    expect(go.getAttribute("aria-disabled")).toBe("true");
    await act(() => {
      done();
      return Promise.resolve();
    });
  });

  it("while Start is writing, focus stays on it and Esc still closes", async () => {
    let done: () => void = () => {};
    const { onClose } = mount(
      100,
      0,
      () =>
        new Promise<void>((r) => {
          done = r;
        }),
    );
    const go = screen.getByRole("button", { name: "Start Edition II" });
    fireEvent.click(go);
    expect(document.activeElement).toBe(go);
    fireEvent.keyDown(go, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(() => {
      done();
      return Promise.resolve();
    });
  });

  it("closing returns focus to the opener, or to the fallback when the opener is gone", () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const back = document.createElement("button");
    document.body.append(back);
    const { unmount } = render(
      <EditionDialog
        prestige={0}
        pts={100}
        look={{}}
        onStart={() => Promise.resolve()}
        onClose={() => {}}
        fallbackFocus={() => back}
      />,
    );
    unmount();
    expect(document.activeElement).toBe(opener);
    // The card that opened it left in the same commit: focus was on <body>.
    (document.activeElement as HTMLElement).blur();
    const again = render(
      <EditionDialog
        prestige={0}
        pts={100}
        look={{}}
        onStart={() => Promise.resolve()}
        onClose={() => {}}
        fallbackFocus={() => back}
      />,
    );
    again.unmount();
    expect(document.activeElement).toBe(back);
    opener.remove();
    back.remove();
  });

  it("a refused Start says so in plain words, keeps the dialog, and can be tried again", async () => {
    let fail = true;
    const { start, onClose } = mount(100, 0, () =>
      fail
        ? Promise.reject(
            new CommandError({
              class: "io_failed",
              op: "settings.io",
              message: "prestige never goes down (2 saved, 1 asked)",
            }),
          )
        : Promise.resolve(),
    );
    const go = screen.getByRole("button", { name: "Start Edition II" });
    fireEvent.click(go);
    await act(() => Promise.resolve());
    const text = screen.getByRole("alert").textContent;
    expect(text).toContain("Couldn't start Edition II.");
    // Neither the error class nor the old word, even in the details.
    expect(text).not.toContain("[io_failed]");
    expect(text.toLowerCase()).not.toContain("prestige");
    expect(text).toContain("never goes down (2 saved, 1 asked)");
    expect(dialog()).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(go.getAttribute("aria-disabled")).toBe("false");
    fail = false;
    fireEvent.click(go);
    await act(() => Promise.resolve());
    expect(start).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
