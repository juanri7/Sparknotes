/**
 * @neutron/ui-capture — pre-paint keystroke buffer (task 10).
 *
 * The capture webview is preloaded hidden at startup. Between the native
 * `show()` and React's first paint (or before the textarea is focused),
 * keystrokes would otherwise fall on the floor. This module installs a
 * window-level `keydown` listener at import time — before `createRoot` —
 * that buffers printable characters typed while no text field has focus.
 * The component flushes the buffer into the draft on mount/summon.
 *
 * Pure functions (`bufferKey`, `flushKeyBuffer`) carry the ordering
 * guarantee and are unit-tested without a DOM: five characters in 20 ms,
 * zero loss, correct order.
 */

/** Mutable key queue. Array order IS arrival order. */
export interface KeyBuffer {
  keys: string[];
}

export function createKeyBuffer(): KeyBuffer {
  return { keys: [] };
}

/** Modifier state inspected by `bufferKey`. */
export interface KeyModifiers {
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  altGraph?: boolean;
  isComposing?: boolean;
  /** macOS Option+<key> produces printable characters rather than menu shortcuts. */
  isMac?: boolean;
}

/**
 * Offer one `KeyboardEvent.key` to the buffer.
 *
 * @returns `true` when the key mutated the buffer (target wasn't a text field,
 * not composing, and the key was either a printable character or Backspace on
 * a non-empty buffer).
 */
export function bufferKey(
  buffer: KeyBuffer,
  key: string,
  target: EventTarget | null,
  modifiers: KeyModifiers,
): boolean {
  const el = target as HTMLElement | null;
  const tag = el?.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT" || el?.isContentEditable === true) {
    return false; // native path handles it — zero loss already
  }
  if (modifiers.isComposing === true) {
    return false; // IME owns keystrokes during composition
  }
  if (
    key === "Backspace" &&
    !modifiers.meta &&
    !modifiers.ctrl &&
    !modifiers.alt
  ) {
    return buffer.keys.pop() !== undefined;
  }
  // AltGr (Spanish @, €, [ ...) reports Ctrl+Alt on Windows; macOS Option+key
  // reports Alt alone without Ctrl/Meta. Both type characters, not shortcuts.
  const macOption =
    modifiers.isMac === true &&
    modifiers.alt &&
    !modifiers.ctrl &&
    !modifiers.meta;
  const chord =
    modifiers.meta ||
    (!modifiers.altGraph && !macOption && (modifiers.ctrl || modifiers.alt));
  if (key.length === 1 && !chord) {
    buffer.keys.push(key);
    return true;
  }
  return false;
}

/** Drain the buffer, returning the concatenated characters in order. */
export function flushKeyBuffer(buffer: KeyBuffer): string {
  const text = buffer.keys.join("");
  buffer.keys.length = 0;
  return text;
}

// ---------------------------------------------------------------------------
// Window wiring (import-time side effect — see module doc)
// ---------------------------------------------------------------------------

const sharedBuffer: KeyBuffer = createKeyBuffer();
let installed = false;

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent);
}

function onKeyDown(event: KeyboardEvent): void {
  bufferKey(sharedBuffer, event.key, event.target, {
    meta: event.metaKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    altGraph: event.getModifierState("AltGraph"),
    isComposing: event.isComposing,
    isMac: isMacPlatform(),
  });
}

/**
 * Remove the pre-paint listener once the capture view has mounted and owns
 * keyboard input. Idempotent.
 */
export function uninstallKeyBuffer(): void {
  if (!installed || typeof window === "undefined") return;
  installed = false;
  window.removeEventListener("keydown", onKeyDown);
}

/**
 * Install the pre-paint listener. Idempotent. Called at module scope by
 * the capture view so keys typed before first paint are captured.
 * Returns an unsubscribe handle equivalent to `uninstallKeyBuffer`.
 */
export function installKeyBuffer(): () => void {
  if (!installed && typeof window !== "undefined") {
    installed = true;
    window.addEventListener("keydown", onKeyDown);
  }
  return uninstallKeyBuffer;
}

/** Drain whatever arrived before the view could take it. */
export function drainPrePaintKeys(): string {
  return flushKeyBuffer(sharedBuffer);
}
