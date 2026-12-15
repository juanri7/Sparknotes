// @vitest-environment jsdom
/**
 * The GIF's timeline and encoder. The painting itself (canvas, getAnimations)
 * needs a real browser and is checked in the app.
 */
import { describe, expect, it, vi } from "vitest";
import { nearestColorIndex } from "gifenc";
import { GIF_TIMELINE, encodeGif, hiddenHost, toPalette } from "./murGif.js";

// The real lookup, counted.
vi.mock("gifenc", async (real) => {
  const gifenc = await real<typeof import("gifenc")>();
  return { ...gifenc, nearestColorIndex: vi.fn(gifenc.nearestColorIndex) };
});

describe("GIF_TIMELINE", () => {
  it("rests for 14 frames with a blink, then hops for 10", () => {
    expect(GIF_TIMELINE).toHaveLength(24);
    expect(GIF_TIMELINE.filter((f) => f.state === "idle")).toHaveLength(14);
    // The blink closes at 97% of its 6000 ms cycle: a rest frame sits on it.
    expect(GIF_TIMELINE.some((f) => f.state === "idle" && f.at === 5820)).toBe(
      true,
    );
    expect(
      GIF_TIMELINE.filter((f) => f.state === "happy").map((f) => f.at),
    ).toEqual([0, 80, 160, 240, 320, 400, 480, 560, 640, 720]);
  });
});

describe("encodeGif", () => {
  it("encodes a looping GIF89a of the frames' size", () => {
    const f = {
      data: new Uint8ClampedArray(240 * 240 * 4).fill(255),
      width: 240,
      height: 240,
    };
    const b = encodeGif([f, f], 80);
    expect(new TextDecoder().decode(b.slice(0, 6))).toBe("GIF89a");
    expect(new DataView(b.buffer, b.byteOffset).getUint16(6, true)).toBe(240);
    expect(new TextDecoder().decode(b)).toContain("NETSCAPE2.0");
    expect(b.at(-1)).toBe(0x3b);
  });
});

describe("toPalette", () => {
  it("maps each colour to its own nearest entry, so a near-white tint seen first doesn't turn white lavender", () => {
    const palette = [
      [248, 248, 255],
      [255, 255, 255],
    ];
    const data = Uint8Array.from([248, 248, 255, 255, 255, 255, 255, 255]);
    expect([...toPalette(data, palette)]).toEqual([0, 1]);
  });
});

describe("encodeGif's colour lookup", () => {
  it("looks each colour up once for the whole GIF, not once per frame", () => {
    // Three colours, the same in every frame (Mur moves; the card doesn't).
    const data = Uint8ClampedArray.from([
      255, 255, 255, 255, 10, 10, 10, 255, 147, 51, 234, 255, 255, 255, 255,
      255,
    ]);
    const frame = { data, width: 2, height: 2 };
    vi.mocked(nearestColorIndex).mockClear();
    encodeGif([frame, frame, frame, frame], 80);
    expect(nearestColorIndex).toHaveBeenCalledTimes(3);
  });
});

describe("hiddenHost", () => {
  it("is off-screen and pinned to the light theme, so the GIF ignores the app's theme", () => {
    const host = hiddenHost();
    expect(host.dataset["theme"]).toBe("light");
    expect(host.style.left).toBe("-10000px");
  });
});
