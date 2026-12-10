/**
 * What the window tells motion: reduced-motion and visible-and-focused.
 * AD-11: this module alone reads them, components ask here.
 */
import { useSyncExternalStore } from "react";

const REDUCE = "(prefers-reduced-motion: reduce)";

// jsdom and some test hosts have no matchMedia.
const reduceQuery = (): MediaQueryList | undefined =>
  (globalThis as { matchMedia?: Window["matchMedia"] }).matchMedia?.(REDUCE);

/**
 * Reduced motion: the OS setting or the in-app override, treated alike.
 * The override is `data-motion="reduced"` on <html> (Settings > General >
 * Motion: Match system | Reduced).
 */
export function isReducedMotion(): boolean {
  return (
    document.documentElement.dataset.motion === "reduced" ||
    (reduceQuery()?.matches ?? false)
  );
}

function subscribeReduced(onChange: () => void): () => void {
  const query = reduceQuery();
  query?.addEventListener("change", onChange);
  const attr = new MutationObserver(onChange);
  attr.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-motion"],
  });
  return () => {
    query?.removeEventListener("change", onChange);
    attr.disconnect();
  };
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReduced, isReducedMotion, () => false);
}

/** Idle loops run only while the window is visible and focused (EXPERIENCE.md OQ-22). */
export function isWindowActive(): boolean {
  return document.visibilityState !== "hidden" && document.hasFocus();
}

function subscribeActive(onChange: () => void): () => void {
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
    document.removeEventListener("visibilitychange", onChange);
  };
}

export function useWindowActive(): boolean {
  return useSyncExternalStore(subscribeActive, isWindowActive, () => false);
}
