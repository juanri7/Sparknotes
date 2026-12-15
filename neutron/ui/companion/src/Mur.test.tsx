// @vitest-environment jsdom
/**
 * Mur: every state renders, the pose swap crossfades, reduced motion (the
 * OS setting or the in-app override) leaves only the final pose, and the look
 * and medal show only where the size can carry them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { COLORS, Companion, Mur, murStates } from "./index.js";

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

  it('motion="full" animates even with reduced motion on and the window unfocused', () => {
    osReduces(true);
    windowFocused(false);
    const { container } = render(<Mur state="idle" motion="full" />);
    const el = mur(container);
    expect(el.dataset.motion).toBe("full");
    expect(el.hasAttribute("data-loops")).toBe(true);
  });

  it("keeps today's behaviour by default", () => {
    osReduces(true);
    windowFocused(false);
    const { container } = render(<Mur state="idle" />);
    expect(mur(container).dataset.motion).toBe("reduced");
    expect(mur(container).hasAttribute("data-loops")).toBe(false);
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

  const items = (el: HTMLElement): string[] =>
    [...el.querySelectorAll("[data-item]")]
      .map((e) => e.getAttribute("data-item") ?? "")
      .sort();

  it("worn pieces show only where the size can carry them", () => {
    const look = { head: "tomatoStem", face: "blush", bg: "crate" };
    const at = (size: number) => {
      const { container, unmount } = render(<Mur size={size} look={look} />);
      const worn = items(container);
      unmount();
      return worn;
    };
    expect(at(24)).toEqual([]);
    expect(at(40)).toEqual(["tomatoStem"]);
    expect(at(72)).toEqual(["blush", "tomatoStem"]);
    expect(at(190)).toEqual(["blush", "crate", "tomatoStem"]);
  });

  it("the medal shows from 72px, the pip at 40px", () => {
    const at = (size: number, prestige: number) => {
      const { container, unmount } = render(
        <Mur size={size} prestige={prestige} />,
      );
      const medal = container.querySelector('[data-medal="2"]');
      const got = {
        medal: container.querySelector("[data-medal]") !== null,
        numeral: medal?.querySelector("text")?.textContent,
        pip: container.querySelector("[data-pip]") !== null,
      };
      unmount();
      return got;
    };
    expect(at(72, 2)).toEqual({ medal: true, numeral: "II", pip: false });
    expect(at(40, 2)).toEqual({ medal: false, numeral: undefined, pip: true });
    expect(at(24, 2)).toEqual({ medal: false, numeral: undefined, pip: false });
    for (const size of [24, 40, 72, 190]) {
      expect(at(size, 0), String(size)).toEqual({
        medal: false,
        numeral: undefined,
        pip: false,
      });
    }
  });

  it("a picked colour repaints the body", () => {
    const body = (look?: { color: string }) => {
      const { container, unmount } = render(
        look ? <Mur look={look} /> : <Mur />,
      );
      const v = mur(container).style.getPropertyValue("--mur-body");
      unmount();
      return v;
    };
    expect(body({ color: "ocean" })).toBe(COLORS.ocean?.body);
    expect(body({ color: "red" })).toBe("");
    expect(body()).toBe("");
  });

  it("the picked mood is the resting face; reactions still play", () => {
    const look = { mood: "surprised" };
    const { container, rerender } = render(<Mur state="idle" look={look} />);
    expect(mur(container).dataset.mood).toBe("surprised");
    rerender(<Mur state="happy" look={look} />);
    expect(mur(container).dataset.state).toBe("happy");
    expect(mur(container).hasAttribute("data-mood")).toBe(false);
  });

  it("ids it doesn't know draw nothing", () => {
    const look = {
      head: "nope",
      color: "nope",
      mood: "nope",
      bg: "nope",
      eyes: "crate", // a known id in the wrong slot
      finish: "constructor",
    };
    const { container } = render(<Mur state="idle" size={190} look={look} />);
    const el = mur(container);
    expect(items(el)).toEqual([]);
    expect(el.style.getPropertyValue("--mur-body")).toBe("");
    expect(el.hasAttribute("data-mood")).toBe(false);
  });

  it("stages are gone", () => {
    const { container } = render(<Companion size={190} />);
    expect(mur(container).hasAttribute("data-stage")).toBe(false);
  });
});
