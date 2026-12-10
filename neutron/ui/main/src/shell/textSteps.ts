/**
 * The five text steps (DESIGN.md text-size.ramp), for code that needs the
 * numbers: the Appearance control's labels and the row-height estimates.
 * The CSS reads its own copy from `ui/tokens/gallery.css`;
 * `textSteps.test.ts` fails when the two drift.
 */
export interface TextStep {
  /** 1..5, the value stored in `appearance.textStep`. */
  readonly step: 1 | 2 | 3 | 4 | 5;
  readonly name: "XS" | "S" | "M" | "L" | "XL";
  /** The `data-text-step` value on <html>. */
  readonly attr: "xs" | "s" | "m" | "l" | "xl";
  readonly body: number;
  readonly moment: number;
  readonly rowTitle: number;
  readonly rowPreview: number;
  readonly labelMono: number;
}

// prettier-ignore
const M: TextStep = { step: 3, name: "M", attr: "m", body: 17, moment: 104, rowTitle: 15, rowPreview: 13, labelMono: 12 };

// prettier-ignore
export const TEXT_STEPS: readonly TextStep[] = [
  { step: 1, name: "XS", attr: "xs", body: 14, moment: 72, rowTitle: 13, rowPreview: 12, labelMono: 12 },
  { step: 2, name: "S", attr: "s", body: 16, moment: 88, rowTitle: 14, rowPreview: 12, labelMono: 12 },
  M,
  { step: 4, name: "L", attr: "l", body: 19, moment: 120, rowTitle: 17, rowPreview: 15, labelMono: 13 },
  { step: 5, name: "XL", attr: "xl", body: 21, moment: 136, rowTitle: 19, rowPreview: 16, labelMono: 14 },
];

export const DEFAULT_STEP = M.step;

/** The step for a stored value; anything out of range clamps, junk is the default. */
export function textStep(value: number | undefined): TextStep {
  const n = Math.min(5, Math.max(1, Math.round(value ?? DEFAULT_STEP)));
  return TEXT_STEPS.find((s) => s.step === n) ?? M;
}
