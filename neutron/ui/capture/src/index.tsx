/**
 * @neutron/ui-capture: the capture window (S1), Gallery or Instrument skin.
 *
 * BUDGET: the F2 hot path, CI-capped at 100 KB gzip with Mur and the save
 * moment inside. React, the tokens, the motion helpers and Mur only: no
 * `motion` runtime and no zod (contract types only). Motion is CSS on
 * transform and opacity (`window.css`).
 *
 * Platform-free: the entry (`ui/src/capture.tsx`) injects the host. The host
 * owns the window: it shows it on the hotkey and hides it on `capture.tuck`
 * (focus goes back only while capture is still foreground). The view never
 * hides itself.
 *
 * Phases: hidden -> open -> (asking | saving) -> moment -> (open | hidden).
 * - Mod+Enter takes the text and clears the field, which stays focused and
 *   live, then awaits the durable `capture.save`. On the ack an empty field
 *   plays "Saved."; anything typed meanwhile is the next capture and skips
 *   the moment. A failed save puts the text back ahead of anything typed
 *   since, with a banner, and plays nothing.
 * - Under the moment the cleared field stays mounted and focused: its first
 *   `input` ends the moment and is the next capture's first character, so
 *   IME, dead keys and AltGr seed it natively.
 * - The moment ends after the directional launch exits toward the OS tray
 *   corner (tray arrival pulse, then tuck), on Esc (blink and tuck at once),
 *   on typing (no blink, stay open), or on the hotkey (an empty capture, no
 *   blink). Under reduced motion, launch translation is skipped and the calm
 *   fade + static tray blink play unchanged.
 * - Esc with empty/whitespace text tucks immediately; Esc with non-empty text
 *   enters `asking` ("Keep this as a draft?"): 2nd Esc keeps draft and tucks,
 *   Mod+Backspace discards and tucks, Mod+Enter saves, and any printable or
 *   editing key returns to `open` without losing the keystroke. The hotkey
 *   while open or asking keeps the text as a draft and tucks.
 * - List markers carry on (`bullets.ts`): Enter on a `- `, `* ` or `1. ` line
 *   starts the next with the same marker; Enter on a lone marker ends the list.
 * - Pasted images (PNG, JPEG, WebP, GIF; up to 8) wait as chips above the
 *   footer, each with a Remove button, and save with the text in one
 *   `capture.save` (the host commits note and images atomically). They count
 *   as the draft: Esc asks, a failed save puts them back.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ChangeEvent,
  ClipboardEvent,
  CSSProperties,
  JSX,
  KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type {
  CaptureAttachment,
  IpcClient,
  PlatformInfo,
  Settings,
} from "@neutron/contracts";
import {
  Companion,
  LookProvider,
  Mur,
  applyAccent,
} from "@neutron/ui-companion";
import type { LookValue, MurState } from "@neutron/ui-companion";
import {
  isReducedMotion,
  springCss,
  useReducedMotion,
} from "@neutron/ui-motion";
import { motionSprings, saveGallery } from "@neutron/ui-tokens";
import "@neutron/ui-tokens/gallery.css";
import "./window.css";
import { continueList } from "./bullets.js";
import {
  drainPrePaintKeys,
  installKeyBuffer,
  uninstallKeyBuffer,
} from "./keystroke-buffer.js";

// Installed at import time, before createRoot, so keys typed between the
// native show and the first paint are buffered, not lost.
installKeyBuffer();

// Fonts are self-hosted (CSP font-src 'self'): preload the variable Inter Tight
// face and keycap mono face while hidden, so "Saved." never paints a fallback.
const fonts = (document as Partial<Document>).fonts;
for (const face of ["900 104px 'Inter Tight'", "600 12px 'IBM Plex Mono'"]) {
  void fonts?.load(face).catch(() => undefined);
}

export type CaptureSummonSource = "hotkey" | "tray" | "main";

/** Host capabilities injected by the `capture.html` entry. */
export interface CaptureHost {
  invoke: IpcClient["invokeCommand"];
  /** `capture.summoned`; `seq` numbers the summons (echoed in the tuck). */
  onSummoned: (
    handler: (source: CaptureSummonSource, seq: number | undefined) => void,
  ) => () => void;
  /** `settings.changed`: appearance may have moved. */
  onSettingsChanged: (handler: () => void) => () => void;
  /** Resize the window, logical px. Called only while hidden or typing. */
  setSize: (width: number, height: number) => void;
  /**
   * Task 18 bench marker (`ui_<event>` in the host's markers file with
   * `--bench-markers`, omitted / `undefined` when bench is disabled so
   * keystrokes incur zero IPC and zero rAF overhead). Fire-and-forget,
   * never throws.
   */
  benchMark?: ((event: string) => void) | undefined;
}

type Phase = "hidden" | "open" | "asking" | "saving" | "moment";

const RESUME_KEYS = new Set([
  "Backspace",
  "Delete",
  "Enter",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

const STEPS = ["xs", "s", "m", "l", "xl"] as const;
/** Mur's box as a share of the word: the stop is 0.44 of "Saved". */
const STOP = 0.44;
/** Mur looks attentive this long after the last keystroke (prototype). */
const ATTENTIVE_MS = 2200;
const settle = springCss(motionSprings.settle);

/**
 * OQ-17 (Locked Option 1): directional in-window launch timing derived from
 * `saveGallery` so JS timers and `window.css` keyframes stay locked together.
 * The launch begins 80 ms ahead of the content fade (`1020 ms`), runs through
 * `saveGallery.totalMs` (`1220 ms`), and triggers `tray.blink` at 80% of the
 * launch (`1180 ms`) right as the token crosses the window corner edge.
 */
const LAUNCH_LEAD_MS = 80;
export const MOMENT_LAUNCH_START_MS = saveGallery.holdUntilMs - LAUNCH_LEAD_MS;
export const MOMENT_LAUNCH_DURATION_MS = LAUNCH_LEAD_MS + saveGallery.fadeOutMs;
export const MOMENT_BLINK_EXIT_MS =
  MOMENT_LAUNCH_START_MS + Math.round(MOMENT_LAUNCH_DURATION_MS * 0.8);

export type TrayCorner = "top-right" | "bottom-right";

/** OS tray corner from AD-13 `app.platform`: top-right on macOS, bottom-right elsewhere. */
export function trayCornerForOs(
  os: PlatformInfo["os"] | undefined,
): TrayCorner {
  return os === "macos" ? "top-right" : "bottom-right";
}

/** `N° 0143`: the lifetime capture number, at least four digits. */
export function serial(n: number): string {
  return `N° ${String(n).padStart(4, "0")}`;
}

/** Images the host accepts (`AttachmentMime`), and how many one capture carries. */
const IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
export const MAX_IMAGES = 8;

/** A pasted image waiting to be saved with the text. */
interface PastedImage extends CaptureAttachment {
  key: number;
}

/** Standard base64 in chunks (a multi-MB image never overflows the stack). */
async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** The allowlisted images on a clipboard (items first, then files). */
function clipboardImages(data: DataTransfer): { blob: Blob; mime: string }[] {
  const out: { blob: Blob; mime: string }[] = [];
  for (const item of Array.from(data.items)) {
    if (item.kind !== "file" || !IMAGE_MIMES.has(item.type)) continue;
    const blob = item.getAsFile();
    if (blob) out.push({ blob, mime: item.type });
  }
  if (out.length > 0) return out;
  for (const file of Array.from(data.files)) {
    if (IMAGE_MIMES.has(file.type)) out.push({ blob: file, mime: file.type });
  }
  return out;
}

/**
 * Appearance is host-owned (AD-18): read on start and on `settings.changed`,
 * applied to <html> while the window is hidden.
 */
function applyAppearance({ appearance, motion }: Settings): void {
  const root = document.documentElement;
  root.dataset.theme = appearance?.theme ?? "light";
  // Stable is Mur only, and Mur wears Gallery (a stored Instrument skin is
  // beta's Tally's).
  root.dataset.skin = "gallery";
  root.dataset.textStep = STEPS[(appearance?.textStep ?? 3) - 1] ?? "m";
  if (motion === "reduced") root.dataset.motion = "reduced";
  else delete root.dataset.motion;
}

interface Geometry {
  /** Scale of the current text step against M. */
  k: number;
  w: number;
  h: number;
  maxH: number;
}

/**
 * DESIGN: 608 x 166 at text step M, growing with long notes to 360, all of
 * it scaled with the step (the moment word runs 72-136px). Never narrower
 * than at M: the footer's labels stop shrinking at the 12px floor.
 */
function geometry(): Geometry {
  const css = getComputedStyle(document.documentElement);
  const px = (name: string, fallback: number): number =>
    parseFloat(css.getPropertyValue(name)) || fallback;
  const k = px("--text-moment", 104) / 104;
  return {
    k,
    w: Math.round(px("--layout-capture-w", 608) * Math.max(k, 1)),
    h: Math.round(px("--layout-capture-h", 166) * k),
    maxH: Math.round(360 * k),
  };
}

/** A hotkey accelerator in the platform's glyphs: `CmdOrCtrl+Shift+K` -> `⌘ ⇧ K`. */
function keyLabel(keys: string, glyphs: PlatformInfo["modGlyphs"]): string {
  return keys
    .replace(/CommandOrControl|CmdOrCtrl/gi, glyphs.mod)
    .replace(/Shift/gi, glyphs.shift)
    .replace(/Alt|Option/gi, glyphs.alt)
    .split("+")
    .join(" ");
}

export function CaptureRoot({ host }: { host: CaptureHost }): JSX.Element {
  const reduced = useReducedMotion();
  const [phase, setPhaseState] = useState<Phase>("hidden");
  const [text, setTextState] = useState("");
  const [images, setImagesState] = useState<PastedImage[]>([]);
  const [failed, setFailedState] = useState(false);
  const [mur, setMur] = useState<MurState>("idle");
  const [number, setNumber] = useState(0);
  const [saves, setSaves] = useState(0);
  const [geo, setGeo] = useState<Geometry>(geometry);
  const [glyphs, setGlyphs] = useState<PlatformInfo["modGlyphs"] | null>(null);
  const [platformOs, setPlatformOs] = useState<PlatformInfo["os"] | undefined>(
    undefined,
  );
  const [hotkey, setHotkey] = useState("F2");
  const [worn, setWorn] = useState<LookValue>({ prestige: 0 });

  // Event handlers read these, not render-time state: keys and host events
  // arrive faster than renders.
  const phaseRef = useRef<Phase>("hidden");
  const textRef = useRef("");
  const imagesRef = useRef<PastedImage[]>([]);
  const imageKey = useRef(0);
  const failedRef = useRef(false);
  const geoRef = useRef(geo);
  const seqRef = useRef<number | undefined>(undefined);
  const sourceRef = useRef<CaptureSummonSource>("hotkey");
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const sizeRef = useRef("");
  const chromeRef = useRef<{
    k: number;
    failed: boolean;
    asking: boolean;
    chips: boolean;
    value: number;
  } | null>(null);
  const saveSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const momentTimers = useRef<number[]>([]);
  const blinked = useRef(false);
  const attentiveTimer = useRef(0);
  const keystrokeMarked = useRef(false);
  const keystrokeSeq = useRef(0);

  const setPhase = (p: Phase): void => {
    phaseRef.current = p;
    setPhaseState(p);
  };
  const setText = (t: string): void => {
    textRef.current = t;
    setTextState(t);
  };
  const setImages = (next: PastedImage[]): void => {
    imagesRef.current = next;
    setImagesState(next);
  };
  /** Text or images: something a leave would keep as the draft. */
  const hasDraft = (): boolean =>
    textRef.current.trim() !== "" || imagesRef.current.length > 0;
  const setFailed = (f: boolean): void => {
    failedRef.current = f;
    setFailedState(f);
  };

  const fit = (height: number): void => {
    const { w } = geoRef.current;
    const key = `${String(w)}x${String(height)}`;
    if (key === sizeRef.current) return;
    sizeRef.current = key;
    host.setSize(w, height);
  };

  const focusField = (): void => {
    const el = fieldRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  };

  const mark = (event: string): void => {
    const bench = host.benchMark;
    if (!bench) return;
    requestAnimationFrame(() => {
      try {
        bench(event);
      } catch {
        // bench must never break capture
      }
    });
  };

  const clearMoment = (): void => {
    momentTimers.current.forEach((t) => {
      window.clearTimeout(t);
    });
    momentTimers.current = [];
  };

  /** The tray blinks once per moment: at the fade, or on Esc. */
  const blink = (): void => {
    if (blinked.current) return;
    blinked.current = true;
    void host.invoke("tray.blink", {}).catch(() => undefined);
  };

  /** Hand the window back to the host. Text stays: it is the draft. */
  const leave = (): void => {
    clearMoment();
    window.clearTimeout(attentiveTimer.current);
    setPhase("hidden");
    setMur(failedRef.current ? "concerned" : "idle");
    void host
      .invoke(
        "capture.tuck",
        seqRef.current === undefined ? {} : { seq: seqRef.current },
      )
      .catch(() => undefined)
      .finally(() => {
        // Back to the step's base size once hidden only when no draft is kept;
        // a kept multi-line draft retains its grown height so the next summon
        // paints cleanly without a 166->360px jump.
        if (phaseRef.current === "hidden" && !hasDraft()) {
          fit(geoRef.current.h);
        }
      });
  };

  /** Discard the draft and error state, then tuck the window. */
  const discard = (): void => {
    setText("");
    setImages([]);
    setFailed(false);
    setMur("idle");
    leave();
  };

  const startMoment = (): void => {
    clearMoment();
    setPhase("moment");
    setMur("idle");
    blinked.current = false;
    const reducedNow = isReducedMotion();
    const r = saveGallery.reduced;
    const [blinkAt, endAt] = reducedNow
      ? [r.fadeInMs + r.holdMs, r.totalMs]
      : [MOMENT_BLINK_EXIT_MS, saveGallery.totalMs];
    momentTimers.current = [
      window.setTimeout(blink, blinkAt),
      window.setTimeout(leave, endAt),
    ];
  };

  const save = async (): Promise<void> => {
    const body = textRef.current;
    const pasted = imagesRef.current;
    if (body.trim() === "" && pasted.length === 0) {
      leave(); // an empty save is a dismiss: no empty note
      return;
    }
    const mySeq = ++saveSeqRef.current;
    setText("");
    setImages([]);
    setFailed(false);
    setPhase("saving");
    focusField(); // Retry is a button; the keys belong in the field
    const saved = await host
      .invoke("capture.save", {
        body: body.trim() === "" ? "" : body,
        source: sourceRef.current,
        ...(pasted.length > 0 && {
          attachments: pasted.map(({ mime, dataBase64 }) => ({
            mime,
            dataBase64,
          })),
        }),
      })
      .catch(() => null);
    if (!mountedRef.current) return;
    if (saved === null) {
      // Nothing is lost: the text and images come back ahead of anything
      // typed or pasted since. Exit any active moment so the failure banner
      // stays visible and never auto-tucks the window.
      clearMoment();
      const since = textRef.current;
      setText(since === "" ? body : `${body}\n${since}`);
      setImages([...pasted, ...imagesRef.current].slice(0, MAX_IMAGES));
      setFailed(true);
      setMur("concerned");
      if (
        phaseRef.current === "saving" ||
        phaseRef.current === "moment" ||
        phaseRef.current === "asking"
      ) {
        setPhase("open");
        requestAnimationFrame(focusField);
      }
      return;
    }
    // An earlier in-flight save settling late must never trigger the moment or
    // stomp a newer save/draft.
    if (mySeq !== saveSeqRef.current) return;
    setNumber(saved.captureNumber);
    // Announced once per save, moment or not: each save adds a new node
    // to the live region.
    setSaves((n) => n + 1);
    if (phaseRef.current !== "saving") return; // toggled away meanwhile
    if (failedRef.current) {
      setPhase("open");
      return;
    }
    if (textRef.current === "" && imagesRef.current.length === 0) {
      startMoment();
    } else setPhase("open");
  };

  const summon = (
    source: CaptureSummonSource,
    seq: number | undefined,
  ): void => {
    seqRef.current = seq;
    const p = phaseRef.current;
    if (p === "open" || p === "saving" || p === "asking") {
      if (source === "hotkey") {
        leave(); // the hotkey toggles the window away; the text is the draft
        return;
      }
      // Explicit tray/main summon while already open keeps capture up and
      // re-focuses the field (dropping any dismiss prompt).
      if (p === "asking") setPhase("open");
      sourceRef.current = source;
      focusField();
      return;
    }
    // Hidden, or the moment: the hotkey during the moment is an empty
    // capture, with no blink and no tuck.
    sourceRef.current = source;
    clearMoment();
    const early = drainPrePaintKeys();
    if (early !== "") setText(textRef.current + early);
    setPhase("open");
    setMur(failedRef.current ? "concerned" : "peek");
    keystrokeMarked.current = false;
    focusField();
  };

  const loadSettings = (): void => {
    void host.invoke("settings.get", {}).then(
      (settings) => {
        applyAppearance(settings);
        applyAccent(document.documentElement, settings.murLook?.color);
        setWorn({
          ...(settings.murLook && { look: settings.murLook }),
          prestige: settings.prestige ?? 0,
        });
        const binding = settings.hotkeys.find(
          (b) => b.action === "capture.quick",
        );
        if (binding) setHotkey(binding.keys);
        const g = geometry();
        geoRef.current = g;
        setGeo(g);
        if (phaseRef.current === "hidden" && !hasDraft()) {
          fit(g.h);
        }
      },
      () => undefined,
    );
  };

  // The host subscriptions are made once; they call the latest handlers.
  const on = useRef({ summon, loadSettings });
  on.current = { summon, loadSettings };

  useEffect(() => {
    mountedRef.current = true;
    uninstallKeyBuffer();
    const early = drainPrePaintKeys();
    if (early !== "") {
      setText(early);
      mark("first_keystroke");
      keystrokeMarked.current = true;
    }
    focusField();
    on.current.loadSettings();
    void host.invoke("app.platform", {}).then(
      (p) => {
        if (!mountedRef.current) return;
        setGlyphs(p.modGlyphs);
        setPlatformOs(p.os);
      },
      () => undefined,
    );
    const offSummoned = host.onSummoned((source, seq) => {
      on.current.summon(source, seq);
    });
    const offSettings = host.onSettingsChanged(() => {
      on.current.loadSettings();
    });
    const timers = momentTimers;
    return () => {
      mountedRef.current = false;
      offSummoned();
      offSettings();
      timers.current.forEach((t) => {
        window.clearTimeout(t);
      });
      window.clearTimeout(attentiveTimer.current);
    };
  }, [host]);

  // Long notes grow the window up to its cap, then the field scrolls. Never
  // during the moment (its geometry is fixed) or while awaiting a save ack on
  // a cleared field (prevents shrinking before "Saved." plays).
  const chips = images.length > 0;
  useLayoutEffect(() => {
    if (phase === "moment") return;
    if (phase === "saving" && text === "" && !chips) return;
    if (phase === "hidden" && text.trim() === "" && !chips) return;
    const el = fieldRef.current;
    if (!el) return;
    const asking = phase === "asking";
    let chrome: number;
    if (
      chromeRef.current !== null &&
      chromeRef.current.k === geo.k &&
      chromeRef.current.failed === failed &&
      chromeRef.current.asking === asking &&
      chromeRef.current.chips === chips
    ) {
      chrome = chromeRef.current.value;
    } else {
      const clientH = el.clientHeight;
      chrome = window.innerHeight - clientH;
      if (clientH > 0) {
        chromeRef.current = { k: geo.k, failed, asking, chips, value: chrome };
      }
    }
    const was = el.style.height;
    el.style.height = "0px";
    const content = el.scrollHeight;
    el.style.height = was;
    if (content === 0) return; // no layout (tests)
    const availH = window.screen.availHeight;
    const maxH = availH > 0 ? Math.min(geo.maxH, availH) : geo.maxH;
    const minH = Math.min(geo.h, maxH);
    fit(Math.min(maxH, Math.max(minH, Math.ceil(chrome + content))));
  }, [phase, text, geo, failed, chips]);

  // Where the caret goes after a list continuation rewrites the text.
  const caretRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = caretRef.current;
    if (at === null) return;
    caretRef.current = null;
    fieldRef.current?.setSelectionRange(at, at);
  }, [text]);

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>): void => {
    setText(e.target.value);
    // The first input during the moment ends it and seeds the next capture.
    if (phaseRef.current === "moment") {
      clearMoment();
      setPhase("open");
    } else if (phaseRef.current === "hidden" || phaseRef.current === "asking") {
      // Typing while hidden (missed initial summon) or asking resumes editing.
      setPhase("open");
    }
    setMur("attentive");
    window.clearTimeout(attentiveTimer.current);
    attentiveTimer.current = window.setTimeout(() => {
      setMur((m) => (m === "attentive" ? "idle" : m));
    }, ATTENTIVE_MS);
    // Task 18: first rendered keystroke, plus input/render pairs.
    const bench = host.benchMark;
    if (bench) {
      if (!keystrokeMarked.current) {
        keystrokeMarked.current = true;
        mark("first_keystroke");
      }
      const seq = ++keystrokeSeq.current;
      try {
        bench(`input_${String(seq)}`);
      } catch {
        // bench must never break capture
      }
      mark(`render_${String(seq)}`);
    }
  };

  /** Images on the clipboard become chips; text pastes as usual. */
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    const found = clipboardImages(e.clipboardData);
    if (found.length === 0) return;
    e.preventDefault();
    const room = MAX_IMAGES - imagesRef.current.length;
    if (room <= 0) return;
    if (phaseRef.current === "moment") clearMoment();
    if (phaseRef.current !== "open") setPhase("open");
    setMur("attentive");
    void Promise.all(
      found.slice(0, room).map(async ({ blob, mime }) => ({
        key: ++imageKey.current,
        mime: mime as CaptureAttachment["mime"],
        dataBase64: await toBase64(blob),
      })),
    ).then(
      (added) => {
        if (!mountedRef.current) return;
        setImages([...imagesRef.current, ...added].slice(0, MAX_IMAGES));
      },
      () => undefined,
    );
  };

  const removeImage = (key: number): void => {
    setImages(imagesRef.current.filter((img) => img.key !== key));
    focusField();
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return; // the IME owns Enter and Esc
    const plainEnter =
      e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
    const list =
      plainEnter &&
      (phaseRef.current === "open" || phaseRef.current === "saving")
        ? continueList(
            e.currentTarget.value,
            e.currentTarget.selectionStart,
            e.currentTarget.selectionEnd,
          )
        : null;
    if (list) {
      // A list marker carries on (or a lone one ends the list).
      e.preventDefault();
      caretRef.current = list.caret;
      setText(list.value);
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      // A save key means the window is up even if its summon was missed
      // (the very first F2 can beat the view's subscription).
      if (phaseRef.current === "hidden") setPhase("open");
      if (
        phaseRef.current === "open" ||
        phaseRef.current === "asking" ||
        (phaseRef.current === "saving" && hasDraft())
      ) {
        void save();
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (phaseRef.current === "moment") {
        blink();
        leave();
      } else if (
        (phaseRef.current === "open" || phaseRef.current === "saving") &&
        hasDraft()
      ) {
        setPhase("asking");
        if (document.activeElement !== fieldRef.current) {
          fieldRef.current?.focus({ preventScroll: true });
        }
      } else {
        leave();
      }
    } else if (
      phaseRef.current === "asking" &&
      e.key === "Backspace" &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey
    ) {
      e.preventDefault();
      discard();
    } else if (phaseRef.current === "asking") {
      const printable =
        e.key.length === 1 &&
        ((!e.metaKey && !e.ctrlKey) || e.getModifierState("AltGraph"));
      const editing = !e.metaKey && !e.ctrlKey && RESUME_KEYS.has(e.key);
      if (printable || editing) {
        setPhase("open");
      }
    } else if (e.key === "Tab" && phaseRef.current === "moment") {
      e.preventDefault(); // keep the hidden field focused
    }
  };

  const onAskKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.nativeEvent.isComposing || phaseRef.current !== "asking") return;
    if (e.key === "Escape") {
      e.preventDefault();
      leave();
    } else if (e.key === "Backspace" && (e.metaKey || e.ctrlKey) && !e.altKey) {
      e.preventDefault();
      discard();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void save();
    }
  };

  const mod = glyphs?.mod ?? "Ctrl";
  const stop = Math.round(STOP * 104 * geo.k);
  const trayCorner = trayCornerForOs(platformOs);

  return (
    <div
      className="capture"
      data-phase={phase}
      data-reduced={reduced ? "" : undefined}
    >
      <div className="capture-body">
        <LookProvider value={worn}>
          <Companion state={mur} size={Math.round(72 * geo.k)} />
        </LookProvider>
        <textarea
          ref={fieldRef}
          className="capture-field"
          // oxlint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder="Type a thought…"
          aria-label="Capture note"
          aria-keyshortcuts={
            phase === "asking"
              ? "Control+Enter Meta+Enter Control+Backspace Meta+Backspace Escape"
              : "Control+Enter Meta+Enter Escape"
          }
        />
      </div>
      {chips && phase !== "moment" && (
        <ul className="capture-chips" aria-label="Pasted images">
          {images.map((img, i) => (
            <li key={img.key} className="capture-chip">
              <img
                src={`data:${img.mime};base64,${img.dataBase64}`}
                alt={`Pasted image ${String(i + 1)}`}
              />
              <button
                type="button"
                className="capture-chip-remove"
                aria-label={`Remove pasted image ${String(i + 1)}`}
                onClick={() => {
                  removeImage(img.key);
                }}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {phase === "asking" ? (
        <div
          role="status"
          aria-live="polite"
          className="capture-footer capture-ask"
          onKeyDown={onAskKeyDown}
        >
          <span className="capture-ask-prompt">Keep this as a draft?</span>
          <span className="capture-ask-actions">
            <button
              type="button"
              className="capture-ask-action"
              onClick={leave}
            >
              <kbd>Esc</kbd>
              <span>Keep</span>
            </button>
            <span className="capture-ask-sep" aria-hidden="true">
              ·
            </span>
            <button
              type="button"
              className="capture-ask-action"
              onClick={discard}
            >
              <kbd>{mod} ⌫</kbd>
              <span>Discard</span>
            </button>
            <span className="capture-ask-sep" aria-hidden="true">
              ·
            </span>
            <button
              type="button"
              className="capture-ask-action"
              onClick={() => {
                void save();
              }}
            >
              <kbd>{mod} ↵</kbd>
              <span>Save</span>
            </button>
          </span>
        </div>
      ) : failed ? (
        <div role="alert" className="capture-footer capture-banner">
          <span>Couldn’t save. Your text is still here.</span>
          <button
            type="button"
            onClick={() => {
              if (phaseRef.current === "open") void save();
            }}
          >
            Retry
          </button>
        </div>
      ) : (
        <div className="capture-footer">
          <span className="capture-hint">
            <kbd>{mod} ↵</kbd>Save
          </span>
          <span className="capture-hint">
            <kbd>Esc</kbd>Close
          </span>
          <span className="capture-dest">Saves to Inbox</span>
        </div>
      )}
      <p role="status" className="capture-sr">
        {saves > 0 && !failed && <span key={saves}>Saved.</span>}
      </p>
      {phase === "moment" && (
        <div
          className="capture-moment"
          aria-hidden="true"
          data-tray-corner={trayCorner}
          style={
            {
              "--moment-settle": settle.easing,
              "--moment-launch-delay": `${String(MOMENT_LAUNCH_START_MS)}ms`,
              "--moment-launch-duration": `${String(MOMENT_LAUNCH_DURATION_MS)}ms`,
            } as CSSProperties
          }
        >
          <div className="moment-content">
            <div className="moment-body">
              <span className="moment-line">
                <span className="moment-word">Saved</span>
                <span className="moment-stop">
                  <Mur state="happy" size={stop} {...worn} />
                  <svg className="moment-ticks" viewBox="0 0 46 46">
                    <path d="M27 6.4 28.6-1.4M35.7 10.9l5.4-6M41.1 19.1l7.6-2.4" />
                  </svg>
                </span>
              </span>
            </div>
            <div className="moment-footer">
              <span className="moment-serial">
                {serial(number)} · filed to Inbox
              </span>
              <span className="capture-hint">
                <kbd>{glyphs ? keyLabel(hotkey, glyphs) : hotkey}</kbd>New
                capture
              </span>
            </div>
          </div>
          {!reduced && (
            <span
              className="moment-launch"
              data-tray-corner={trayCorner}
              aria-hidden="true"
            >
              <span className="moment-launch-dot" />
              <span className="moment-launch-bar" />
            </span>
          )}
        </div>
      )}
    </div>
  );
}
