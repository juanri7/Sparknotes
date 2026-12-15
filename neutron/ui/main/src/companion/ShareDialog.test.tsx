// @vitest-environment jsdom
/**
 * The Share preview: it makes the card (paint is injected, so jsdom needs no
 * canvas), shows it, remembers the GitHub box and copies exactly what it shows.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { CommandError } from "@neutron/contracts";
import {
  GITHUB_KEY,
  ShareDialog,
  cardCache,
  type Paint,
} from "./ShareDialog.js";
import type { ShareCard } from "./shareData.js";
import { makeShellFake } from "../shell/testHost.js";

const card: ShareCard = {
  look: {},
  prestige: 0,
  edition: 1,
  level: 9,
  points: 81,
  notes: 51,
  actions: 6,
  mood: "Idle",
  color: { name: "Purple", body: "#9333EA" },
};

beforeEach(() => {
  localStorage.clear();
});
const shown = (byte: string) => `data:image/gif;base64,${btoa(byte)}`;
afterEach(() => {
  cleanup();
});

const bytes = (github: boolean) => ({
  gif: Uint8Array.of(github ? 1 : 2),
  png: Uint8Array.of(9),
});

function setup(
  paint: Paint = vi.fn<Paint>((_c, github) => Promise.resolve(bytes(github))),
) {
  const fake = makeShellFake([]);
  const calls: unknown[] = [];
  let refuse = false;
  fake.on("companion.copy_gif", (req: unknown) => {
    calls.push(req);
    if (refuse) throw new CommandError({ class: "io_failed", op: "clipboard" });
    return {};
  });
  const onCopied = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <ShareDialog
      host={fake.host}
      card={card}
      onCopied={onCopied}
      onClose={onClose}
      paint={paint}
    />,
  );
  return {
    ...view,
    calls,
    paint,
    onCopied,
    onClose,
    refuse: (on: boolean) => {
      refuse = on;
    },
  };
}

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
const copyButton = () =>
  screen.getByRole("button", { name: /Copy GIF|Copying/ });
const box = () =>
  screen.getByRole<HTMLInputElement>("checkbox", {
    name: "Include GitHub link",
  });

/** The image sources the app's CSP allows (tauri.conf.json, img-src). */
function imgSources(): string[] {
  const conf = JSON.parse(
    readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "../../../../host/tauri/src-tauri/tauri.conf.json",
      ),
      "utf8",
    ),
  ) as { app: { security: { csp: string } } };
  const rule = conf.app.security.csp
    .split(";")
    .map((r) => r.trim().split(/\s+/))
    .find(([name]) => name === "img-src");
  return rule?.slice(1) ?? [];
}

describe("ShareDialog", () => {
  it("shows the card through a source the app's CSP lets images load from", async () => {
    setup();
    await settle();
    const src = screen
      .getByRole("img", { name: "Your share card" })
      .getAttribute("src");
    // The dev server has no CSP; the app does, and a blocked src is a broken image.
    expect(imgSources()).toContain(new URL(src ?? "").protocol);
  });

  it("shows the card with the GitHub box ticked the first time", async () => {
    const { paint } = setup();
    await settle();
    expect(screen.getByRole("img", { name: "Your share card" })).toHaveProperty(
      "src",
      shown("\x01"),
    );
    expect(box().checked).toBe(true);
    expect(paint).toHaveBeenCalledWith(card, true);
  });

  it("remembers an unticked box", async () => {
    const first = setup();
    await settle();
    fireEvent.click(box());
    await settle();
    expect(localStorage.getItem(GITHUB_KEY)).toBe("0");
    first.unmount();
    const again = setup();
    await settle();
    expect(box().checked).toBe(false);
    expect(vi.mocked(again.paint).mock.calls.at(-1)?.[1]).toBe(false);
  });

  it("ends on the card that matches the box when toggled mid-paint", async () => {
    const pending: ((v: { gif: Uint8Array; png: Uint8Array }) => void)[] = [];
    const paint = vi.fn<Paint>(
      () =>
        new Promise((done) => {
          pending.push(done);
        }),
    );
    const { calls } = setup(paint);
    fireEvent.click(box());
    await settle();
    expect(pending).toHaveLength(2);
    await act(async () => {
      pending[1]?.(bytes(false));
      await Promise.resolve();
      pending[0]?.(bytes(true));
      await Promise.resolve();
    });
    await settle();
    const img = screen.getByRole("img", { name: "Your share card" });
    expect(img).toHaveProperty("src", shown("\x02"));
    fireEvent.click(copyButton());
    await settle();
    expect(calls).toEqual([
      { gifBase64: btoa("\x02"), pngBase64: btoa("\x09") },
    ]);
  });

  it("copies nothing before the card is ready", async () => {
    const { calls } = setup(vi.fn(() => new Promise<never>(() => {})));
    await settle();
    fireEvent.click(copyButton());
    await settle();
    expect(calls).toEqual([]);
  });

  it("copies once however fast you press, then calls onCopied", async () => {
    const { calls, onCopied } = setup();
    await settle();
    fireEvent.click(copyButton());
    fireEvent.click(copyButton());
    await settle();
    expect(calls).toEqual([
      { gifBase64: btoa("\x01"), pngBase64: btoa("\x09") },
    ]);
    expect(onCopied).toHaveBeenCalledTimes(1);
  });

  it("says so inside the dialog when the copy is refused, and Try again copies", async () => {
    const { calls, onCopied, onClose, refuse } = setup();
    await settle();
    refuse(true);
    fireEvent.click(copyButton());
    await settle();
    // The toast would sit under the dialog's veil, so the dialog says it.
    expect(screen.getByRole("alert").textContent).toContain(
      "Couldn't copy the GIF.",
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(onCopied).not.toHaveBeenCalled();
    refuse(false);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(calls).toHaveLength(2);
    expect(onCopied).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("starts on Copy GIF and closes on Esc and ✕", async () => {
    const { onClose } = setup();
    await settle();
    expect(document.activeElement).toBe(copyButton());
    fireEvent.keyDown(screen.getByRole("dialog", { name: "Share Mur" }), {
      key: "Escape",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("keeps the keys after a click on the card: the dialog itself takes focus", async () => {
    const { onClose } = setup();
    await settle();
    // A browser moves focus to the nearest focusable ancestor of a click; if
    // that were the page, Esc would stop closing and 1/2 would switch tabs.
    const dialog = screen.getByRole("dialog", { name: "Share Mur" });
    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("cardCache", () => {
  const other: ShareCard = { ...card, notes: 52 };

  it("makes each card once, however often it's asked for", async () => {
    const make = vi.fn<Paint>((_c, github) => Promise.resolve(bytes(github)));
    const paint = cardCache(make);
    const first = paint(card, true);
    expect(paint({ ...card }, true)).toBe(first);
    await first;
    expect(paint(card, true)).toBe(first);
    expect(make).toHaveBeenCalledTimes(1);
    void paint(card, false);
    void paint(other, true);
    expect(make).toHaveBeenCalledTimes(3);
  });

  it("tries a failed card again", async () => {
    const make = vi
      .fn<Paint>()
      .mockRejectedValueOnce(new Error("no canvas"))
      .mockResolvedValue(bytes(true));
    const paint = cardCache(make);
    await expect(paint(card, true)).rejects.toThrow("no canvas");
    await expect(paint(card, true)).resolves.toEqual(bytes(true));
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest two cards only", () => {
    const make = vi.fn<Paint>((_c, github) => Promise.resolve(bytes(github)));
    const paint = cardCache(make);
    void paint(card, true);
    void paint(card, false);
    void paint(other, true);
    void paint(card, true);
    expect(make).toHaveBeenCalledTimes(4);
  });
});
