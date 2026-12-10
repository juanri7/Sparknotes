/**
 * Note-row heights (DESIGN.md Layout & Spacing). Rows hug their content, so
 * the real height comes from CSS and the virtualizer measures it; this is the
 * estimate it starts from, and the numbers the tests pin.
 *
 * Comfortable: 14px padding, title, 2px, preview, 14px padding: 68px at M.
 * The selected row adds a tag line (+20px at M). Compact: one line, 36px
 * (8px padding grows it past 36 only when the title line is taller than 20px).
 * A day header (Wave 2) is 12px, its label line, 8px and the 2px rule: 38px
 * at M, at both densities.
 */
import { textStep } from "./textSteps.js";

export type Density = "comfortable" | "compact";

const PAD_Y = 14;
const COMPACT_PAD_Y = 8;
const COMPACT_MIN = 36;
const TITLE_GAP = 2;
const TAGS_GAP = 4;

/** Line heights are the step-M ratios from gallery.css (--leading-*). */
const title = (px: number): number => Math.round((px * 20) / 15);
const preview = (px: number): number => Math.round((px * 18) / 13);
const label = (px: number): number => Math.round((px * 16) / 12);

export function rowHeight(
  density: Density,
  step: number,
  withTags = false,
): number {
  const s = textStep(step);
  if (density === "compact") {
    return Math.max(COMPACT_MIN, title(s.rowTitle) + 2 * COMPACT_PAD_Y);
  }
  const tags = withTags ? label(s.labelMono) + TAGS_GAP : 0;
  return (
    PAD_Y * 2 + title(s.rowTitle) + TITLE_GAP + preview(s.rowPreview) + tags
  );
}

const DAY_PAD_TOP = 12;
const DAY_PAD_BOTTOM = 8;
const DAY_RULE = 2;

/** A day header in the list (`.shell-day`): the status label plus its padding and rule. */
export function dayHeight(step: number): number {
  return (
    DAY_PAD_TOP + label(textStep(step).labelMono) + DAY_PAD_BOTTOM + DAY_RULE
  );
}
