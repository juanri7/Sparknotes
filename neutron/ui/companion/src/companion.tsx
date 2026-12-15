/**
 * Mur, wearing the saved look. Windows put a `LookProvider` at their root
 * (from settings) and draw `<Companion>` wherever DESIGN.md puts the
 * companion; without a provider Mur wears nothing, so a window without one is
 * unchanged. Stable has Mur only.
 */
import { createContext, useContext } from "react";
import type { JSX } from "react";
import { Mur, type MurState } from "./mur.js";
import type { Look } from "./progress.js";

/** What Mur wears: the saved look and the medal for the finished Editions. */
export interface LookValue {
  look?: Look;
  prestige: number;
}

const LookContext = createContext<LookValue>({ prestige: 0 });

export const LookProvider = LookContext.Provider;

export function useLook(): LookValue {
  return useContext(LookContext);
}

export interface CompanionProps {
  state?: MurState;
  /** Mur's box in px (DESIGN.md `companions.mur.sizes`). */
  size?: number;
}

export function Companion({ state, size = 40 }: CompanionProps): JSX.Element {
  const { look, prestige } = useLook();
  return (
    <Mur
      size={size}
      {...(state !== undefined && { state })}
      {...(look && { look })}
      prestige={prestige}
    />
  );
}
