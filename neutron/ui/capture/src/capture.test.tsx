// @vitest-environment jsdom
/**
 * Capture view behavior, driven through a fake host (the view is
 * platform-free). Fake timers: the save moment is 1220 ms (760 reduced),
 * and the tests assert its exact beats.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type {
  CommandName,
  CommandRequest,
  CommandValue,
} from "@neutron/contracts";
import {
  CaptureRoot,
  MAX_IMAGES,
  MOMENT_BLINK_EXIT_MS,
  MOMENT_LAUNCH_DURATION_MS,
  MOMENT_LAUNCH_START_MS,
  serial,
  trayCornerForOs,
} from "./index.js";
import type { CaptureHost, CaptureSummonSource } from "./index.js";
import { COLORS } from "@neutron/ui-companion";
import { installKeyBuffer } from "./keystroke-buffer.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  document.documentElement.style.removeProperty("--accent");
  document.documentElement.style.removeProperty("--accent-ink");
  for (const name of ["theme", "textStep", "motion"]) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete document.documentElement.dataset[name];
  }
});

interface Call {
  command: string;
  request: unknown;
}

function makeHost(
  settings: Record<string, unknown> = {},
  options: {
    benchMark?: CaptureHost["benchMark"];
    os?: "macos" | "windows";
    omitOs?: boolean;
  } = {},
) {
  const calls: Call[] = [];
  const setSize = vi.fn<(width: number, height: number) => void>();
  let summoned:
    | ((source: CaptureSummonSource, seq: number | undefined) => void)
    | undefined;
  let settingsChanged: (() => void) | undefined;
  let seq = 0;
  let lifetime = 142;
  let saveImpl: (body: string) => Promise<unknown> = (body) =>
    Promise.resolve({
      note: { id: "01N8NVQRWG03W400K0YRW0PTWJ", rev: 1, body },
      captureNumber: ++lifetime,
    });
  const doc = {
    version: 1,
    rev: 1,
    hotkeys: [{ id: "quick", action: "capture.quick", keys: "F2" }],
    providers: [],
    ...settings,
  };
  const os = options.os ?? "windows";
  const modGlyphs =
    os === "macos"
      ? { mod: "⌘", alt: "⌥", shift: "⇧" }
      : { mod: "Ctrl", alt: "Alt", shift: "Shift" };

  const invoke: CaptureHost["invoke"] = async <K extends CommandName>(
    command: K,
    request: CommandRequest<K>,
  ): Promise<CommandValue<K>> => {
    calls.push({ command, request });
    const reply: Record<string, () => unknown> = {
      "capture.save": () => saveImpl((request as { body: string }).body),
      "capture.tuck": () => ({ tucked: true }),
      "tray.blink": () => ({ blinked: true }),
      "settings.get": () => doc,
      "app.platform": () =>
        options.omitOs ? { modGlyphs } : { os, modGlyphs },
    };
    const fn = reply[command];
    if (!fn) throw new Error(`unexpected command ${command}`);
    return (await fn()) as CommandValue<K>;
  };

  const host: CaptureHost = {
    invoke,
    onSummoned: (handler) => {
      summoned = handler;
      return () => {
        summoned = undefined;
      };
    },
    onSettingsChanged: (handler) => {
      settingsChanged = handler;
      return () => {
        settingsChanged = undefined;
      };
    },
    setSize,
    benchMark: "benchMark" in options ? options.benchMark : () => {},
  };
  return {
    host,
    calls,
    setSize,
    count: (command: string) => calls.filter((c) => c.command === command),
    summon: (source: CaptureSummonSource = "hotkey") => {
      act(() => {
        summoned?.(source, ++seq);
      });
    },
    changeSettings: (patch: Record<string, unknown>) => {
      Object.assign(doc, patch);
      act(() => {
        settingsChanged?.();
      });
    },
    setSave: (fn: (body: string) => Promise<unknown>) => {
      saveImpl = fn;
    },
  };
}

/** Let promises settle and advance the clock by `ms`. */
async function tick(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function field(): HTMLTextAreaElement {
  return screen.getByLabelText<HTMLTextAreaElement>("Capture note");
}

/** One input event per character, as the OS delivers typing. */
function type(chars: string): void {
  for (const ch of chars) {
    fireEvent.change(field(), { target: { value: field().value + ch } });
  }
}

function saveKey(): void {
  fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
}

const inMoment = (): boolean => screen.queryByText("Saved") !== null;

async function open(settings?: Record<string, unknown>) {
  const h = makeHost(settings);
  render(<CaptureRoot host={h.host} />);
  await tick();
  h.summon();
  return h;
}

/** Type, save, and land in the moment. */
async function saveIntoMoment(h: ReturnType<typeof makeHost>, text = "hello") {
  type(text);
  saveKey();
  await tick();
  expect(inMoment()).toBe(true);
  return h;
}

describe("capture view", () => {
  it("recovers five pre-paint keystrokes in order, zero loss", async () => {
    const { host } = makeHost();
    // The module-level listener (installed at import, before React)
    // buffers keys while no text field has focus.
    for (const ch of ["h", "e", "l", "l", "o"]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ch }));
    }
    render(<CaptureRoot host={host} />);
    await tick();
    expect(field().value).toBe("hello");
  });

  it("applies appearance to <html> and follows settings.changed", async () => {
    const h = await open({
      appearance: { theme: "dark", textStep: 5 },
      motion: "reduced",
    });
    const root = document.documentElement.dataset;
    expect([root["theme"], root["textStep"], root["motion"]]).toEqual([
      "dark",
      "xl",
      "reduced",
    ]);
    h.changeSettings({ appearance: { textStep: 1 }, motion: "system" });
    await tick();
    expect([root["theme"], root["textStep"], root["motion"]]).toEqual([
      "light",
      "xs",
      undefined,
    ]);
  });

  it("loses none of 5 keys typed during the save or 5 during the moment", async () => {
    const h = await open();
    let ack: (() => void) | undefined;
    h.setSave(
      (body) =>
        new Promise((resolve) => {
          ack = () => {
            resolve({ note: { body }, captureNumber: 7 });
          };
        }),
    );
    type("hello");
    saveKey();
    // Five keys right after Mod+Enter, before the durable ack.
    type("abcde");
    await act(async () => {
      ack?.();
      await Promise.resolve();
    });
    await tick();
    expect(h.count("capture.save")[0]?.request).toMatchObject({
      body: "hello",
    });
    expect(inMoment()).toBe(false); // typing skipped the moment
    expect(field().value).toBe("abcde");
    expect(screen.getByRole("status").textContent).toBe("Saved.");

    h.setSave((body) => Promise.resolve({ note: { body }, captureNumber: 8 }));
    saveKey();
    await tick();
    expect(inMoment()).toBe(true);
    // Five keys during the moment: the first ends it, all of them land.
    type("vwxyz");
    expect(inMoment()).toBe(false);
    expect(field().value).toBe("vwxyz");
    expect(h.count("capture.save")[1]?.request).toMatchObject({
      body: "abcde",
    });
  });

  it("a key during the moment seeds the next capture: no tuck, no blink", async () => {
    const h = await saveIntoMoment(await open());
    await tick(500);
    type("n");
    await tick(2000);
    expect(field().value).toBe("n");
    expect(inMoment()).toBe(false);
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(h.count("tray.blink")).toHaveLength(0);
  });

  it("plays the moment on its storyboard: blink as launch exits, tuck at the end", async () => {
    const h = await saveIntoMoment(await open());
    expect(screen.getByText(/N° 0143 · filed to Inbox/)).toBeTruthy();
    expect(h.count("capture.tuck")).toHaveLength(0); // focus held
    await tick(MOMENT_BLINK_EXIT_MS - 1);
    expect(h.count("tray.blink")).toHaveLength(0);
    await tick(1);
    expect(h.count("tray.blink")).toHaveLength(1);
    await tick(1220 - MOMENT_BLINK_EXIT_MS - 1);
    expect(h.count("capture.tuck")).toHaveLength(0);
    await tick(1);
    expect(h.count("capture.tuck")).toHaveLength(1);
    expect(h.count("tray.blink")).toHaveLength(1);
    expect(inMoment()).toBe(false);
    expect(field().value).toBe("");
  });

  it("reduced motion: 760 ms, blink at the fade-out (680)", async () => {
    const h = await saveIntoMoment(await open({ motion: "reduced" }));
    await tick(679);
    expect(h.count("tray.blink")).toHaveLength(0);
    await tick(1);
    expect(h.count("tray.blink")).toHaveLength(1);
    await tick(79);
    expect(h.count("capture.tuck")).toHaveLength(0);
    await tick(1);
    expect(h.count("capture.tuck")).toHaveLength(1);
  });

  it("Enter continues a bullet and a second Enter ends it", async () => {
    await open();
    type("- milk");
    fireEvent.keyDown(field(), { key: "Enter" });
    await tick();
    expect(field().value).toBe("- milk\n- ");
    expect(field().selectionStart).toBe(9);
    fireEvent.keyDown(field(), { key: "Enter" });
    await tick();
    expect(field().value).toBe("- milk\n");
    // Shift+Enter is a plain new line: the field handles it, not the list.
    type("- eggs");
    const shift = fireEvent.keyDown(field(), { key: "Enter", shiftKey: true });
    expect(shift).toBe(true);
    expect(field().value).toBe("- milk\n- eggs");
  });

  it("Esc during the moment blinks and tucks at once", async () => {
    const h = await saveIntoMoment(await open());
    await tick(300);
    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    expect(h.count("tray.blink")).toHaveLength(1);
    expect(h.count("capture.tuck")).toHaveLength(1);
    await tick(2000); // the moment's own timers are gone
    expect(h.count("tray.blink")).toHaveLength(1);
    expect(h.count("capture.tuck")).toHaveLength(1);
  });

  it("the hotkey during the moment opens an empty capture, no blink", async () => {
    const h = await saveIntoMoment(await open());
    h.summon();
    await tick(2000);
    expect(inMoment()).toBe(false);
    expect(field().value).toBe("");
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(h.count("tray.blink")).toHaveLength(0);
  });

  it("the hotkey while open toggles away and keeps the draft, caret at end", async () => {
    const h = await open();
    type("abc");
    h.summon();
    await tick();
    expect(h.count("capture.save")).toHaveLength(0);
    // The tuck echoes the summon it answers, so it can't hide a newer one.
    expect(h.count("capture.tuck")[0]?.request).toEqual({ seq: 2 });
    h.summon();
    expect(field().value).toBe("abc");
    expect(field().selectionStart).toBe(3);
  });

  it("Esc with text asks first; double Esc keeps the draft for the next summon", async () => {
    const h = await open();
    type("draft text");
    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(screen.getByText("Keep this as a draft?")).toBeTruthy();
    expect(document.activeElement).toBe(field());

    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    expect(h.count("capture.tuck")).toHaveLength(1);
    expect(h.count("tray.blink")).toHaveLength(0);
    h.summon("tray");
    expect(field().value).toBe("draft text");
  });

  it("an empty save is a dismiss: no note", async () => {
    const h = await open();
    type("   ");
    saveKey();
    await tick();
    expect(h.count("capture.save")).toHaveLength(0);
    expect(h.count("capture.tuck")).toHaveLength(1);
  });

  it("a failed save keeps the text, shows the banner, plays no moment", async () => {
    const h = await open();
    let fail: (() => void) | undefined;
    h.setSave(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => {
            reject(new Error("[io_failed] disk full"));
          };
        }),
    );
    type("important");
    saveKey();
    type("more"); // typed while the save was in flight
    await act(async () => {
      fail?.();
      await Promise.resolve();
    });
    await tick(2000);
    expect(screen.getByRole("alert").textContent).toMatch(
      /Couldn’t save. Your text is still here./,
    );
    expect(inMoment()).toBe(false);
    expect(field().value).toBe("important\nmore");
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(h.count("tray.blink")).toHaveLength(0);

    // Retry saves it all.
    h.setSave((body) => Promise.resolve({ note: { body }, captureNumber: 9 }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await tick();
    expect(h.count("capture.save")[1]?.request).toMatchObject({
      body: "important\nmore",
    });
    expect(inMoment()).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("formats the lifetime number as a four-digit serial", () => {
    expect(serial(143)).toBe("N° 0143");
    expect(serial(7)).toBe("N° 0007");
    expect(serial(12345)).toBe("N° 12345");
  });

  it("AUDIT-08: save #1 resolving while save #2 is in flight never plays Saved. or tucks when #2 fails", async () => {
    const h = await open();
    const pending: Array<{
      body: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }> = [];
    h.setSave(
      (body) =>
        new Promise((resolve, reject) => {
          pending.push({ body, resolve, reject });
        }),
    );

    type("note 1");
    saveKey();
    expect(pending).toHaveLength(1);

    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    const tucksBeforeResummon = h.count("capture.tuck").length;
    expect(tucksBeforeResummon).toBe(1);

    h.summon();
    type("note 2");
    saveKey();
    expect(pending).toHaveLength(2);

    // Save #1 resolves late while save #2 is still in flight: must NOT start
    // the moment or announce "Saved.".
    await act(async () => {
      pending[0]?.resolve({ note: { body: "note 1" }, captureNumber: 143 });
      await Promise.resolve();
    });
    expect(inMoment()).toBe(false);
    expect(screen.queryByText("Saved.")).toBeNull();

    // Save #2 rejects: error banner + note 2 stay visible, no tuck ever fires.
    await act(async () => {
      pending[1]?.reject(new Error("[io_failed] disk full"));
      await Promise.resolve();
    });
    await tick(2000);

    expect(inMoment()).toBe(false);
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(
      /Couldn’t save. Your text is still here./,
    );
    expect(field().value).toBe("note 2");
    expect(h.count("capture.tuck")).toHaveLength(tucksBeforeResummon);
    expect(h.count("tray.blink")).toHaveLength(0);
  });

  it("AUDIT-08: a superseded save failing during an active moment exits the moment and prevents tuck", async () => {
    const h = await open();
    const pending: Array<{
      body: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }> = [];
    h.setSave(
      (body) =>
        new Promise((resolve, reject) => {
          pending.push({ body, resolve, reject });
        }),
    );

    type("note 1");
    saveKey();
    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    const tucksAfterEsc = h.count("capture.tuck").length;

    h.summon();
    type("note 2");
    saveKey();

    // Save #2 succeeds first and enters the "Saved." moment.
    await act(async () => {
      pending[1]?.resolve({ note: { body: "note 2" }, captureNumber: 144 });
      await Promise.resolve();
    });
    expect(inMoment()).toBe(true);

    // Superseded save #1 then fails: exits the moment, keeps failed text, no tuck.
    await act(async () => {
      pending[0]?.reject(new Error("[io_failed] disk full"));
      await Promise.resolve();
    });
    await tick(2000);

    expect(inMoment()).toBe(false);
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(
      /Couldn’t save. Your text is still here./,
    );
    expect(field().value).toBe("note 1");
    expect(h.count("capture.tuck")).toHaveLength(tucksAfterEsc);
    expect(h.count("tray.blink")).toHaveLength(0);
  });

  it("AUDIT-08: save #1 failing after dismiss + re-summon preserves both failed note and new draft", async () => {
    const h = await open();
    let rejectFirst: ((e: Error) => void) | undefined;
    h.setSave(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );

    type("note 1");
    saveKey();
    fireEvent.keyDown(field(), { key: "Escape" });
    await tick();
    const tucksAfterEsc = h.count("capture.tuck").length;

    h.summon();
    type("new draft");

    await act(async () => {
      rejectFirst?.(new Error("[io_failed] disk full"));
      await Promise.resolve();
    });
    await tick(2000);

    expect(screen.getByRole("alert").textContent).toMatch(
      /Couldn’t save. Your text is still here./,
    );
    expect(field().value).toBe("note 1\nnew draft");
    expect(inMoment()).toBe(false);
    expect(h.count("capture.tuck")).toHaveLength(tucksAfterEsc);
  });

  it("AUDIT-08: Mod+Enter during saving with new text lands both saves cleanly", async () => {
    const h = await open();
    const pending: Array<{
      body: string;
      resolve: (v: unknown) => void;
    }> = [];
    h.setSave(
      (body) =>
        new Promise((resolve) => {
          pending.push({ body, resolve });
        }),
    );

    type("note 1");
    saveKey();
    // Double-tapping Mod+Enter on an empty field while saving must NOT tuck.
    saveKey();
    expect(h.count("capture.save")).toHaveLength(1);
    expect(h.count("capture.tuck")).toHaveLength(0);

    // Typing a second note and pressing Mod+Enter during "saving" dispatches save #2.
    type("note 2");
    saveKey();
    expect(h.count("capture.save")).toHaveLength(2);
    expect(h.count("capture.save")[0]?.request).toMatchObject({
      body: "note 1",
    });
    expect(h.count("capture.save")[1]?.request).toMatchObject({
      body: "note 2",
    });
    expect(field().value).toBe("");

    await act(async () => {
      pending[0]?.resolve({ note: { body: "note 1" }, captureNumber: 143 });
      await Promise.resolve();
    });
    expect(inMoment()).toBe(false);

    await act(async () => {
      pending[1]?.resolve({ note: { body: "note 2" }, captureNumber: 144 });
      await Promise.resolve();
    });
    await tick();
    expect(inMoment()).toBe(true);
    expect(screen.getByText(/N° 0144 · filed to Inbox/)).toBeTruthy();
  });

  it("AUDIT-21: uninstalls pre-paint buffer on mount so Space on Retry never leaks into the next capture", async () => {
    // Re-install the pre-paint listener to simulate a fresh page load.
    installKeyBuffer();
    const h = await open();
    h.setSave(() => Promise.reject(new Error("[io_failed] disk full")));

    type("important");
    saveKey();
    await tick();

    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();
    // Pressing Space on the focused Retry button used to be captured by the
    // still-attached window keydown listener.
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true }),
    );
    fireEvent.keyDown(retry, { key: " " });

    h.setSave((body) => Promise.resolve({ note: { body }, captureNumber: 10 }));
    fireEvent.click(retry);
    await tick();
    expect(inMoment()).toBe(true);

    // Let the moment finish and tuck, then summon again.
    await tick(2000);
    h.summon();
    expect(field().value).toBe("");
  });

  it("AUDIT-21: summon('tray') and summon('main') while open or saving keep capture open", async () => {
    const h = await open();
    type("draft");
    field().blur();

    h.summon("tray");
    await tick();
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(field().value).toBe("draft");
    expect(document.activeElement).toBe(field());

    field().blur();
    h.summon("main");
    await tick();
    expect(h.count("capture.tuck")).toHaveLength(0);
    expect(field().value).toBe("draft");
    expect(document.activeElement).toBe(field());

    // Saving attributes the updated source ("main"), and a tray summon mid-save
    // also must not tuck capture.
    let resolveSave: ((v: unknown) => void) | undefined;
    h.setSave(
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    saveKey();
    expect(h.count("capture.save")[0]?.request).toEqual({
      body: "draft",
      source: "main",
    });

    h.summon("tray");
    await tick();
    expect(h.count("capture.tuck")).toHaveLength(0);

    await act(async () => {
      resolveSave?.({ note: { body: "draft" }, captureNumber: 143 });
      await Promise.resolve();
    });
    expect(inMoment()).toBe(true);
  });

  it("AUDIT-21: typing while phase is 'hidden' (missed cold summon) enters 'open' and auto-grows", async () => {
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", {
      value: 166,
      configurable: true,
    });
    try {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();

      const captureRoot = container.querySelector(".capture");
      expect(captureRoot?.getAttribute("data-phase")).toBe("hidden");

      const el = field();
      Object.defineProperty(el, "clientHeight", {
        get: () => 74,
        configurable: true,
      });
      Object.defineProperty(el, "scrollHeight", {
        get: () => 150,
        configurable: true,
      });

      h.setSize.mockClear();
      type("hello");
      expect(captureRoot?.getAttribute("data-phase")).toBe("open");
      expect(h.setSize).toHaveBeenCalledWith(608, 242);

      // Subsequent hotkey now toggles away cleanly.
      h.summon("hotkey");
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
    } finally {
      Object.defineProperty(window, "innerHeight", {
        value: prevInnerHeight,
        configurable: true,
      });
    }
  });

  it("AUDIT-21: auto-grow avoids double reflow and does not re-run on Mur idle transition", async () => {
    const prevInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", {
      value: 166,
      configurable: true,
    });
    try {
      const h = await open();
      const el = field();
      const observedHeights: Array<{ prop: string; styleHeight: string }> = [];
      let contentHeight = 120;

      Object.defineProperty(el, "clientHeight", {
        get: () => {
          observedHeights.push({
            prop: "clientHeight",
            styleHeight: el.style.height,
          });
          return 74;
        },
        configurable: true,
      });
      Object.defineProperty(el, "scrollHeight", {
        get: () => {
          observedHeights.push({
            prop: "scrollHeight",
            styleHeight: el.style.height,
          });
          return contentHeight;
        },
        configurable: true,
      });

      type("a");
      expect(observedHeights).toEqual([
        { prop: "clientHeight", styleHeight: "" },
        { prop: "scrollHeight", styleHeight: "0px" },
      ]);
      expect(h.setSize).toHaveBeenLastCalledWith(608, 212);

      // Subsequent keystrokes reuse cached chrome: only 1 layout read (scrollHeight).
      observedHeights.length = 0;
      contentHeight = 140;
      type("b");
      expect(observedHeights).toEqual([
        { prop: "scrollHeight", styleHeight: "0px" },
      ]);
      expect(h.setSize).toHaveBeenLastCalledWith(608, 232);

      // Mur's 2200ms attentive -> idle transition must trigger 0 layout reads.
      observedHeights.length = 0;
      h.setSize.mockClear();
      await tick(2500);
      expect(observedHeights).toEqual([]);
      expect(h.setSize).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "innerHeight", {
        value: prevInnerHeight,
        configurable: true,
      });
    }
  });

  it("AUDIT-21: skips rAF and bench markers when benchMark is disabled (undefined)", async () => {
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    try {
      const h = makeHost({}, { benchMark: undefined });
      render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();
      rafSpy.mockClear();

      type("hello");
      expect(rafSpy).not.toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
    }
  });

  describe("N1: Esc-with-text asking phase", () => {
    it("Esc with empty or whitespace-only text tucks immediately without asking", async () => {
      const h = await open();
      fireEvent.keyDown(field(), { key: "Escape" });
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(screen.queryByText("Keep this as a draft?")).toBeNull();

      h.summon();
      type("   \n\t ");
      fireEvent.keyDown(field(), { key: "Escape" });
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(2);
      expect(screen.queryByText("Keep this as a draft?")).toBeNull();
    });

    it("single Esc with non-empty text enters asking, keeps focus/caret, and renders accessible prompt", async () => {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();

      type("hello world");
      field().setSelectionRange(5, 5);
      fireEvent.keyDown(field(), { key: "Escape" });

      const root = container.querySelector(".capture");
      expect(root?.getAttribute("data-phase")).toBe("asking");
      expect(h.count("capture.tuck")).toHaveLength(0);
      expect(document.activeElement).toBe(field());
      expect(field().selectionStart).toBe(5);

      const prompt = container.querySelector(".capture-ask");
      expect(prompt?.getAttribute("role")).toBe("status");
      expect(prompt?.getAttribute("aria-live")).toBe("polite");
      expect(prompt?.textContent).toContain("Keep this as a draft?");
      expect(screen.getByRole("button", { name: /Esc\s*Keep/i })).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /Ctrl ⌫\s*Discard/i }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: /Ctrl ↵\s*Save/i }),
      ).toBeTruthy();
    });

    it("Mod+Backspace while asking discards draft, error banner, and Mur pose, then tucks", async () => {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();

      // Trigger a save failure first so failed=true and Mur is concerned.
      h.setSave(() => Promise.reject(new Error("[io_failed] disk full")));
      type("unsaved thought");
      saveKey();
      await tick();
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(container.querySelector(".mur")?.getAttribute("data-state")).toBe(
        "concerned",
      );

      // Esc enters asking (footer shows prompt over error banner).
      fireEvent.keyDown(field(), { key: "Escape" });
      expect(
        container.querySelector(".capture")?.getAttribute("data-phase"),
      ).toBe("asking");

      // Pure Meta/Control keydown before Mod+Backspace must stay in asking.
      fireEvent.keyDown(field(), { key: "Control", ctrlKey: true });
      expect(
        container.querySelector(".capture")?.getAttribute("data-phase"),
      ).toBe("asking");

      fireEvent.keyDown(field(), { key: "Backspace", ctrlKey: true });
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(field().value).toBe("");
      expect(container.querySelector(".mur")?.getAttribute("data-state")).toBe(
        "idle",
      );

      // Next summon is clean with no alert banner and empty field.
      h.summon();
      expect(field().value).toBe("");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("Meta+Backspace while asking also discards and tucks", async () => {
      const h = await open();
      type("mac draft");
      fireEvent.keyDown(field(), { key: "Escape" });
      fireEvent.keyDown(field(), { key: "Backspace", metaKey: true });
      await tick();
      expect(field().value).toBe("");
      expect(h.count("capture.tuck")).toHaveLength(1);
    });

    it("Mod+Enter while asking saves normally and enters moment", async () => {
      const h = await open();
      type("save from asking");
      fireEvent.keyDown(field(), { key: "Escape" });
      expect(screen.getByText("Keep this as a draft?")).toBeTruthy();

      saveKey();
      await tick();
      expect(h.count("capture.save")).toHaveLength(1);
      expect(h.count("capture.save")[0]?.request).toMatchObject({
        body: "save from asking",
      });
      expect(inMoment()).toBe(true);
    });

    it("hotkey re-summon while asking keeps draft and tucks; tray/main summon returns to open", async () => {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon("hotkey");

      type("keep me");
      fireEvent.keyDown(field(), { key: "Escape" });
      expect(
        container.querySelector(".capture")?.getAttribute("data-phase"),
      ).toBe("asking");

      // Tray summon while asking keeps window open and drops prompt.
      h.summon("tray");
      expect(
        container.querySelector(".capture")?.getAttribute("data-phase"),
      ).toBe("open");
      expect(h.count("capture.tuck")).toHaveLength(0);
      expect(field().value).toBe("keep me");

      // Re-enter asking, then hotkey toggles away keeping draft.
      fireEvent.keyDown(field(), { key: "Escape" });
      h.summon("hotkey");
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(field().value).toBe("keep me");
    });

    it("printable and non-modifier editing keys while asking seamlessly return to open without losing the keystroke", async () => {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();
      const root = container.querySelector(".capture");

      type("draft");
      fireEvent.keyDown(field(), { key: "Escape" });
      expect(root?.getAttribute("data-phase")).toBe("asking");

      // Printable key (keydown + change): returns to open and keeps character.
      const keyDownAllowed = fireEvent.keyDown(field(), { key: "!" });
      expect(keyDownAllowed).toBe(true);
      expect(root?.getAttribute("data-phase")).toBe("open");
      type("!");
      expect(field().value).toBe("draft!");

      // Non-modifier editing/navigation keys (ArrowLeft, Backspace, Enter) return to open.
      for (const key of ["ArrowLeft", "Backspace", "Enter"]) {
        fireEvent.keyDown(field(), { key: "Escape" });
        expect(root?.getAttribute("data-phase")).toBe("asking");
        const allowed = fireEvent.keyDown(field(), { key });
        expect(allowed).toBe(true);
        expect(root?.getAttribute("data-phase")).toBe("open");
      }

      // Modifier-only keys and Tab do NOT prematurely drop asking.
      fireEvent.keyDown(field(), { key: "Escape" });
      for (const key of ["Shift", "Meta", "Control", "Alt", "Tab"]) {
        fireEvent.keyDown(field(), { key });
        expect(root?.getAttribute("data-phase")).toBe("asking");
      }
    });

    it("ignores IME composing events in open and asking phases", async () => {
      const h = makeHost();
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();
      const root = container.querySelector(".capture");

      type("日本語");
      fireEvent(
        field(),
        new KeyboardEvent("keydown", {
          key: "Escape",
          isComposing: true,
          bubbles: true,
        }),
      );
      expect(root?.getAttribute("data-phase")).toBe("open");
      expect(h.count("capture.tuck")).toHaveLength(0);

      // Enter asking with non-composing Esc, then verify composing Esc / Mod+Backspace / Mod+Enter are ignored.
      fireEvent.keyDown(field(), { key: "Escape" });
      expect(root?.getAttribute("data-phase")).toBe("asking");

      for (const init of [
        { key: "Escape", isComposing: true },
        { key: "Backspace", ctrlKey: true, isComposing: true },
        { key: "Enter", ctrlKey: true, isComposing: true },
      ]) {
        fireEvent(
          field(),
          new KeyboardEvent("keydown", { ...init, bubbles: true }),
        );
      }
      await tick();
      expect(root?.getAttribute("data-phase")).toBe("asking");
      expect(h.count("capture.tuck")).toHaveLength(0);
      expect(h.count("capture.save")).toHaveLength(0);
      expect(field().value).toBe("日本語");
    });

    it("clickable fallback buttons (Keep, Discard, Save) work cleanly", async () => {
      const h = await open();
      type("first draft");
      fireEvent.keyDown(field(), { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: /Keep/i }));
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(field().value).toBe("first draft");

      h.summon();
      fireEvent.keyDown(field(), { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: /Discard/i }));
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(2);
      expect(field().value).toBe("");

      h.summon();
      type("second draft");
      fireEvent.keyDown(field(), { key: "Escape" });
      fireEvent.click(screen.getByRole("button", { name: /Save/i }));
      await tick();
      expect(h.count("capture.save")).toHaveLength(1);
      expect(h.count("capture.save")[0]?.request).toMatchObject({
        body: "second draft",
      });
      expect(inMoment()).toBe(true);
    });

    it("keyboard shortcuts work when focus is on an asking footer button", async () => {
      const h = await open();
      type("button focus draft");
      fireEvent.keyDown(field(), { key: "Escape" });

      const keepBtn = screen.getByRole("button", { name: /Keep/i });
      keepBtn.focus();
      fireEvent.keyDown(keepBtn, { key: "Escape" });
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(field().value).toBe("button focus draft");

      h.summon();
      fireEvent.keyDown(field(), { key: "Escape" });
      const discardBtn = screen.getByRole("button", { name: /Discard/i });
      discardBtn.focus();
      fireEvent.keyDown(discardBtn, { key: "Backspace", ctrlKey: true });
      await tick();
      expect(h.count("capture.tuck")).toHaveLength(2);
      expect(field().value).toBe("");
    });
  });

  describe("OQ-15: capture vertical auto-grow hardening", () => {
    it("preserves grown height during asking across text scale steps (S-XL)", async () => {
      const steps: Array<{
        step: number;
        momentPx: number;
        expectedW: number;
        expectedMaxH: number;
      }> = [
        { step: 2, momentPx: 88, expectedW: 608, expectedMaxH: 305 },
        { step: 3, momentPx: 104, expectedW: 608, expectedMaxH: 360 },
        { step: 4, momentPx: 120, expectedW: 702, expectedMaxH: 415 },
        { step: 5, momentPx: 136, expectedW: 795, expectedMaxH: 471 },
      ];

      const prevInnerHeight = window.innerHeight;
      try {
        for (const cfg of steps) {
          document.documentElement.style.setProperty(
            "--text-moment",
            `${String(cfg.momentPx)}px`,
          );
          Object.defineProperty(window, "innerHeight", {
            value: Math.round((166 * cfg.momentPx) / 104),
            configurable: true,
          });
          const h = await open({ appearance: { textStep: cfg.step } });
          const el = field();
          const clientH = Math.round((74 * cfg.momentPx) / 104);
          Object.defineProperty(el, "clientHeight", {
            get: () => clientH,
            configurable: true,
          });
          Object.defineProperty(el, "scrollHeight", {
            get: () => 600, // exceeds maxH -> clamps cleanly to expectedMaxH
            configurable: true,
          });

          type("multi\nline\ndraft");
          expect(h.setSize).toHaveBeenLastCalledWith(
            cfg.expectedW,
            cfg.expectedMaxH,
          );

          h.setSize.mockClear();
          fireEvent.keyDown(el, { key: "Escape" });
          expect(screen.getByText("Keep this as a draft?")).toBeTruthy();
          // Must not shrink or issue a smaller height on entering asking.
          for (const [, height] of h.setSize.mock.calls) {
            expect(height).toBe(cfg.expectedMaxH);
          }

          cleanup();
        }
      } finally {
        document.documentElement.style.removeProperty("--text-moment");
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          configurable: true,
        });
      }
    });

    it("avoids 166->360 height jump on re-summon with a kept multi-line draft, and resets when discarded or empty", async () => {
      const prevInnerHeight = window.innerHeight;
      Object.defineProperty(window, "innerHeight", {
        value: 166,
        configurable: true,
      });
      try {
        const h = await open();
        const el = field();
        let contentH = 268; // 92 chrome + 268 = 360
        Object.defineProperty(el, "clientHeight", {
          get: () => 74,
          configurable: true,
        });
        Object.defineProperty(el, "scrollHeight", {
          get: () => contentH,
          configurable: true,
        });

        type("line 1\nline 2\nline 3");
        expect(h.setSize).toHaveBeenLastCalledWith(608, 360);

        // Tuck via double-Esc keeping draft: must NOT shrink back to 166 while hidden.
        h.setSize.mockClear();
        fireEvent.keyDown(el, { key: "Escape" });
        fireEvent.keyDown(el, { key: "Escape" });
        await tick();
        expect(h.count("capture.tuck")).toHaveLength(1);
        expect(h.setSize).not.toHaveBeenCalledWith(608, 166);

        // Re-summon with kept draft: window is already 360 -> no 166->360 jump!
        h.summon("hotkey");
        expect(field().value).toBe("line 1\nline 2\nline 3");
        expect(h.setSize).not.toHaveBeenCalledWith(608, 166);

        // Tuck via hotkey toggle while open: still keeps grown 360 height.
        h.summon("hotkey");
        await tick();
        expect(h.setSize).not.toHaveBeenCalledWith(608, 166);

        // Re-summon, enter asking, and Discard (Mod+Backspace): resets to 166 once hidden.
        h.summon("hotkey");
        contentH = 32;
        fireEvent.keyDown(el, { key: "Escape" });
        fireEvent.keyDown(el, { key: "Backspace", ctrlKey: true });
        await tick();
        expect(h.setSize).toHaveBeenLastCalledWith(608, 166);
      } finally {
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          configurable: true,
        });
      }
    });

    it("keeps locked grown geometry through saving and moment, resetting to base height only after tuck", async () => {
      const prevInnerHeight = window.innerHeight;
      Object.defineProperty(window, "innerHeight", {
        value: 166,
        configurable: true,
      });
      try {
        let resolveSave: ((v: unknown) => void) | undefined;
        const h = makeHost();
        h.setSave(
          () =>
            new Promise((resolve) => {
              resolveSave = resolve;
            }),
        );
        const { container } = render(<CaptureRoot host={h.host} />);
        await tick();
        h.summon();

        const el = field();
        let contentH = 268;
        Object.defineProperty(el, "clientHeight", {
          get: () => 74,
          configurable: true,
        });
        Object.defineProperty(el, "scrollHeight", {
          get: () => contentH,
          configurable: true,
        });

        type("a very long note");
        expect(h.setSize).toHaveBeenLastCalledWith(608, 360);

        // Save clears the field (scrollHeight drops to 1 line) while awaiting ack:
        // geometry MUST remain locked at 360 through saving and moment!
        h.setSize.mockClear();
        contentH = 32;
        saveKey();
        expect(
          container.querySelector(".capture")?.getAttribute("data-phase"),
        ).toBe("saving");
        expect(h.setSize).not.toHaveBeenCalled();

        await act(async () => {
          resolveSave?.({
            note: { body: "a very long note" },
            captureNumber: 143,
          });
          await Promise.resolve();
        });
        expect(inMoment()).toBe(true);
        expect(container.querySelector(".moment-body")).toBeTruthy();
        expect(h.setSize).not.toHaveBeenCalled();

        // After the moment finishes and tucks, reset to base height 166 while hidden.
        await tick(1220);
        expect(h.count("capture.tuck")).toHaveLength(1);
        expect(h.setSize).toHaveBeenLastCalledWith(608, 166);
      } finally {
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          configurable: true,
        });
      }
    });

    it("clamps auto-grow height to window.screen.availHeight on compact displays at XL", async () => {
      const prevInnerHeight = window.innerHeight;
      const prevAvailHeight = window.screen.availHeight;
      document.documentElement.style.setProperty("--text-moment", "136px");
      Object.defineProperty(window, "innerHeight", {
        value: 217,
        configurable: true,
      });
      Object.defineProperty(window.screen, "availHeight", {
        value: 420,
        configurable: true,
      });
      try {
        const h = await open({ appearance: { textStep: 5 } });
        const el = field();
        Object.defineProperty(el, "clientHeight", {
          get: () => 96,
          configurable: true,
        });
        Object.defineProperty(el, "scrollHeight", {
          get: () => 600,
          configurable: true,
        });

        type("xl long note");
        // XL maxH is 471, clamped cleanly to screen.availHeight (420).
        expect(h.setSize).toHaveBeenLastCalledWith(795, 420);
      } finally {
        document.documentElement.style.removeProperty("--text-moment");
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          configurable: true,
        });
        Object.defineProperty(window.screen, "availHeight", {
          value: prevAvailHeight,
          configurable: true,
        });
      }
    });

    it("resizes a kept hidden draft to the new scale on settings.changed without shrinking to base height", async () => {
      const prevInnerHeight = window.innerHeight;
      Object.defineProperty(window, "innerHeight", {
        value: 166,
        configurable: true,
      });
      try {
        const h = await open({ appearance: { textStep: 3 } });
        const el = field();
        let clientH = 74;
        let contentH = 268;
        Object.defineProperty(el, "clientHeight", {
          get: () => clientH,
          configurable: true,
        });
        Object.defineProperty(el, "scrollHeight", {
          get: () => contentH,
          configurable: true,
        });

        type("kept draft across scale");
        expect(h.setSize).toHaveBeenLastCalledWith(608, 360);

        // Tuck keeping draft.
        h.summon("hotkey");
        await tick();
        h.setSize.mockClear();

        // Change text step M -> L while hidden: must size to L grown height (415), never base L height (192).
        document.documentElement.style.setProperty("--text-moment", "120px");
        Object.defineProperty(window, "innerHeight", {
          value: 192,
          configurable: true,
        });
        clientH = 85;
        contentH = 340;
        h.changeSettings({ appearance: { textStep: 4 } });
        await tick();

        expect(h.setSize).toHaveBeenLastCalledWith(702, 415);
        expect(h.setSize).not.toHaveBeenCalledWith(702, 192);
      } finally {
        document.documentElement.style.removeProperty("--text-moment");
        Object.defineProperty(window, "innerHeight", {
          value: prevInnerHeight,
          configurable: true,
        });
      }
    });
  });

  describe("OQ-17: save-moment tray-flight launch", () => {
    it("maps OS from app.platform to top-right on macOS and bottom-right elsewhere", () => {
      expect(trayCornerForOs("macos")).toBe("top-right");
      expect(trayCornerForOs("windows")).toBe("bottom-right");
      expect(trayCornerForOs(undefined)).toBe("bottom-right");
    });

    it("renders top-right launch token on macOS without resizing or stealing focus", async () => {
      const h = makeHost({}, { os: "macos" });
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();
      h.setSize.mockClear();

      type("ship macos launch");
      saveKey();
      await tick();

      const moment = container.querySelector<HTMLElement>(".capture-moment");
      const launch = container.querySelector<HTMLElement>(".moment-launch");
      expect(moment?.getAttribute("data-tray-corner")).toBe("top-right");
      expect(launch).not.toBeNull();
      expect(launch?.getAttribute("data-tray-corner")).toBe("top-right");
      expect(launch?.getAttribute("aria-hidden")).toBe("true");
      expect(launch?.querySelector(".moment-launch-dot")).not.toBeNull();
      expect(launch?.querySelector(".moment-launch-bar")).not.toBeNull();
      // Fixed window geometry and uninterrupted keyboard focus throughout moment.
      expect(h.setSize).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(field());
    });

    it("renders bottom-right launch token on Windows and when platform os is omitted", async () => {
      for (const opts of [{ os: "windows" as const }, { omitOs: true }]) {
        const h = makeHost({}, opts);
        const { container } = render(<CaptureRoot host={h.host} />);
        await tick();
        h.summon();

        type("windows launch");
        saveKey();
        await tick();

        const moment = container.querySelector<HTMLElement>(".capture-moment");
        const launch = container.querySelector<HTMLElement>(".moment-launch");
        expect(moment?.getAttribute("data-tray-corner")).toBe("bottom-right");
        expect(launch?.getAttribute("data-tray-corner")).toBe("bottom-right");
        cleanup();
      }
    });

    it("aligns CSS launch custom properties and tray.blink timing to launch exit (1020-1220 ms, blink at 1180 ms)", async () => {
      expect(MOMENT_LAUNCH_START_MS).toBe(1020);
      expect(MOMENT_LAUNCH_DURATION_MS).toBe(200);
      expect(MOMENT_BLINK_EXIT_MS).toBe(1180);

      const h = makeHost({}, { os: "macos" });
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();

      type("timed flight");
      saveKey();
      await tick();

      const moment = container.querySelector<HTMLElement>(".capture-moment");
      expect(moment?.style.getPropertyValue("--moment-launch-delay")).toBe(
        "1020ms",
      );
      expect(moment?.style.getPropertyValue("--moment-launch-duration")).toBe(
        "200ms",
      );

      // Mid-launch (1100 ms, when content fade begins): still no blink.
      await tick(1100);
      expect(h.count("tray.blink")).toHaveLength(0);
      expect(h.count("capture.tuck")).toHaveLength(0);

      // Right before exit (1179 ms): still no blink.
      await tick(79);
      expect(h.count("tray.blink")).toHaveLength(0);

      // At launch edge exit (1180 ms): tray.blink fires synchronously.
      await tick(1);
      expect(h.count("tray.blink")).toHaveLength(1);
      expect(h.count("capture.tuck")).toHaveLength(0);

      // At moment end (1220 ms): window tucks cleanly.
      await tick(40);
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(h.count("tray.blink")).toHaveLength(1);
      expect(container.querySelector(".moment-launch")).toBeNull();
    });

    it("skips launch token under settings reduced motion and preserves calm 680/760 ms fade + blink", async () => {
      const h = makeHost({ motion: "reduced" }, { os: "macos" });
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();

      type("calm save");
      saveKey();
      await tick();

      expect(
        container.querySelector(".capture")?.hasAttribute("data-reduced"),
      ).toBe(true);
      expect(container.querySelector(".moment-launch")).toBeNull();

      await tick(679);
      expect(h.count("tray.blink")).toHaveLength(0);
      await tick(1);
      expect(h.count("tray.blink")).toHaveLength(1);
      await tick(79);
      expect(h.count("capture.tuck")).toHaveLength(0);
      await tick(1);
      expect(h.count("capture.tuck")).toHaveLength(1);
    });

    it("skips launch token under OS prefers-reduced-motion: reduce even with system motion setting", async () => {
      const prevMatchMedia = Object.getOwnPropertyDescriptor(
        window,
        "matchMedia",
      );
      Object.defineProperty(window, "matchMedia", {
        value: vi.fn((query: string) => ({
          matches: query === "(prefers-reduced-motion: reduce)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
        configurable: true,
      });
      try {
        const h = makeHost({ motion: "system" }, { os: "macos" });
        const { container } = render(<CaptureRoot host={h.host} />);
        await tick();
        h.summon();

        type("os reduced");
        saveKey();
        await tick();

        expect(
          container.querySelector(".capture")?.hasAttribute("data-reduced"),
        ).toBe(true);
        expect(container.querySelector(".moment-launch")).toBeNull();

        await tick(680);
        expect(h.count("tray.blink")).toHaveLength(1);
        await tick(80);
        expect(h.count("capture.tuck")).toHaveLength(1);
      } finally {
        if (prevMatchMedia) {
          Object.defineProperty(window, "matchMedia", prevMatchMedia);
        } else {
          delete (window as { matchMedia?: unknown }).matchMedia;
        }
      }
    });

    it("cancels launch and tray.blink cleanly on typing, hotkey re-summon, or Esc during launch beat", async () => {
      // 1. Typing during the launch beat (1100 ms) cancels launch, blink, and tuck.
      const h1 = makeHost({}, { os: "macos" });
      const { container: c1 } = render(<CaptureRoot host={h1.host} />);
      await tick();
      h1.summon();
      await saveIntoMoment(h1, "first");
      expect(c1.querySelector(".moment-launch")).not.toBeNull();

      await tick(1100);
      type("x");
      expect(c1.querySelector(".moment-launch")).toBeNull();
      expect(field().value).toBe("x");
      await tick(500);
      expect(h1.count("tray.blink")).toHaveLength(0);
      expect(h1.count("capture.tuck")).toHaveLength(0);
      cleanup();

      // 2. Hotkey re-summon during the launch beat cancels launch, blink, and tuck.
      const h2 = makeHost({}, { os: "windows" });
      const { container: c2 } = render(<CaptureRoot host={h2.host} />);
      await tick();
      h2.summon();
      await saveIntoMoment(h2, "second");
      await tick(1120);
      h2.summon("hotkey");
      expect(c2.querySelector(".moment-launch")).toBeNull();
      expect(field().value).toBe("");
      await tick(500);
      expect(h2.count("tray.blink")).toHaveLength(0);
      expect(h2.count("capture.tuck")).toHaveLength(0);
      cleanup();

      // 3. Esc during the launch beat blinks once immediately and never double-blinks.
      const h3 = makeHost({}, { os: "macos" });
      render(<CaptureRoot host={h3.host} />);
      await tick();
      h3.summon();
      await saveIntoMoment(h3, "third");
      await tick(1120);
      fireEvent.keyDown(field(), { key: "Escape" });
      await tick(500);
      expect(h3.count("tray.blink")).toHaveLength(1);
      expect(h3.count("capture.tuck")).toHaveLength(1);
    });

    it("back-to-back saves supersede the first launch cleanly without stray blink or tuck", async () => {
      const h = makeHost({}, { os: "macos" });
      const { container } = render(<CaptureRoot host={h.host} />);
      await tick();
      h.summon();

      await saveIntoMoment(h, "capture one");
      expect(screen.getByText(/N° 0143 · filed to Inbox/)).toBeTruthy();
      expect(container.querySelector(".moment-launch")).not.toBeNull();

      // Advance into save #1's launch beat (1100 ms), then immediately type and save #2.
      await tick(1100);
      type("capture two");
      saveKey();
      await tick();

      expect(screen.getByText(/N° 0144 · filed to Inbox/)).toBeTruthy();
      expect(container.querySelector(".moment-launch")).not.toBeNull();

      // Advance past when save #1's blink (80 ms away) and tuck (120 ms away) would have fired.
      await tick(200);
      expect(h.count("tray.blink")).toHaveLength(0);
      expect(h.count("capture.tuck")).toHaveLength(0);
      expect(inMoment()).toBe(true);

      // Save #2's own blink fires at 1180 ms (980 ms remaining) and tuck at 1220 ms.
      await tick(979);
      expect(h.count("tray.blink")).toHaveLength(0);
      await tick(1);
      expect(h.count("tray.blink")).toHaveLength(1);
      await tick(40);
      expect(h.count("capture.tuck")).toHaveLength(1);
      expect(h.count("tray.blink")).toHaveLength(1);
    });
  });
});

describe("the saved Mur look", () => {
  it("the accent follows Mur's colour", async () => {
    const accent = () =>
      document.documentElement.style.getPropertyValue("--accent");
    const h = await open({ murLook: { color: "ocean" } });
    expect(accent()).toBe(COLORS["ocean"]?.body);
    h.changeSettings({ murLook: { color: "red", finish: "watermelon" } });
    await tick();
    expect(accent()).toBe("");
  });

  it("the capture window's Mur wears the saved look and medal", async () => {
    await open({ murLook: { face: "blush" }, prestige: 2 });
    const mur = document.querySelector(".capture-body .mur");
    expect(mur?.querySelector('[data-item="blush"]')).toBeTruthy();
    expect(mur?.querySelector('[data-medal="2"]')).toBeTruthy();
  });

  it("the Saved moment's Mur wears it too", async () => {
    const h = await open({ murLook: { head: "tomatoStem" }, prestige: 2 });
    await saveIntoMoment(h);
    const mur = document.querySelector(".moment-stop .mur");
    // The moment's Mur is small: head items and a pip, no face or full medal.
    expect(mur?.querySelector('[data-item="tomatoStem"]')).toBeTruthy();
    expect(mur?.querySelector("[data-pip]")).toBeTruthy();
  });
});

describe("stable is Mur only", () => {
  it("a stored Tally still draws Mur, on Gallery, with the Gallery moment", async () => {
    await open({ companion: "tally", appearance: { skin: "instrument" } });
    expect(document.documentElement.dataset.skin).toBe("gallery");
    expect(document.querySelector(".capture-body .mur")).toBeTruthy();
    expect(document.querySelector(".tally")).toBeNull();
    type("hi");
    saveKey();
    await tick();
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(document.querySelector(".capture-clack")).toBeNull();
  });
});

describe("pasted images become chips and save with the capture", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const file = (type: string, bytes: Uint8Array = PNG) =>
    ({
      type,
      arrayBuffer: () => Promise.resolve(bytes.buffer),
    }) as unknown as File;
  async function paste(files: File[], text = ""): Promise<boolean> {
    let prevented = false;
    await act(async () => {
      const event = createEvent.paste(field(), {
        clipboardData: {
          items: files.map((f) => ({
            kind: "file",
            type: f.type,
            getAsFile: () => f,
          })),
          files,
          getData: (t: string) => (t === "text/plain" ? text : ""),
        },
      });
      fireEvent(field(), event);
      prevented = event.defaultPrevented;
      await Promise.resolve();
      await Promise.resolve();
    });
    await tick();
    return prevented;
  }
  const chips = () => screen.queryAllByRole("img", { name: /Pasted image/ });

  it("shows a pasted PNG as a chip (a data: thumbnail) and leaves text paste alone", async () => {
    await open();
    expect(await paste([file("image/png")])).toBe(true);
    expect(chips()).toHaveLength(1);
    expect(chips()[0]?.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(await paste([], "plain words")).toBe(false);
    expect(await paste([file("application/pdf")])).toBe(false);
    expect(chips()).toHaveLength(1);
  });

  it("Remove drops a chip; at most eight wait", async () => {
    await open();
    await paste(Array.from({ length: 10 }, () => file("image/png")));
    expect(chips()).toHaveLength(MAX_IMAGES);
    fireEvent.click(
      screen.getByRole("button", { name: "Remove pasted image 1" }),
    );
    expect(chips()).toHaveLength(MAX_IMAGES - 1);
    expect(document.activeElement).toBe(field());
  });

  it("saves text and images in one capture.save, then clears the chips", async () => {
    const h = await open();
    type("receipt");
    await paste([file("image/png"), file("image/gif")]);
    saveKey();
    await tick();
    expect(h.count("capture.save")[0]?.request).toEqual({
      body: "receipt",
      source: "hotkey",
      attachments: [
        { mime: "image/png", dataBase64: "iVBORw0KGgo=" },
        { mime: "image/gif", dataBase64: "iVBORw0KGgo=" },
      ],
    });
    expect(chips()).toHaveLength(0);
    expect(inMoment()).toBe(true);
  });

  it("images alone are a capture; Esc with only images asks first", async () => {
    const h = await open();
    await paste([file("image/webp")]);
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.getByText("Keep this as a draft?")).toBeTruthy();
    fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
    await tick();
    expect(h.count("capture.save")[0]?.request).toMatchObject({
      body: "",
      attachments: [{ mime: "image/webp" }],
    });
  });

  it("a failed save puts the images back with the text", async () => {
    const h = await open();
    h.setSave(() => Promise.reject(new Error("disk full")));
    type("keep me");
    await paste([file("image/jpeg")]);
    saveKey();
    await tick();
    expect(screen.getByRole("alert").textContent).toContain("Couldn’t save");
    expect(field().value).toBe("keep me");
    expect(chips()).toHaveLength(1);
  });
});
