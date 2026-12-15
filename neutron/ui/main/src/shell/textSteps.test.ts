/**
 * The numbers in textSteps.ts are a copy of the CSS ramp. This fails when
 * gallery.css (itself pinned to DESIGN.md by the tokens test) moves without it.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_STEP, TEXT_STEPS, textStep } from "./textSteps.js";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, "../../../tokens/src/gallery.css"), "utf8");

/** The custom properties of the first block whose selector is `selector`. */
function block(selector: string): Record<string, number> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`gallery.css has no ${selector} block`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  const out: Record<string, number> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*(\d+)px;/g)) {
    out[m[1] ?? ""] = Number(m[2]);
  }
  return out;
}

describe("text steps", () => {
  it.each(TEXT_STEPS)("$name matches the CSS ramp", (s) => {
    const vars = block(
      s.attr === "m"
        ? '[data-theme="light"]' // the last selector of the :root block
        : `[data-text-step="${s.attr}"]`,
    );
    expect({
      body: vars["text-body"],
      moment: vars["text-moment"],
      rowTitle: vars["text-row-title"],
      rowPreview: vars["text-row-preview"],
      labelMono: vars["text-label-mono"],
    }).toEqual({
      body: s.body,
      moment: s.moment,
      rowTitle: s.rowTitle,
      rowPreview: s.rowPreview,
      labelMono: s.labelMono,
    });
  });

  it("is five steps, 1 to 5, M by default", () => {
    expect(TEXT_STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5]);
    expect(TEXT_STEPS.map((s) => s.name)).toEqual(["XS", "S", "M", "L", "XL"]);
    expect(textStep(undefined).name).toBe("M");
    expect(DEFAULT_STEP).toBe(3);
  });

  it("clamps a stored step that is out of range", () => {
    expect(textStep(0).name).toBe("XS");
    expect(textStep(9).name).toBe("XL");
    expect(textStep(2.6).name).toBe("M");
  });
});
