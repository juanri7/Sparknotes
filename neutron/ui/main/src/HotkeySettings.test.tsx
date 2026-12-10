// @vitest-environment jsdom
/**
 * Settings → Shortcuts (task 16, CAP-13; S11): the capture hotkey as keycaps,
 * the recorder, the conflict banner (the old binding stays active), and the
 * live status from `hotkey.status` and `capture.summoned`. The old pane's
 * tests, ported: loading the binding, rebinding through `hotkey.rebind`, the
 * `hotkey_taken` banner, and the macOS fn-key explainer. Launch at login is
 * General's now and is tested there.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { CommandError, type HotkeyBinding } from "@neutron/contracts";
import { HotkeySettings } from "./HotkeySettings.js";
import { displayChord } from "./HotkeyRecorder.js";
import {
  PLATFORM,
  defaultSettings,
  makeShellFake,
  type ShellFake,
} from "./shell/testHost.js";

afterEach(cleanup);

const QUICK: HotkeyBinding = {
  id: "capture",
  action: "capture.quick",
  keys: "F2",
};

const OPEN: HotkeyBinding = {
  id: "open",
  action: "app.toggle",
  keys: "Ctrl+F2",
};

function mount(
  opts: {
    os?: "macos" | "windows";
    rebind?: (r: unknown) => unknown;
    hotkeys?: HotkeyBinding[];
  } = {},
) {
  const fake = makeShellFake([]);
  fake.settings = { ...defaultSettings(), hotkeys: opts.hotkeys ?? [QUICK] };
  if (opts.os === "macos") {
    fake.host.platform = {
      ...PLATFORM,
      os: "macos",
      modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
      hasMacHotkeyOnboarding: true,
    };
  }
  fake.on(
    "hotkey.rebind",
    opts.rebind ??
      ((r: { bindings: HotkeyBinding[] }) => ({ bindings: r.bindings })),
  );
  fake.on("system.open_settings", () => ({ opened: true }));
  render(<HotkeySettings host={fake.host} settings={fake.settings} />);
  return fake;
}

const recorder = () =>
  screen.getByRole("button", { name: /Rebind quick capture hotkey/i });

const openRecorder = () =>
  screen.getByRole("button", { name: /Open Spark hotkey/i });
const openSection = () => screen.getByRole("region", { name: "Open Spark" });

/** Focus the recorder, press Enter to arm it, then the chord. */
function record(
  key: string,
  extra: KeyboardEventInit = {},
  r: HTMLElement = recorder(),
) {
  fireEvent.keyDown(r, { key: "Enter", code: "Enter" });
  fireEvent.keyDown(r, { key, code: key, ...extra });
}

const calls = (fake: ShellFake, command: string) => fake.of(command);

describe("the capture shortcut", () => {
  it("shows the binding as keycaps", () => {
    mount();
    expect(screen.getByText("New capture")).toBeTruthy();
    expect(recorder().querySelectorAll("kbd.shell-keycap")).toHaveLength(1);
    expect(recorder().textContent).toBe("F2");
  });

  it("a chord is one keycap per key, with the platform's own modifier", () => {
    const fake = makeShellFake([]);
    fake.settings = {
      ...defaultSettings(),
      hotkeys: [{ ...QUICK, keys: "Ctrl+Shift+K" }],
    };
    render(<HotkeySettings host={fake.host} settings={fake.settings} />);
    expect(
      [...recorder().querySelectorAll("kbd")].map((k) => k.textContent),
    ).toEqual(["Ctrl", "Shift", "K"]);
  });

  it("rebinds through hotkey.rebind and shows the new one", async () => {
    const fake = mount();
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls(fake, "hotkey.rebind")).toHaveLength(1);
    });
    const request = calls(fake, "hotkey.rebind")[0] as {
      bindings: HotkeyBinding[];
    };
    expect(request.bindings).toEqual([{ ...QUICK, keys: "F9" }]);
    await waitFor(() => {
      expect(recorder().textContent).toBe("F9");
    });
    expect(screen.getByText("Registered")).toBeTruthy();
  });

  it("recording says to press the new shortcut, and Esc cancels without a call", () => {
    const fake = mount();
    fireEvent.keyDown(recorder(), { key: "Enter", code: "Enter" });
    expect(screen.getByText("Press the new shortcut")).toBeTruthy();
    fireEvent.keyDown(recorder(), { key: "Escape", code: "Escape" });
    expect(screen.queryByText("Press the new shortcut")).toBeNull();
    expect(recorder().textContent).toBe("F2");
    expect(calls(fake, "hotkey.rebind")).toHaveLength(0);
  });

  it("keeps the other bindings when it rebinds this one", async () => {
    const fake = makeShellFake([]);
    const inbox: HotkeyBinding = {
      id: "open",
      action: "app.toggle",
      keys: "F4",
    };
    fake.settings = { ...defaultSettings(), hotkeys: [QUICK, inbox] };
    fake.on("hotkey.rebind", (r: { bindings: HotkeyBinding[] }) => ({
      bindings: r.bindings,
    }));
    render(<HotkeySettings host={fake.host} settings={fake.settings} />);
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls(fake, "hotkey.rebind")).toHaveLength(1);
    });
    expect(
      (calls(fake, "hotkey.rebind")[0] as { bindings: HotkeyBinding[] })
        .bindings,
    ).toEqual([{ ...QUICK, keys: "F9" }, inbox]);
  });
});

describe("a conflict", () => {
  const taken = () => {
    throw new CommandError({ class: "hotkey_taken", binding: "F9" });
  };

  it("names who may hold it, keeps the old binding, and puts focus on the recorder", async () => {
    mount({ rebind: taken });
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    expect(
      await screen.findByText("F9 is taken by another app or by Windows."),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Your shortcut is still F2. Pick a different one.",
    );
    // The swap never happened: the old binding is still the one shown.
    expect(recorder().textContent).toBe("F2");
    await waitFor(() => {
      expect(document.activeElement).toBe(recorder());
    });
  });

  it("names the app when the host knows it", async () => {
    mount({
      rebind: () => {
        throw new CommandError({
          class: "hotkey_taken",
          binding: "F9",
          takenBy: "Neutron (current)",
        });
      },
    });
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    expect(
      await screen.findByText("F9 is held by Neutron (current)."),
    ).toBeTruthy();
  });

  it("Choose another puts focus back on the recorder", async () => {
    mount({ rebind: taken });
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    await screen.findByRole("alert");
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(screen.getByRole("button", { name: "Choose another" }));
    expect(document.activeElement).toBe(recorder());
  });

  it("a rebind that fails for another reason says so, with Dismiss", async () => {
    mount({
      rebind: () => {
        throw new Error("settings file locked");
      },
    });
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    expect(
      await screen.findByText("Couldn't change the shortcut."),
    ).toBeTruthy();
    expect(screen.getByText(/Your shortcut is still F2\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("live status", () => {
  it("claims nothing it hasn't observed", () => {
    mount();
    expect(screen.getByText("Press it from any app to try it.")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hotkey.status with a refused binding says Spark can't hear it", async () => {
    const fake = mount();
    act(() => {
      fake.emitHotkeyStatus({
        bindings: [QUICK],
        conflicts: [{ binding: "F2", reason: "registration failed" }],
      });
    });
    expect(
      await screen.findByText("F2 is taken by another app or by Windows."),
    ).toBeTruthy();
    expect(
      screen.getByText("Spark can't hear it until you pick another shortcut."),
    ).toBeTruthy();
    expect(screen.getByText("Not registered")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(recorder());
    });
    // The raw reason sits behind Details.
    expect(screen.getByText("registration failed")).toBeTruthy();
  });

  it("hotkey.status with no conflicts clears the banner and says registered", async () => {
    const fake = mount();
    act(() => {
      fake.emitHotkeyStatus({
        bindings: [QUICK],
        conflicts: [{ binding: "F2", reason: "taken" }],
      });
    });
    await screen.findByRole("alert");
    act(() => {
      fake.emitHotkeyStatus({
        bindings: [{ ...QUICK, keys: "F8" }],
        conflicts: [],
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(screen.getByText("Registered")).toBeTruthy();
    expect(recorder().textContent).toBe("F8");
  });

  it("the real hotkey summoning the capture window is heard; the tray's is not", async () => {
    const fake = mount();
    act(() => {
      fake.emitSummoned("tray");
    });
    expect(screen.queryByText("Heard it")).toBeNull();
    act(() => {
      fake.emitSummoned("hotkey");
    });
    expect(await screen.findByText("Heard it")).toBeTruthy();
    expect(
      screen.getByText("Heard it. The shortcut works from other apps."),
    ).toBeTruthy();
  });
});

describe("macOS", () => {
  it("shows the fn-key explainer only on macOS, with the links to the exact panes", async () => {
    const fake = mount({ os: "macos" });
    expect(screen.getByText(/On most Mac keyboards/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Keyboard Settings" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open Accessibility Settings" }),
    );
    await waitFor(() => {
      expect(calls(fake, "system.open_settings")).toEqual([
        { pane: "keyboard" },
        { pane: "accessibility" },
      ]);
    });
    cleanup();
    mount({ os: "windows" });
    expect(screen.queryByText(/On most Mac keyboards/)).toBeNull();
  });

  it("a Cmd chord shows the Mac's own glyph", () => {
    const fake = makeShellFake([]);
    fake.settings = {
      ...defaultSettings(),
      hotkeys: [{ ...QUICK, keys: "Cmd+Shift+K" }],
    };
    fake.host.platform = {
      ...PLATFORM,
      os: "macos",
      modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
    };
    render(<HotkeySettings host={fake.host} settings={fake.settings} />);
    expect(
      [...recorder().querySelectorAll("kbd")].map((k) => k.textContent),
    ).toEqual(["⌘", "Shift", "K"]);
  });

  it("shows inline Accessibility status on macOS and surfaces Restart Spark on denied -> granted", async () => {
    let status: "denied" | "granted" = "denied";
    const fake = makeShellFake([]);
    fake.settings = { ...defaultSettings(), hotkeys: [QUICK] };
    fake.host.platform = {
      ...PLATFORM,
      os: "macos",
      modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
      hasMacHotkeyOnboarding: true,
    };
    fake.on("system.accessibility_status", () => ({ status }));
    fake.on("system.restart", () => ({ restarted: true }));
    render(<HotkeySettings host={fake.host} settings={fake.settings} />);

    await screen.findByText("Needs Accessibility access");
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();

    status = "granted";
    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });

    await screen.findByText("Granted");
    const restartBtn = await screen.findByRole("button", {
      name: "Restart Spark",
    });
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(calls(fake, "system.restart")).toEqual([{}]);
    });
  });

  it("never polls Accessibility status on Windows", () => {
    const fake = mount({ os: "windows" });
    expect(calls(fake, "system.accessibility_status")).toHaveLength(0);
    expect(screen.queryByText("Needs Accessibility access")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();
  });
});

describe("AUDIT-25: lifted status and tab-switch persistence", () => {
  it("displays a lifted startup hotkeyStatus conflict immediately on mount", async () => {
    const fake = makeShellFake([]);
    fake.settings = { ...defaultSettings(), hotkeys: [QUICK] };
    render(
      <HotkeySettings
        host={fake.host}
        settings={fake.settings}
        hotkeyStatus={{
          bindings: [QUICK],
          conflicts: [{ binding: "F2", reason: "held at startup" }],
        }}
      />,
    );
    expect(
      screen.getByText("F2 is taken by another app or by Windows."),
    ).toBeTruthy();
    expect(screen.getByText("Not registered")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(recorder());
    });
  });

  it("displays lifted hotkeyHeard state immediately on mount", () => {
    const fake = makeShellFake([]);
    fake.settings = { ...defaultSettings(), hotkeys: [QUICK] };
    render(
      <HotkeySettings host={fake.host} settings={fake.settings} hotkeyHeard />,
    );
    expect(screen.getByText("Heard it")).toBeTruthy();
  });

  it("notifies parent on rebind and syncs newer host settings across tab switches without reverting", async () => {
    const fake = makeShellFake([]);
    const staleSettings = { ...defaultSettings(), rev: 3, hotkeys: [QUICK] };
    fake.settings = structuredClone(staleSettings);
    const onBindingsChanged = vi.fn();
    fake.on("hotkey.rebind", (r: { bindings: HotkeyBinding[] }) => {
      fake.settings = {
        ...fake.settings,
        rev: fake.settings.rev + 1,
        hotkeys: r.bindings,
      };
      return { bindings: r.bindings };
    });

    const { unmount } = render(
      <HotkeySettings
        host={fake.host}
        settings={staleSettings}
        onBindingsChanged={onBindingsChanged}
      />,
    );
    await act(async () => {
      record("F9");
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(recorder().textContent).toBe("F9");
    });
    expect(onBindingsChanged).toHaveBeenCalledWith([{ ...QUICK, keys: "F9" }]);

    // Simulate switching away and back while the parent still holds the stale settings snapshot.
    unmount();
    render(
      <HotkeySettings
        host={fake.host}
        settings={staleSettings}
        onBindingsChanged={onBindingsChanged}
      />,
    );
    await waitFor(() => {
      expect(recorder().textContent).toBe("F9");
    });
  });

  it("renders Super consistently as Win on Windows in keycaps and conflict banner", async () => {
    const fake = makeShellFake([]);
    fake.settings = {
      ...defaultSettings(),
      hotkeys: [{ ...QUICK, keys: "Super+K" }],
    };
    fake.on("hotkey.rebind", () => {
      throw new CommandError({ class: "hotkey_taken", binding: "Super+Space" });
    });
    render(<HotkeySettings host={fake.host} settings={fake.settings} />);
    expect(
      [...recorder().querySelectorAll("kbd")].map((k) => k.textContent),
    ).toEqual(["Win", "K"]);
    await act(async () => {
      const r = recorder();
      fireEvent.keyDown(r, { key: "Enter", code: "Enter" });
      fireEvent.keyDown(r, { key: " ", code: "Space", metaKey: true });
      await Promise.resolve();
    });
    expect(
      await screen.findByText(
        "Win Space is taken by another app or by Windows.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain(
      "Your shortcut is still Win K.",
    );
  });
});

describe("the Open Spark shortcut", () => {
  it("is off until you choose a key", async () => {
    const fake = mount();
    expect(within(openSection()).getByText("Off.")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: `Use ${displayChord("Ctrl+F2", PLATFORM)}`,
      }),
    );
    await waitFor(() => {
      expect(calls(fake, "hotkey.rebind")).toHaveLength(1);
    });
    expect(
      (calls(fake, "hotkey.rebind")[0] as { bindings: HotkeyBinding[] })
        .bindings,
    ).toEqual([QUICK, OPEN]);
  });

  it("Turn off removes only the Open Spark binding", async () => {
    const fake = mount({ hotkeys: [QUICK, OPEN] });
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => {
      expect(calls(fake, "hotkey.rebind")).toHaveLength(1);
    });
    expect(
      (calls(fake, "hotkey.rebind")[0] as { bindings: HotkeyBinding[] })
        .bindings,
    ).toEqual([QUICK]);
  });

  it("refuses the New capture key for Open Spark", async () => {
    const fake = mount();
    act(() => {
      record("F2", {}, openRecorder());
    });
    expect(
      await within(openSection()).findByText(
        "F2 is already your New capture shortcut.",
      ),
    ).toBeTruthy();
    expect(calls(fake, "hotkey.rebind")).toHaveLength(0);
  });

  it("hears Open Spark", () => {
    const fake = mount({ hotkeys: [QUICK, OPEN] });
    expect(within(openSection()).queryByText("Heard it")).toBeNull();
    act(() => {
      fake.emitMainToggled(true);
    });
    expect(within(openSection()).getByText("Heard it")).toBeTruthy();
  });
});
