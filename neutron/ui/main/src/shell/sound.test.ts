/**
 * Actions' sounds: a click under the press, then a chime of two notes a major
 * third apart that walks up a pentatonic step for each done within 1.8 s.
 * Made with Web Audio; with no audio they are silent and never throw.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createActionSounds, streakStep } from "./sound.js";

interface FakeOsc {
  type: string;
  frequency: { value: number };
}

/** Just enough of an AudioContext to see what was played. */
function fakeContext() {
  const node = () => ({ connect: <T>(n: T) => n });
  const param = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  });
  const ctx = {
    currentTime: 0,
    sampleRate: 48_000,
    state: "running",
    destination: {},
    oscillators: [] as FakeOsc[],
    sources: 0,
    createOscillator() {
      const o = {
        ...node(),
        type: "sine",
        frequency: { value: 0 },
        start: vi.fn(),
        stop: vi.fn(),
      };
      ctx.oscillators.push(o);
      return o;
    },
    createGain: () => ({ ...node(), gain: param() }),
    createBiquadFilter: () => ({
      ...node(),
      type: "",
      frequency: { value: 0 },
      Q: { value: 0 },
    }),
    createBuffer: (_channels: number, length: number) => ({
      getChannelData: () => new Float32Array(length),
    }),
    createBufferSource: () => ({
      ...node(),
      buffer: null,
      start: () => {
        ctx.sources += 1;
      },
    }),
  };
  return ctx;
}

const asAudio = (c: ReturnType<typeof fakeContext>) =>
  c as unknown as AudioContext;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the streak", () => {
  it("steps up within 1.8 s, holds at the top, and starts over after a pause", () => {
    expect(streakStep(-Infinity, 0, 0)).toBe(0);
    expect(streakStep(0, 1000, 0)).toBe(1);
    expect(streakStep(0, 1000, 5)).toBe(5);
    expect(streakStep(0, 1800, 3)).toBe(0);
  });
});

describe("the sounds", () => {
  it("the chime is two triangle notes a major third apart, each with a quiet octave", () => {
    const ctx = fakeContext();
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    createActionSounds(() => asAudio(ctx)).chime();
    const played = ctx.oscillators.map((o) => [o.type, o.frequency.value]);
    expect(played.map(([t]) => t)).toEqual([
      "triangle",
      "sine",
      "triangle",
      "sine",
    ]);
    expect(played[0]?.[1]).toBeCloseTo(1046.5, 1);
    expect(played[2]?.[1]).toBeCloseTo(1046.5 * 2 ** (4 / 12), 0);
  });

  it("a second done within 1.8 s chimes a step higher", () => {
    const ctx = fakeContext();
    const now = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const sounds = createActionSounds(() => asAudio(ctx));
    sounds.chime();
    now.mockReturnValue(10_500);
    sounds.chime();
    expect(ctx.oscillators[4]?.frequency.value).toBeCloseTo(1174.66, 1);
  });

  it("the click is a short noise burst and a low thump", () => {
    const ctx = fakeContext();
    createActionSounds(() => asAudio(ctx)).click();
    expect(ctx.sources).toBe(1);
    expect(ctx.oscillators.map((o) => [o.type, o.frequency.value])).toEqual([
      ["sine", 150],
    ]);
  });

  it("makes no audio until the first sound", () => {
    const make = vi.fn(() => asAudio(fakeContext()));
    const sounds = createActionSounds(make);
    expect(make).not.toHaveBeenCalled();
    sounds.click();
    sounds.chime();
    expect(make).toHaveBeenCalledTimes(1);
  });

  it("with no audio, sounds do nothing and never throw", () => {
    const none = createActionSounds(() => null);
    expect(() => {
      none.click();
      none.chime();
    }).not.toThrow();
    const make = vi.fn((): AudioContext => {
      throw new Error("no audio device");
    });
    const broken = createActionSounds(make);
    expect(() => {
      broken.click();
      broken.chime();
    }).not.toThrow();
    expect(make).toHaveBeenCalledTimes(1);
  });
});
