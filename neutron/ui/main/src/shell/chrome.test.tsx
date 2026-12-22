// @vitest-environment jsdom
/** The frame pieces: rail, footer, toast, banner and keycap text. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  Banner,
  Footer,
  Rail,
  TOAST_ACTION_MS,
  TOAST_MS,
  Toast,
  hotkeyLabel,
  keyLabel,
  type ToastState,
} from "./chrome.js";
import { PLATFORM } from "./testHost.js";

afterEach(cleanup);

const MAC = {
  ...PLATFORM,
  os: "macos" as const,
  modGlyphs: { mod: "⌘", alt: "⌥", shift: "⇧" },
};

describe("keycap text", () => {
  it("swaps the modifier glyph through the platform object", () => {
    expect(keyLabel("Mod+0", PLATFORM)).toBe("Ctrl 0");
    expect(keyLabel("Mod+0", MAC)).toBe("⌘0");
    expect(keyLabel("Mod+Shift+E", PLATFORM)).toBe("Ctrl Shift E");
    expect(keyLabel("Mod+Shift+E", MAC)).toBe("⌘⇧E");
    expect(keyLabel("Mod+,", PLATFORM)).toBe("Ctrl ,");
  });
  it("leaves plain keys alone", () => {
    expect(keyLabel("Esc", PLATFORM)).toBe("Esc");
    expect(keyLabel("/", MAC)).toBe("/");
  });
  it("shows a saved hotkey with the platform's own modifier", () => {
    expect(hotkeyLabel("F2", PLATFORM)).toBe("F2");
    expect(hotkeyLabel("Ctrl+Shift+K", PLATFORM)).toBe("Ctrl Shift K");
    expect(hotkeyLabel("Cmd+F2", MAC)).toBe("⌘ F2");
  });
});

describe("rail", () => {
  it("has Mur's Companion, the two destinations and Settings, with one current", () => {
    const go = vi.fn();
    render(<Rail active="actions" onGo={go} />);
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(
      Array.from(nav.querySelectorAll("button")).map((b) => b.textContent),
    ).toEqual(["", "Inbox", "Actions", "Settings"]);
    expect(screen.getByRole("button", { name: "Companion" })).toBeTruthy();
    expect(
      Array.from(nav.querySelectorAll("[aria-current]")).map(
        (b) => b.textContent,
      ),
    ).toEqual(["Actions"]);
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(go).toHaveBeenCalledWith("settings");
    fireEvent.click(screen.getByRole("button", { name: "Companion" }));
    expect(go).toHaveBeenCalledWith("companion");
  });
});

describe("footer", () => {
  it("shows the counter, the hints and the storage line", () => {
    render(
      <Footer
        counter="2 / 142"
        hints={[
          { keys: ["↑↓"], label: "Move" },
          { keys: ["G", "A"], label: "Actions" },
        ]}
      />,
    );
    const text = document.querySelector(".shell-footer")?.textContent;
    expect(text).toContain("2 / 142");
    expect(text).toContain("Move");
    expect(text).toContain("Stored on this computer");
    // A chord is two keycaps.
    expect(
      document.querySelectorAll(".shell-hint")[1]?.querySelectorAll("kbd"),
    ).toHaveLength(2);
  });
  it("leaves the counter out when there is no set to count", () => {
    render(<Footer counter="" hints={[]} />);
    expect(document.querySelector(".shell-footer-counter")).toBeNull();
  });
});

describe("toast", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const toast = (over: Partial<ToastState> = {}): ToastState => ({
    id: 1,
    text: "Couldn't save that setting.",
    ...over,
  });

  it("goes after 6 seconds, politely announced", () => {
    const onDismiss = vi.fn();
    render(<Toast toast={toast()} onDismiss={onDismiss} />);
    expect(screen.getByRole("status").textContent).toContain("Couldn't save");
    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("holds while hovered or focused, then runs out the full time", () => {
    const onDismiss = vi.fn();
    render(<Toast toast={toast()} onDismiss={onDismiss} />);
    const el = screen.getByRole("status");
    fireEvent.mouseEnter(el);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS * 3);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.mouseLeave(el);
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("a message with Undo leaves after 8 s", () => {
    const onDismiss = vi.fn();
    render(
      <Toast
        toast={toast({
          text: "Deleted X.",
          action: { label: "Undo", run: vi.fn() },
        })}
        onDismiss={onDismiss}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(TOAST_ACTION_MS - 1);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("a message with Undo stays while hovered, and Undo dismisses it", () => {
    const onDismiss = vi.fn();
    const run = vi.fn();
    render(
      <Toast
        toast={toast({ text: "Deleted X.", action: { label: "Undo", run } })}
        onDismiss={onDismiss}
      />,
    );
    fireEvent.mouseEnter(screen.getByRole("status"));
    act(() => {
      vi.advanceTimersByTime(TOAST_ACTION_MS * 5);
    });
    expect(onDismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("renders nothing without a toast", () => {
    render(<Toast toast={null} onDismiss={() => {}} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("does not reset the 6-second dismiss timer when onDismiss changes identity across re-renders (AUDIT-25)", () => {
    const first = vi.fn();
    const second = vi.fn();
    const current = toast();
    const { rerender } = render(<Toast toast={current} onDismiss={first} />);

    act(() => {
      vi.advanceTimersByTime(TOAST_MS - 1_000);
    });
    expect(first).not.toHaveBeenCalled();

    // Parent re-renders with a fresh inline onDismiss callback: timer must NOT reset.
    rerender(<Toast toast={current} onDismiss={second} />);

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("banner", () => {
  it("names what happened, one next step, and hides the raw error behind Details", () => {
    const run = vi.fn();
    render(
      <Banner
        alert
        label="Couldn't save."
        cause="Your text is still here."
        detail="[io_failed] disk full"
        action={{ label: "Retry", run }}
      />,
    );
    const banner = screen.getByRole("alert");
    expect(banner.textContent).toContain("Couldn't save.");
    expect(banner.textContent).toContain("Your text is still here.");
    expect(screen.getByText("Details")).toBeTruthy();
    expect(screen.getByText("[io_failed] disk full")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("is a polite status unless it is an alert, and Details is optional", () => {
    render(
      <Banner
        label="Out of date."
        cause="Reload."
        action={{ label: "Retry", run: () => {} }}
      />,
    );
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.queryByText("Details")).toBeNull();
  });
});
