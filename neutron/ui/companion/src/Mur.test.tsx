// @vitest-environment jsdom
/**
 * Mur: every state renders, the pose swap crossfades, and reduced motion (the
 * OS setting or the in-app override) leaves only the final pose.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Mur, murStates } from "./index.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.motion;
});

/** Pretend the OS asks for reduced motion (or not). */
function osReduces(reduce: boolean): void {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: reduce && media.includes("reduce"),
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

const windowFocused = (on: boolean): void => {
  vi.spyOn(document, "hasFocus").mockReturnValue(on);
};

function mur(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".mur");
  if (!el) throw new Error("Mur did not render");
  return el;
}

describe("Mur", () => {
  it("renders every state as a decorative SVG at the given size", () => {
    const art = new Set<string>();
    for (const state of murStates) {
      const { container, unmount } = render(<Mur state={state} size={72} />);
      const el = mur(container);
      expect(el.getAttribute("aria-hidden")).toBe("true");
      expect(el.dataset.state).toBe(state);
      expect(el.style.width).toBe("72px");
      expect(el.style.height).toBe("72px");
      const svg = el.querySelector("svg");
      expect(svg?.getAttribute("focusable")).toBe("false");
      expect(el.querySelectorAll("svg")).toHaveLength(
        state === "celebrate" ? 2 : 1,
      );
      art.add(el.innerHTML.replace(/id="[^"]*"|url\(#[^)]*\)/g, ""));
      unmount();
    }
    expect(art.size).toBe(murStates.length);
  });

  it("gives every instance its own gradient and clip ids", () => {
    const { container } = render(
      <>
        <Mur state="idle" />
        <Mur state="idle" />
      </>,
    );
    const ids = [...container.querySelectorAll("[id]")].map((e) => e.id);
    expect(ids.length).toBeGreaterThan(8);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("fades the new pose in over the old one, then drops the old one", async () => {
    osReduces(false);
    const { container, rerender } = render(<Mur state="idle" />);
    expect(container.querySelectorAll(".mur-layer")).toHaveLength(1);
    rerender(<Mur state="happy" />);
    expect(mur(container).dataset.state).toBe("happy");
    expect(container.querySelectorAll(".mur-layer")).toHaveLength(2);
    expect(container.querySelectorAll(".mur-layer-in")).toHaveLength(1);
    await waitFor(() => {
      expect(container.querySelectorAll(".mur-layer")).toHaveLength(1);
    });
  });

  it("keeps the ledge clip on while peek hands over to the next pose", async () => {
    const { container, rerender } = render(<Mur state="peek" />);
    expect(mur(container).hasAttribute("data-ledge")).toBe(true);
    rerender(<Mur state="attentive" />);
    expect(mur(container).hasAttribute("data-ledge")).toBe(true);
    await waitFor(() => {
      expect(mur(container).hasAttribute("data-ledge")).toBe(false);
    });
  });

  it("loops only while the window is visible and focused", () => {
    osReduces(false);
    windowFocused(false);
    const { container } = render(<Mur state="idle" />);
    expect(mur(container).dataset.motion).toBe("full");
    expect(mur(container).hasAttribute("data-loops")).toBe(false);
    windowFocused(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mur(container).hasAttribute("data-loops")).toBe(true);
  });

  it("shows only the final pose when the OS asks for reduced motion", () => {
    osReduces(true);
    windowFocused(true);
    const { container } = render(<Mur state="celebrate" />);
    const el = mur(container);
    expect(el.dataset.motion).toBe("reduced");
    expect(el.hasAttribute("data-loops")).toBe(false);
    expect(el.style.getPropertyValue("--mur-fade")).toBe("80ms");
  });

  it("treats the in-app data-motion override the same, live", async () => {
    osReduces(false);
    windowFocused(true);
    const { container } = render(<Mur state="idle" />);
    expect(mur(container).dataset.motion).toBe("full");
    expect(mur(container).hasAttribute("data-loops")).toBe(true);
    document.documentElement.dataset.motion = "reduced";
    await waitFor(() => {
      expect(mur(container).dataset.motion).toBe("reduced");
    });
    expect(mur(container).hasAttribute("data-loops")).toBe(false);
    delete document.documentElement.dataset.motion;
    await waitFor(() => {
      expect(mur(container).dataset.motion).toBe("full");
    });
  });
});
