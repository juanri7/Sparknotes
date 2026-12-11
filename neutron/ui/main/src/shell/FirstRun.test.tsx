// @vitest-environment jsdom
/**
 * First run in the Gallery frame (S16 fresh welcome, S17 Mac hotkey help) on
 * the fake host: the screens, what each one asks of the host and what it must
 * not, and the live hotkey check that trusts only the real hotkey (H19).
 * Stable has no carry-over (S15).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type {
  AccessibilityStatus,
  HotkeyBinding,
  PlatformInfo,
} from "@neutron/contracts";
import { MainRootV2 } from "./MainRootV2.js";
import {
  PLATFORM,
  freshSettings,
  makeShellFake,
  type ShellFake,
} from "./testHost.js";
// "Enjoy Spark!" imports the sweep on demand. Load it here, so the first
// test to finish onboarding doesn't wait on a cold transform past
// findByText's one second when the whole suite is running.
import "./vendor/liquid-glass/glass-sweep";

const MAC: PlatformInfo = {
  os: "macos",
  arch: "aarch64",
  appVersion: "0.0.0",
  modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
  trayName: "menu bar",
  credentialStoreName: "Keychain",
  windowControlsSide: "left",
  hasMacHotkeyOnboarding: true,
};

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  cleanup();
  for (const attr of [
    "data-text-step",
    "data-density",
    "data-theme",
    "data-skin",
    "data-motion",
  ]) {
    document.documentElement.removeAttribute(attr);
  }
});

/** A fresh install. */
function freshInstall(): ShellFake {
  const fake = makeShellFake([], freshSettings());
  fake.on("autostart.status", () => ({ enabled: false }));
  fake.on("autostart.set", (r: { enabled: boolean }) => ({
    enabled: r.enabled,
  }));
  return fake;
}

function mount(fake: ShellFake) {
  render(<MainRootV2 host={fake.host} />);
}

const heading = (name: string | RegExp) =>
  screen.findByRole("heading", { level: 1, name });
/** A button by its words; the primary ones end in an Enter keycap that is part of their name. */
const button = (name: string | RegExp) =>
  screen.getByRole("button", {
    name:
      typeof name === "string"
        ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( ↵)?$`)
        : name,
  });
const stamped = (fake: ShellFake, key: string) =>
  fake.of("settings.update").some((r) => key in (r as { patch: object }).patch);

describe("no S21 in stable: the companion is Mur", () => {
  it("a first launch with no companion picked goes straight to the welcome", async () => {
    const fake = freshInstall();
    delete fake.settings.companion;
    mount(fake);
    await heading("Welcome to Spark.");
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(
      fake
        .of("settings.update")
        .filter((r) => "companion" in (r as { patch: object }).patch),
    ).toEqual([]);
  });
});

describe("S16: the fresh welcome", () => {
  it("opens on the welcome and walks the four screens", async () => {
    const fake = freshInstall();
    mount(fake);
    await heading("Welcome to Spark.");
    // The tray explainer names the real location for this OS.
    expect(screen.getByText(/lives in your notification area/)).toBeTruthy();
    expect(screen.getByText("1 / 4")).toBeTruthy();
    fireEvent.click(button("Continue"));

    // Launch at login is off until chosen, and reflects the OS.
    await heading("Start Spark at login?");
    const toggle = await screen.findByRole<HTMLInputElement>("switch", {
      name: "Launch at login",
    });
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(fake.of("autostart.set")).toEqual([{ enabled: true }]);
    });
    await waitFor(() => {
      expect(screen.getByRole<HTMLInputElement>("switch").checked).toBe(true);
    });
    expect(screen.getByText("2 / 4")).toBeTruthy();
    fireEvent.click(button("Continue"));

    await heading(/to try it\./);
    fireEvent.click(button("Skip for now"));
    await heading("Want a key that opens Spark?");
    fireEvent.click(button("Skip"));

    await heading("You're all set!");
    expect(
      screen.getByText(
        "Thanks for setting up Spark. Your next thought is one F2 away...",
      ),
    ).toBeTruthy();
    expect(stamped(fake, "onboardingCompletedAt")).toBe(false);
    fireEvent.click(button("Enjoy Spark!"));
    await screen.findByText("Nothing here yet.");
    expect(stamped(fake, "onboardingCompletedAt")).toBe(true);
  });

  it("first run pins Open Spark while it is up, so the key never hides it", async () => {
    const fake = freshInstall();
    mount(fake);
    await heading("Welcome to Spark.");
    await waitFor(() => {
      expect(fake.of("main.pin")).toEqual([{ pinned: true }]);
    });
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
    fireEvent.click(button("Skip for now"));
    await heading("Want a key that opens Spark?");
    fireEvent.click(button("Skip"));
    await heading("You're all set!");
    fireEvent.click(button("Enjoy Spark!"));
    await screen.findByText("Nothing here yet.");
    await waitFor(() => {
      expect(fake.of("main.pin")).toEqual([
        { pinned: true },
        { pinned: false },
      ]);
    });
  });

  it("the finale names the capture key the user bound, and finishes once", async () => {
    const fake = makeShellFake([], {
      ...freshSettings(),
      hotkeys: [{ id: "capture", action: "capture.quick", keys: "F5" }],
    });
    mount(fake);
    await heading("Welcome to Spark.");
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
    fireEvent.click(button("Skip for now"));
    await heading("Want a key that opens Spark?");
    fireEvent.click(button("Skip"));
    await heading("You're all set!");
    expect(
      screen.getByText(
        "Thanks for setting up Spark. Your next thought is one F5 away...",
      ),
    ).toBeTruthy();
    const enjoy = button("Enjoy Spark!");
    fireEvent.click(enjoy);
    fireEvent.click(enjoy);
    await screen.findByText("Nothing here yet.");
    expect(
      fake
        .of("settings.update")
        .filter(
          (r) => "onboardingCompletedAt" in (r as { patch: object }).patch,
        ),
    ).toHaveLength(1);
  });
});

describe("changing the key, and the optional Open Spark key", () => {
  type Rebind = { bindings: HotkeyBinding[] };
  /** A fresh install on the hotkey screen, with `hotkey.rebind` echoing. */
  async function toFreshHotkey(): Promise<ShellFake> {
    const fake = freshInstall();
    fake.on("hotkey.rebind", (r: Rebind) => ({ bindings: r.bindings }));
    mount(fake);
    await heading("Welcome to Spark.");
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
    return fake;
  }

  it("changing the capture key from the help panel restarts the test", async () => {
    const fake = await toFreshHotkey();
    fireEvent.click(button("It's not working"));
    const recorder = screen.getByRole("button", {
      name: "Choose a different key",
    });
    fireEvent.keyDown(recorder, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(recorder, {
      key: "K",
      code: "KeyK",
      ctrlKey: true,
      shiftKey: true,
    });
    await waitFor(() => {
      expect(fake.of("hotkey.rebind")).toHaveLength(1);
    });
    const sent = (fake.of("hotkey.rebind")[0] as Rebind).bindings;
    expect(sent.find((b) => b.action === "capture.quick")?.keys).toBe(
      "Ctrl+Shift+K",
    );
    await heading(/Ctrl Shift K/);
    expect(screen.getByText(/Waiting to hear Ctrl Shift K/)).toBeTruthy();
  });

  it("the Open Spark step is optional", async () => {
    const fake = await toFreshHotkey();
    fireEvent.click(button("Skip for now"));
    await heading("Want a key that opens Spark?");
    expect(screen.getByText("4 / 4")).toBeTruthy();
    fireEvent.click(button("Skip"));
    await heading("You're all set!");
    expect(fake.of("hotkey.rebind")).toHaveLength(0);
  });

  it("Use the suggested key binds Open Spark and hears it", async () => {
    const fake = await toFreshHotkey();
    fireEvent.click(button("Skip for now"));
    await heading("Want a key that opens Spark?");
    fireEvent.click(button("Use Ctrl F2"));
    await waitFor(() => {
      expect(fake.of("hotkey.rebind")).toHaveLength(1);
    });
    expect((fake.of("hotkey.rebind")[0] as Rebind).bindings).toContainEqual({
      id: "open",
      action: "app.toggle",
      keys: "Ctrl+F2",
    });
    await screen.findByText(/Press Ctrl F2 to try it\./);
    act(() => {
      fake.emitMainToggled(false);
    });
    await screen.findByText("Got it, Ctrl F2 works.");
    fireEvent.click(button("Continue"));
    await heading("You're all set!");
  });
});

describe("the live hotkey check (H19)", () => {
  /** On the hotkey screen, through the welcome and launch at login. */
  async function toHotkeyScreen(fake: ShellFake) {
    mount(fake);
    await heading("Welcome to Spark.");
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
  }

  it("claims nothing until the real hotkey is heard, then continues to the notes", async () => {
    const fake = freshInstall();
    await toHotkeyScreen(fake);
    const continueBtn = button("Continue");
    expect(continueBtn.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/Waiting to hear F2/)).toBeTruthy();

    // AUDIT-35: never focus disabled Continue and don't advertise [↵] Continue while disabled.
    expect(document.activeElement).not.toBe(continueBtn);
    expect(document.activeElement).toBe(button("It's not working"));
    expect(continueBtn.textContent).toBe("Continue");
    const footer = document.querySelector("footer.shell-footer");
    expect(footer?.textContent).not.toContain("Continue");

    // The tray and the main window summon the same window; neither is the hotkey.
    fake.emitSummoned("tray");
    fake.emitSummoned("main");
    expect(button("Continue").hasAttribute("disabled")).toBe(true);

    fake.emitSummoned("hotkey");
    await heading("Got it, F2 works.");
    const enabledContinue = button("Continue");
    expect(enabledContinue.hasAttribute("disabled")).toBe(false);
    // Once enabled, Continue takes focus and advertises the Enter hint.
    await waitFor(() => {
      expect(document.activeElement).toBe(enabledContinue);
    });
    expect(enabledContinue.textContent).toContain("↵");
    expect(footer?.textContent).toContain("Continue");
    fireEvent.click(enabledContinue);
    await heading("Want a key that opens Spark?");
    fireEvent.click(button("Skip"));

    await heading("You're all set!");
    fireEvent.click(button("Enjoy Spark!"));
    await screen.findByText("Nothing here yet.");
    await waitFor(() => {
      expect(stamped(fake, "onboardingCompletedAt")).toBe(true);
    });
  });

  it("on Windows 'It's not working' points at a different shortcut, not at Mac settings", async () => {
    const fake = freshInstall();
    await toHotkeyScreen(fake);
    fireEvent.click(button("It's not working"));
    expect(screen.getByText(/Another app may be holding F2/)).toBeTruthy();
    expect(screen.queryByText(/fn key/)).toBeNull();
    fireEvent.click(button("Use a different shortcut"));
    await waitFor(() => {
      expect(
        screen
          .getByRole("tab", { name: "Shortcuts" })
          .getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(fake.of("system.open_settings")).toHaveLength(0);
  });
});

describe("S17: macOS hotkey help", () => {
  async function macHotkeyScreen() {
    const fake = freshInstall();
    (fake.host as { platform: PlatformInfo }).platform = MAC;
    mount(fake);
    await heading("Welcome to Spark.");
    // The explainer names this OS's tray location.
    expect(screen.getByText(/lives in your menu bar/)).toBeTruthy();
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
    return fake;
  }

  it("explains fn, opens the exact panes, and confirms only when it hears F2", async () => {
    const fake = await macHotkeyScreen();
    fake.on("system.open_settings", () => ({ opened: true }));
    expect(screen.queryByText(/fn key/)).toBeNull();
    fireEvent.click(button("It's not working"));

    expect(screen.getByText(/F2 needs the fn key/)).toBeTruthy();
    fireEvent.click(button("Open Keyboard Settings"));
    expect(
      screen.getByText(/needs Accessibility access to hear F2/),
    ).toBeTruthy();
    fireEvent.click(button("Open Accessibility Settings"));
    await waitFor(() => {
      expect(fake.of("system.open_settings")).toEqual([
        { pane: "keyboard" },
        { pane: "accessibility" },
      ]);
    });

    fake.emitSummoned("hotkey");
    await heading("Got it, F2 works.");
    // The help goes away once it is no longer needed.
    expect(screen.queryByText(/fn key/)).toBeNull();
  });

  it("'Use a different shortcut' jumps to the recorder in Settings", async () => {
    const fake = await macHotkeyScreen();
    fireEvent.click(button("It's not working"));
    fireEvent.click(button("Use a different shortcut"));
    await waitFor(() => {
      expect(
        screen
          .getByRole("tab", { name: "Shortcuts" })
          .getAttribute("aria-selected"),
      ).toBe("true");
    });
    expect(stamped(fake, "onboardingCompletedAt")).toBe(true);
  });

  function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: state,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }

  async function macHotkeyWithStatus(initialStatus: AccessibilityStatus) {
    let current: AccessibilityStatus = initialStatus;
    const fake = freshInstall();
    (fake.host as { platform: PlatformInfo }).platform = MAC;
    fake.on("system.accessibility_status", () => ({ status: current }));
    fake.on("system.open_settings", () => ({ opened: true }));
    fake.on("system.restart", () => ({ restarted: true }));
    const view = render(<MainRootV2 host={fake.host} />);
    await heading("Welcome to Spark.");
    // No accessibility polling before reaching the hotkey step.
    expect(fake.of("system.accessibility_status")).toHaveLength(0);
    fireEvent.click(button("Continue"));
    await heading("Start Spark at login?");
    expect(fake.of("system.accessibility_status")).toHaveLength(0);
    fireEvent.click(button("Continue"));
    await heading(/to try it\./);
    return {
      fake,
      view,
      setStatus: (next: AccessibilityStatus) => {
        current = next;
      },
    };
  }

  it("shows inline denied status and Open Accessibility Settings without expanding help, then surfaces Restart Spark on denied -> granted", async () => {
    const { fake, setStatus } = await macHotkeyWithStatus("denied");

    // Inline status & direct button appear without clicking "It's not working".
    await screen.findByText("Needs Accessibility access");
    expect(screen.queryByText(/fn key/)).toBeNull();
    const openBtn = button("Open Accessibility Settings");
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(fake.of("system.open_settings")).toEqual([
        { pane: "accessibility" },
      ]);
    });
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();

    // Flip permission to granted and trigger the 1500 ms poll via focus return.
    setStatus("granted");
    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });

    await screen.findByText("Granted");
    expect(button("Restart Spark")).toBeTruthy();
  });

  it("polls every 1500 ms while visible and pauses immediately on visibility hidden and window blur", async () => {
    vi.useFakeTimers();
    let status: AccessibilityStatus = "denied";
    const fake = freshInstall();
    (fake.host as { platform: PlatformInfo }).platform = MAC;
    fake.on("system.accessibility_status", () => ({ status }));
    const { unmount } = render(<MainRootV2 host={fake.host} />);

    // Advance microtasks through welcome -> startup -> hotkey.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const initialPolls = fake.of("system.accessibility_status").length;
    expect(initialPolls).toBe(1);

    // One 1500 ms interval triggers one additional poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      initialPolls + 1,
    );

    // Hidden document stops polling immediately (zero idle polling).
    act(() => {
      setVisibility("hidden");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      initialPolls + 1,
    );

    // Visible again resumes immediately with a poll + 1500 ms cadence.
    status = "granted";
    act(() => {
      setVisibility("visible");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      initialPolls + 2,
    );
    expect(screen.getByText("Granted")).toBeTruthy();
    expect(button("Restart Spark")).toBeTruthy();

    // Window blur pauses polling immediately; focus resumes it.
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      initialPolls + 2,
    );

    // Unmount stops polling cleanly.
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      initialPolls + 2,
    );
  });

  it("stops polling immediately once F2 is heard and hides Accessibility/Restart UI", async () => {
    vi.useFakeTimers();
    let status: AccessibilityStatus = "denied";
    const fake = freshInstall();
    (fake.host as { platform: PlatformInfo }).platform = MAC;
    fake.on("system.accessibility_status", () => ({ status }));
    render(<MainRootV2 host={fake.host} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    status = "granted";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(button("Restart Spark")).toBeTruthy();
    const pollsBeforeHeard = fake.of("system.accessibility_status").length;

    act(() => {
      fake.emitSummoned("hotkey");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Got it, F2 works.",
    );
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();
    expect(screen.queryByText("Granted")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(
      pollsBeforeHeard,
    );
  });

  it("surfaces Restart Spark when status is granted after returning from Accessibility Settings without hearing F2", async () => {
    const { fake } = await macHotkeyWithStatus("granted");
    await screen.findByText("Granted");
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();

    fireEvent.click(button("It's not working"));
    fireEvent.click(button("Open Accessibility Settings"));
    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });

    await screen.findByRole("button", { name: "Restart Spark" });
    expect(fake.of("system.open_settings")).toEqual([
      { pane: "accessibility" },
    ]);
  });

  it("flushes onboarding state, calls system.restart, and resumes cleanly on the hotkey check after relaunch", async () => {
    const { fake, setStatus, view } = await macHotkeyWithStatus("denied");
    await screen.findByText("Needs Accessibility access");

    setStatus("granted");
    act(() => {
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new Event("focus"));
    });
    const restartBtn = await screen.findByRole("button", {
      name: "Restart Spark",
    });

    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(fake.of("system.restart")).toEqual([{}]);
    });
    // Onboarding is still incomplete, so relaunch returns here.
    expect(stamped(fake, "onboardingCompletedAt")).toBe(false);

    // Simulate process relaunch with the persisted settings & resume marker.
    view.unmount();
    render(<MainRootV2 host={fake.host} />);
    await heading(/to try it\./);
    expect(screen.queryByText("Welcome to Spark.")).toBeNull();
  });

  it("non-macOS never polls Accessibility status or renders Accessibility/Restart UI", async () => {
    vi.useFakeTimers();
    const fake = freshInstall();
    render(<MainRootV2 host={fake.host} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });

    expect(fake.of("system.accessibility_status")).toHaveLength(0);
    expect(screen.queryByText("Needs Accessibility access")).toBeNull();
    expect(screen.queryByText("Granted")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open Accessibility Settings" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();
  });

  it("stops polling immediately if the host reports not_applicable", async () => {
    vi.useFakeTimers();
    const fake = freshInstall();
    (fake.host as { platform: PlatformInfo }).platform = MAC;
    fake.on("system.accessibility_status", () => ({
      status: "not_applicable",
    }));
    render(<MainRootV2 host={fake.host} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(button("Continue"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(fake.of("system.accessibility_status")).toHaveLength(1);
    expect(screen.queryByText("Needs Accessibility access")).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart Spark" })).toBeNull();
  });
});

describe("the gate", () => {
  it("shows nothing once onboarding is stamped", async () => {
    const fake = makeShellFake([]);
    mount(fake);
    await screen.findByText("Nothing here yet.");
    expect(screen.queryByText("Welcome to Spark.")).toBeNull();
  });

  it("a beta install that never carried over still just gets the welcome", async () => {
    const fake = freshInstall(); // no carryoverCompletedAt
    mount(fake);
    await heading("Welcome to Spark.");
    expect(
      fake.calls.filter((c) => c.command.startsWith("carryover.")),
    ).toEqual([]);
  });

  it("uses the platform's own tray words", async () => {
    const fake = freshInstall();
    expect(PLATFORM.trayName).toBe("notification area");
    mount(fake);
    await heading("Welcome to Spark.");
    expect(screen.getByText(/notification area/)).toBeTruthy();
  });
});
