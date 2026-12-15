/**
 * Trying a thing on Mur without saving it, and the one rule for putting it on.
 * The wardrobe here and the Collection tab share both.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Look, Slot } from "@neutron/ui-companion";

/**
 * The whole look after putting `id` on `slot` (`null` takes the piece off).
 * A colour clears the finish, since a finish repaints the colour; a finish
 * keeps the colour underneath.
 */
export function wear(saved: Look, slot: Slot, id: string | null): Look {
  // Keys this build doesn't know about ride along untouched.
  const next: Look = Object.fromEntries(
    Object.entries(saved).filter(
      ([k]) => k !== slot && !(slot === "color" && k === "finish"),
    ),
  );
  return id === null ? next : { ...next, [slot]: id };
}

export interface Trying {
  slot: Slot;
  id: string | null;
}

export function useTryOn(saved: Look): {
  /** What Mur shows: the saved look, or the one being tried. */
  look: Look;
  trying: boolean;
  /** What is being tried, for the "Trying on" chip. */
  tried: Trying | null;
  tryOn: (slot: Slot, id: string | null) => void;
  untry: () => void;
} {
  const [on, setOn] = useState<Trying | null>(null);
  const tryOn = useCallback((slot: Slot, id: string | null) => {
    setOn((p) => (p?.slot === slot && p.id === id ? p : { slot, id }));
  }, []);
  const untry = useCallback(() => {
    setOn(null);
  }, []);
  const trying = on !== null;
  // Nothing stays tried on once the window loses focus.
  useEffect(() => {
    if (!trying) return undefined;
    window.addEventListener("blur", untry);
    return () => {
      window.removeEventListener("blur", untry);
    };
  }, [trying, untry]);
  const look = useMemo(
    () => (on ? wear(saved, on.slot, on.id) : saved),
    [saved, on],
  );
  return { look, trying, tried: on, tryOn, untry };
}
