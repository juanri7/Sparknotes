/**
 * Hotkey recorder (task 16, S11/S16/S17 — EXPERIENCE.md "Hotkey recorder").
 *
 * Click it, or focus it and press `Enter`, to start recording. The next
 * chord is captured and `onRecord` fires; `Esc` cancels. Plain typing never
 * triggers a record — only an explicit click or Enter arms it.
 *
 * The binding shows as keycaps (DESIGN.md Components). While recording the
 * underline turns cadmium, the focus marker, and the caption reads "Press the
 * new shortcut".
 *
 * The chord is formatted the way the OS global-shortcut plugin expects:
 * `F2`, `Ctrl+Shift+K`, `Cmd+Alt+F2`. On macOS the `metaKey` modifier
 * renders as `Cmd`; everywhere else as `Super`.
 */
import { useCallback, useRef, useState } from "react";
import type { RefObject } from "react";
import type { PlatformInfo } from "@neutron/contracts";

export type HotkeyOs = PlatformInfo["os"] | "linux";

export interface HotkeyPlatform {
  os: HotkeyOs;
  modGlyphs?: PlatformInfo["modGlyphs"];
}

interface Props {
  /** Currently bound chord, shown when idle. */
  value: string;
  /** Fires with the newly recorded chord. The parent test-registers it. */
  onRecord: (keys: string) => void;
  disabled?: boolean;
  /** Accessible label for the recorder button. */
  label: string;
  /** How a `Cmd` in a chord reads on this platform's keycaps (⌘ or Ctrl). */
  modGlyph?: string;
  /** Platform info for OS-consistent modifier formatting and display. */
  platform?: HotkeyPlatform;
  /** For the parent to move focus here (a conflict does). */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

const BARE_MODIFIERS: ReadonlySet<string> = new Set([
  "Control",
  "Alt",
  "AltGraph",
  "Shift",
  "Meta",
  "OS",
  "Super",
]);

const FUNCTION_KEY_RE = /^F([1-9]|1\d|2[0-4])$/i;
const CODE_LETTER_RE = /^Key([A-Z])$/;
const CODE_DIGIT_RE = /^Digit([0-9])$/;

/** Format a KeyboardEvent into the accelerator string the host expects. */
export function formatChord(
  e: {
    key: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    code: string;
  },
  platform?: HotkeyPlatform | HotkeyOs,
): string | null {
  // The arming/cancel keys are never a chord.
  if (e.key === "Enter" || e.key === "Escape") return null;
  // Bare modifier presses carry no chord.
  if (BARE_MODIFIERS.has(e.key)) return null;

  const os = typeof platform === "string" ? platform : platform?.os;
  const isFunctionKey =
    FUNCTION_KEY_RE.test(e.key) || FUNCTION_KEY_RE.test(e.code);

  // Non-function keys require a primary modifier (Ctrl/Alt/Cmd/Super) so
  // global hotkeys cannot hijack plain or Shift-capitalized typing.
  if (!isFunctionKey && !e.ctrlKey && !e.altKey && !e.metaKey) return null;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) {
    parts.push(os === undefined || os === "macos" ? "Cmd" : "Super");
  }

  let key: string;
  if (isFunctionKey) {
    key = (FUNCTION_KEY_RE.test(e.key) ? e.key : e.code).toUpperCase();
  } else if (e.code === "Space" || e.key === " " || e.key === "Spacebar") {
    key = "Space";
  } else {
    const codeLetter = CODE_LETTER_RE.exec(e.code)?.[1];
    const codeDigit = CODE_DIGIT_RE.exec(e.code)?.[1];
    if ((e.altKey || e.shiftKey) && codeLetter) {
      key = codeLetter;
    } else if ((e.altKey || e.shiftKey) && codeDigit) {
      key = codeDigit;
    } else if (/^[a-zA-Z0-9]$/.test(e.key)) {
      key = e.key.toUpperCase();
    } else if (codeLetter) {
      key = codeLetter;
    } else if (codeDigit) {
      key = codeDigit;
    } else if (
      e.key === "Dead" ||
      e.key === "Process" ||
      e.key === "Unidentified"
    ) {
      return null;
    } else if (e.key.length === 1 && e.key !== "+") {
      if (e.key.trim() === "") return null;
      key = e.key.toUpperCase();
    } else {
      // Named keys (e.g. "ArrowUp", "Tab") ride on the physical code instead.
      key = (e.code || e.key).replace(/^(Key|Digit)/, "");
    }
  }
  if (key === "") return null;
  parts.push(key);
  return parts.join("+");
}

/** Render one keycap token consistently for the current platform. */
export function displayKeyPart(
  part: string,
  platform?: HotkeyPlatform,
  modGlyph?: string,
): string {
  const os = platform?.os;
  switch (part) {
    case "Cmd":
    case "Command":
    case "Super":
    case "Meta":
    case "Win":
      if (os === "macos") return platform?.modGlyphs?.mod ?? modGlyph ?? "⌘";
      if (os === "windows") return "Win";
      if (os === "linux") return "Super";
      return modGlyph ?? part;
    case "CmdOrCtrl":
    case "CommandOrControl":
      if (os === "macos") return platform?.modGlyphs?.mod ?? modGlyph ?? "⌘";
      return "Ctrl";
    case "Control":
      return "Ctrl";
    default:
      return part;
  }
}

/**
 * The suggested Open Spark key: Cmd+Shift+F2 on a Mac (Cmd+F2 is New
 * capture there), Ctrl+F2 elsewhere (F2 is New capture).
 */
export function suggestedOpenKey(platform: HotkeyPlatform | HotkeyOs): string {
  const os = typeof platform === "string" ? platform : platform.os;
  return os === "macos" ? "Cmd+Shift+F2" : "Ctrl+F2";
}

/** Render a full accelerator string (`Super+K`, `Cmd+Shift+K`) for display. */
export function displayChord(
  keys: string,
  platform?: HotkeyPlatform,
  modGlyph?: string,
): string {
  return keys
    .split("+")
    .map((part) => displayKeyPart(part, platform, modGlyph))
    .join(" ");
}

export function HotkeyRecorder({
  value,
  onRecord,
  disabled,
  label,
  modGlyph,
  platform,
  buttonRef,
}: Props): React.JSX.Element {
  const [recording, setRecording] = useState(false);
  const armedRef = useRef(false);

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!armedRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        armedRef.current = false;
        setRecording(false);
        return;
      }
      const chord = formatChord(e.nativeEvent, platform);
      if (chord === null) return;
      armedRef.current = false;
      setRecording(false);
      onRecord(chord);
    },
    [onRecord, platform],
  );

  const arm = useCallback(
    (e: React.KeyboardEvent) => {
      if (disabled || armedRef.current) return;
      if (e.key === "Enter") {
        e.preventDefault();
        armedRef.current = true;
        setRecording(true);
      }
    },
    [disabled],
  );

  return (
    <button
      ref={buttonRef}
      type="button"
      className={`pane-recorder${recording ? " is-recording" : ""}`}
      aria-label={label}
      title={recording ? undefined : "Click to change"}
      disabled={disabled}
      onKeyDown={(e) => {
        arm(e);
        onKeyDown(e);
      }}
      onClick={(e) => {
        // Only a real pointer click (detail > 0): the click a keyboard
        // makes on Enter/Space must not re-arm right after a record.
        // WebKit (macOS) doesn't focus a clicked button, so focus it here
        // or the next keydown never reaches the recorder.
        if (disabled || e.detail === 0) return;
        e.currentTarget.focus();
        armedRef.current = true;
        setRecording(true);
      }}
      onBlur={() => {
        armedRef.current = false;
        setRecording(false);
      }}
    >
      {recording ? (
        <>
          <span className="pane-recorder-hint">Press the new shortcut</span>
          <span className="pane-recorder-esc">Esc cancels</span>
        </>
      ) : value === "" ? (
        <span className="pane-recorder-hint">Not set</span>
      ) : (
        value.split("+").map((part, i) => (
          <kbd key={`${part}-${String(i)}`} className="shell-keycap">
            {displayKeyPart(part, platform, modGlyph)}
          </kbd>
        ))
      )}
    </button>
  );
}
