/**
 * Actions' sounds, made in the app with Web Audio (no files): a click under
 * the press, and a chime of two quick notes a major third apart when an
 * action is done. Each done within 1.8 s of the last walks the chime up a
 * pentatonic step, holding at the top. Every failure is silent: no audio
 * device, a refused context or a throw never reaches the caller.
 */
export interface ActionSounds {
  click(): void;
  chime(): void;
}

const STREAK_MS = 1800;
/** Semitones above C6 for the 1st, 2nd, … done in a streak. */
const STEPS = [0, 2, 4, 7, 9, 12] as const;
const C6 = 1046.5;
const THIRD = 2 ** (4 / 12);

/** The streak step for a done at `now`, after one at `lastAt` on `step`. */
export function streakStep(lastAt: number, now: number, step: number): number {
  return now - lastAt < STREAK_MS ? Math.min(step + 1, STEPS.length - 1) : 0;
}

function systemAudio(): AudioContext | null {
  return typeof AudioContext === "function" ? new AudioContext() : null;
}

/** One quick note: a 4 ms attack, then an exponential fall over `dur`. */
function tone(
  a: AudioContext,
  t: number,
  freq: number,
  dur: number,
  peak: number,
  type: OscillatorType = "sine",
): void {
  const o = a.createOscillator();
  const g = a.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination);
  o.start(t);
  o.stop(t + dur + 0.03);
}

export function createActionSounds(
  make: () => AudioContext | null = systemAudio,
): ActionSounds {
  // undefined: not made yet; null: there is none, so stay silent.
  let ctx: AudioContext | null | undefined;
  let lastAt = -Infinity;
  let step = 0;
  const audio = (): AudioContext | null => {
    if (ctx === undefined) {
      try {
        ctx = make();
      } catch {
        ctx = null;
      }
    }
    if (ctx?.state === "suspended") ctx.resume().catch(() => undefined);
    return ctx;
  };
  const play = (sound: (a: AudioContext) => void) => {
    try {
      const a = audio();
      if (a) sound(a);
    } catch {
      // A sound is never worth an error.
    }
  };
  return {
    click() {
      play((a) => {
        const t = a.currentTime;
        const len = Math.floor(a.sampleRate * 0.012);
        const buf = a.createBuffer(1, len, a.sampleRate);
        const data = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          data[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 6;
        }
        const src = a.createBufferSource();
        const band = a.createBiquadFilter();
        const g = a.createGain();
        src.buffer = buf;
        band.type = "bandpass";
        band.frequency.value = 3800;
        band.Q.value = 0.9;
        g.gain.value = 0.35;
        src.connect(band).connect(g).connect(a.destination);
        src.start(t);
        tone(a, t, 150, 0.045, 0.12);
      });
    },
    chime() {
      play((a) => {
        const now = performance.now();
        step = streakStep(lastAt, now, step);
        lastAt = now;
        const f = C6 * 2 ** ((STEPS[step] ?? 0) / 12);
        const t = a.currentTime + 0.03;
        tone(a, t, f, 0.14, 0.16, "triangle");
        tone(a, t, f * 2, 0.06, 0.025);
        tone(a, t + 0.07, f * THIRD, 0.32, 0.18, "triangle");
        tone(a, t + 0.07, f * THIRD * 2, 0.1, 0.02);
      });
    },
  };
}
