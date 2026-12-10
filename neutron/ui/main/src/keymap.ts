/**
 * The key matcher the shell shares (task 11, slice 5): does a keydown satisfy
 * a binding, and is the event target a field the user is typing in.
 *
 * The bindings themselves are the shell's command registry
 * (`shell/commands.ts`); the old table (`n`, `Ctrl+D`, `R`, `A`, `I`, `C`,
 * `G`) went with the old main window.
 */

export interface KeyBinding {
  /** Display form, e.g. "Mod+K". */
  label: string;
  /** Key matched against `KeyboardEvent.key` (case-insensitive for letters). */
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  /** When true, Ctrl OR Cmd satisfies the binding (Mac/Windows parity). */
  mod?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/** True when a keydown event satisfies the binding. */
export function bindingMatches(binding: KeyBinding, e: KeyboardEvent): boolean {
  if (e.key.toLowerCase() !== binding.key.toLowerCase()) return false;
  const mod = e.ctrlKey || e.metaKey;
  if (binding.mod && !mod) return false;
  if (!binding.mod && binding.ctrl !== undefined && e.ctrlKey !== binding.ctrl)
    return false;
  if (!binding.mod && binding.meta !== undefined && e.metaKey !== binding.meta)
    return false;
  if (binding.shift !== undefined && e.shiftKey !== binding.shift) return false;
  if (binding.alt !== undefined && e.altKey !== binding.alt) return false;
  return true;
}

/** True when the event target is a text field (shortcuts must not steal typing). */
export function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === "input" ||
    tag === "textarea" ||
    target.isContentEditable ||
    tag === "select"
  );
}
