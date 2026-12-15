/**
 * Drift guard: DESIGN.md frontmatter is the contract, gallery.css and
 * gallery.ts are hand-written copies of it. This parses the frontmatter and
 * fails when a token is missing from, or differs in, the CSS or the TS.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COLORS } from "../../companion/src/art/colors.js";
import {
  companionMilestones,
  companionPeek,
  companionStage,
  murPeelCurl,
  murSizes,
  motionReducedMs,
  motionSprings,
  motionStagger,
  saveGallery,
} from "./gallery.js";

// ---- DESIGN.md frontmatter: just enough YAML for indented `key: value` lines ----

interface Tree {
  [key: string]: string | Tree;
}

/** Split on `sep` outside single quotes. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of s) {
    if (ch === "'") quoted = !quoted;
    if (ch === sep && !quoted) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const unquote = (s: string): string => s.trim().replace(/^'(.*)'$/s, "$1");

function parseValue(raw: string): string | Tree {
  const v = raw.trim();
  if (v.startsWith("{")) {
    const tree: Tree = {};
    for (const pair of splitTop(v.slice(1, v.lastIndexOf("}")), ",")) {
      const [k, ...rest] = splitTop(pair, ":");
      if (k !== undefined && rest.length > 0)
        tree[unquote(k)] = unquote(rest.join(":"));
    }
    return tree;
  }
  if (v.startsWith("'")) return v.slice(1, v.indexOf("'", 1));
  return v.replace(/\s+#.*$/, "").trim();
}

function parseFrontmatter(md: string): Tree {
  const lines = md.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  const root: Tree = {};
  const stack: { indent: number; node: Tree }[] = [{ indent: -1, node: root }];
  for (const line of lines.slice(1, end)) {
    const m = /^(\s*)('?[\w.-]+'?):\s*(.*)$/.exec(line);
    if (!m || /^\s*#/.test(line)) continue;
    const indent = (m[1] ?? "").length;
    while (
      stack.length > 1 &&
      indent <= (stack[stack.length - 1]?.indent ?? -1)
    )
      stack.pop();
    const parent = stack[stack.length - 1]?.node ?? root;
    const key = unquote(m[2] ?? "");
    const rest = m[3] ?? "";
    if (rest.trim() === "" || rest.trim().startsWith("#")) {
      const child: Tree = {};
      parent[key] = child;
      stack.push({ indent, node: child });
    } else parent[key] = parseValue(rest);
  }
  return root;
}

const tree = (t: Tree, key: string): Tree => {
  // No DESIGN.md (the public repo): the suites that read it are skipped, but
  // vitest still collects them.
  if (!hasDesign) return {};
  const v = t[key];
  if (typeof v !== "object") throw new Error(`DESIGN.md: ${key} is not a map`);
  return v;
};
const str = (t: Tree, key: string): string => {
  const v = t[key];
  if (typeof v !== "string")
    throw new Error(`DESIGN.md: ${key} is not a value`);
  return v;
};
const num = (s: string): number => parseFloat(s);

// ---- gallery.css: blocks of custom properties ----

type Decls = Record<string, string>;
interface Block {
  selector: string;
  decls: Decls;
}

function parseCss(css: string): Block[] {
  const blocks: Block[] = [];
  const clean = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/@import[^;]*;/g, "");
  for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls: Decls = {};
    for (const d of (m[2] ?? "").split(";")) {
      const i = d.indexOf(":");
      if (i > 0)
        decls[d.slice(0, i).trim()] = d
          .slice(i + 1)
          .trim()
          .replace(/\s+/g, " ");
    }
    blocks.push({ selector: (m[1] ?? "").trim().replace(/\s+/g, " "), decls });
  }
  return blocks;
}

const here = dirname(fileURLToPath(import.meta.url));
// neutron/ui/tokens/src -> repo root. DESIGN.md is a lab doc: the public
// repo has no docs/, so the drift guard runs in the lab only.
const designPath = join(
  here,
  "..",
  "..",
  "..",
  "..",
  "docs",
  "ux-neutron-migration",
  "DESIGN.md",
);
const hasDesign = existsSync(designPath);
const design = hasDesign
  ? parseFrontmatter(readFileSync(designPath, "utf8"))
  : {};
const blocks = parseCss(readFileSync(join(here, "gallery.css"), "utf8"));

const block = (selector: string): Decls => {
  const b = blocks.find((x) => x.selector === selector);
  if (!b) throw new Error(`gallery.css has no "${selector}" block`);
  return b.decls;
};

const light = block(':root, [data-theme="light"]');
const derived = block(":root, [data-text-step]");
const dark = block('[data-theme="dark"]');
const systemDark = block(':root:not([data-theme]), :root[data-theme="system"]');
const compact = block('[data-density="compact"]');
const steps = ["xs", "s", "m", "l", "xl"] as const;
const stepBlock = (step: string): Decls =>
  step === "m" ? light : block(`[data-text-step="${step}"]`);

const colors = tree(design, "colors") as Record<string, string>;
const typography = tree(design, "typography");
const textSize = tree(design, "text-size");

describe("Gallery tokens: light theme scope", () => {
  it("re-declares the light values under [data-theme=light], so a subtree can opt out of dark (Copy GIF's hidden Murs)", () => {
    const b = blocks.find((x) =>
      x.selector.split(", ").includes('[data-theme="light"]'),
    );
    expect(b?.decls["--mur-body"]).toBe("#e12b0e");
    expect(b?.decls["--mur-shadow-o"]).toBe("0.16");
  });
});

describe.skipIf(!hasDesign)("Gallery tokens: colors", () => {
  const twins = Object.keys(colors).filter(
    (k) => k.endsWith("-dark") && k.slice(0, -5) in colors,
  );

  it("defines every colour token in the light theme", () => {
    const missing: string[] = [];
    for (const [name, value] of Object.entries(colors)) {
      if (twins.includes(name)) continue;
      if (light[`--${name}`]?.toLowerCase() !== value.toLowerCase())
        missing.push(name);
    }
    expect(missing).toEqual([]);
  });

  it("defines every -dark twin under [data-theme=dark], keyed by the base name", () => {
    expect(twins.length).toBeGreaterThan(10);
    const wrong = twins.filter(
      (t) =>
        dark[`--${t.slice(0, -5)}`]?.toLowerCase() !==
        (colors[t] ?? "").toLowerCase(),
    );
    expect(wrong).toEqual([]);
  });

  it("has a system-dark block identical to the explicit dark block", () => {
    expect(systemDark).toEqual(dark);
  });
});

describe.skipIf(!hasDesign)("Gallery tokens: type", () => {
  const roles = Object.keys(typography);
  const ramp = tree(textSize, "ramp");

  it("covers every role with a weight, leading, type shorthand and tracking where given", () => {
    for (const role of roles) {
      const t = tree(typography, role);
      expect(derived[`--weight-${role}`], role).toBe(str(t, "fontWeight"));
      const lh = t["lineHeight"];
      expect(derived[`--leading-${role}`], role).toBe(
        typeof lh === "string"
          ? `calc(${String(num(lh))} / ${String(num(str(t, "fontSize")))})`
          : "normal",
      );
      const ls = t["letterSpacing"];
      if (typeof ls === "string")
        expect(derived[`--tracking-${role}`], role).toBe(ls);
      expect(derived[`--type-${role}`], role).toContain(
        str(t, "fontFamily") === "IBM Plex Mono"
          ? "var(--font-mono)"
          : "var(--text-",
      );
    }
  });

  it("holds the five-step ramp for the eight ramp roles", () => {
    expect(Object.keys(ramp)).toHaveLength(8);
    for (const role of Object.keys(ramp)) {
      expect(str(tree(typography, role), "fontSize")).toBe(
        str(tree(ramp, role), "M"),
      );
      for (const step of steps) {
        expect(stepBlock(step)[`--text-${role}`], `${role} ${step}`).toBe(
          str(tree(ramp, role), step.toUpperCase()),
        );
      }
    }
  });

  it("derives the other sizes from an anchor and lands on the step-M value", () => {
    const anchors = tree(textSize, "derived");
    const floor = num(str(textSize, "floor"));
    for (const role of roles.filter((r) => !(r in ramp))) {
      const expr = derived[`--text-${role}`] ?? "";
      const refs = [
        ...expr.matchAll(/var\(--text-([a-z-]+)\)(?: \* (\d+) \/ (\d+))?/g),
      ].filter((m) => m[1] !== "floor");
      const ref = refs[refs.length - 1];
      const anchor = ref?.[1] ?? "";
      const anchorM = num(str(tree(ramp, anchor), "M"));
      let size = anchorM * (ref?.[2] ? Number(ref[2]) / Number(ref[3]) : 1);
      if (expr.startsWith("max(")) size = Math.max(floor, size);
      expect(size, role).toBeCloseTo(
        num(str(tree(typography, role), "fontSize")),
        2,
      );
      const declared = anchors[role];
      if (typeof declared === "object")
        expect(anchor, role).toBe(str(declared, "anchor"));
    }
  });

  it("carries the step number, floor and reading measure", () => {
    expect(str(textSize, "default-step")).toBe("M");
    expect(light["--text-floor"]).toBe(str(textSize, "floor"));
    expect(light["--text-measure"]).toBe(str(textSize, "measure"));
    steps.forEach((step, i) => {
      expect(stepBlock(step)["--text-step"]).toBe(String(i + 1));
    });
  });
});

describe.skipIf(!hasDesign)("Gallery tokens: layout, shape, density", () => {
  it("defines the spacing scale and named dimensions", () => {
    for (const [key, value] of Object.entries(tree(design, "spacing"))) {
      const name = /^\d+$/.test(key) ? `--space-${key}` : `--layout-${key}`;
      expect(light[name], key).toBe(value);
    }
  });

  it("keeps every corner square except the round things", () => {
    const rounded = tree(design, "rounded");
    expect(light["--radius-s"]).toBe(str(rounded, "sm"));
    expect(light["--radius-m"]).toBe(str(rounded, "md"));
    expect(light["--radius-l"]).toBe(str(rounded, "lg"));
    expect(light["--radius-full"]).toBe(str(rounded, "full"));
  });

  it("switches density with data-density", () => {
    const d = tree(design, "density");
    const comfortable = tree(d, "comfortable");
    const tight = tree(d, "compact");
    expect(light["--layout-header-h"]).toBe(str(comfortable, "header"));
    expect(light["--layout-footer-h"]).toBe(str(comfortable, "footer"));
    expect(light["--layout-search-h"]).toBe(str(comfortable, "search"));
    expect(light["--layout-button-h"]).toBe(str(comfortable, "button"));
    expect(compact["--layout-header-h"]).toBe(str(tight, "header"));
    expect(compact["--layout-footer-h"]).toBe(str(tight, "footer"));
    expect(compact["--layout-search-h"]).toBe(str(tight, "search"));
    expect(compact["--layout-button-h"]).toBe(str(tight, "button"));
    expect(compact["--layout-count-badge-h"]).toBe(str(tight, "count-badge"));
  });
});

describe.skipIf(!hasDesign)("Gallery tokens: motion and Mur", () => {
  const motion = tree(design, "motion");

  it("matches the spring tokens in CSS and TS", () => {
    for (const name of ["snap", "settle", "travel", "exit"] as const) {
      const s = tree(motion, `spring-${name}`);
      expect(light[`--motion-spring-${name}`]).toBe(str(s, "settle"));
      expect(light[`--motion-spring-${name}-stiffness`]).toBe(
        str(s, "stiffness"),
      );
      expect(light[`--motion-spring-${name}-damping`]).toBe(str(s, "damping"));
      expect(motionSprings[name]).toEqual({
        settleMs: num(str(s, "settle")),
        stiffness: num(str(s, "stiffness")),
        damping: num(str(s, "damping")),
      });
    }
    expect(light["--motion-reduced"]).toBe(`${String(motionReducedMs)}ms`);
    expect(num(str(motion, "reduced"))).toBe(motionReducedMs);
    expect(motionStagger).toEqual({
      startMs: num(str(motion, "stagger-start")),
      stepMs: num(str(motion, "stagger-step")),
    });
  });

  it("matches the Gallery save-moment timings in CSS and TS", () => {
    const s = tree(motion, "save-gallery");
    const r = tree(s, "reduced");
    expect(saveGallery).toEqual({
      cutInMs: num(str(s, "cut-in")),
      dropMs: num(str(s, "drop")),
      holdUntilMs: num(str(s, "hold-until")),
      fadeOutMs: num(str(s, "fade-out")),
      totalMs: num(str(s, "total")),
      reduced: {
        fadeInMs: num(str(r, "fade-in")),
        holdMs: num(str(r, "hold")),
        fadeOutMs: num(str(r, "fade-out")),
        totalMs: num(str(r, "total")),
      },
    });
    expect(light["--motion-save-cut-in"]).toBe(str(s, "cut-in"));
    expect(light["--motion-save-drop"]).toBe(str(s, "drop"));
    expect(light["--motion-save-hold-until"]).toBe(str(s, "hold-until"));
    expect(light["--motion-save-fade-out"]).toBe(str(s, "fade-out"));
    expect(light["--motion-save-total"]).toBe(str(s, "total"));
    expect(light["--motion-save-reduced-fade-in"]).toBe(str(r, "fade-in"));
    expect(light["--motion-save-reduced-hold"]).toBe(str(r, "hold"));
    expect(light["--motion-save-reduced-fade-out"]).toBe(str(r, "fade-out"));
    expect(light["--motion-save-reduced-total"]).toBe(str(r, "total"));
  });

  it("matches Mur's palette, peel, sizes, peek and idle", () => {
    const mur = tree(tree(design, "companions"), "mur");
    const palette = tree(mur, "palette");
    const paletteDark = tree(mur, "palette-dark");
    for (const name of Object.keys(palette)) {
      expect(light[`--mur-${name}`]?.toLowerCase(), name).toBe(
        str(palette, name).toLowerCase(),
      );
    }
    for (const name of Object.keys(paletteDark)) {
      expect(dark[`--mur-${name}`]?.toLowerCase(), name).toBe(
        str(paletteDark, name).toLowerCase(),
      );
    }
    const curl = tree(mur, "peel-curl");
    expect(murPeelCurl).toEqual({
      asleep: num(str(curl, "asleep")),
      rest: num(str(curl, "rest")),
      listening: num(str(curl, "listening")),
      happy: num(str(curl, "happy")),
    });
    const sizes = tree(mur, "sizes");
    expect(murSizes).toEqual({
      tray: num(str(sizes, "tray")),
      railSlot: num(str(sizes, "rail-slot")),
      capture: num(str(sizes, "capture")),
      period: num(str(sizes, "period")),
      emptyState: num(str(sizes, "empty-state")),
    });
    const peek = tree(motion, "companion-peek");
    expect(companionPeek).toEqual({
      rise: num(str(peek, "rise")),
      stiffness: num(str(peek, "stiffness")),
      damping: num(str(peek, "damping")),
    });
    const idle = tree(motion, "companion-idle");
    expect(str(idle, "breath")).toBe("3% over 3.6s");
    expect(light["--companion-breath-scale"]).toBe("1.03");
    expect(light["--companion-breath-duration"]).toBe("3600ms");
    expect(str(idle, "blink")).toBe("every 6s");
    expect(light["--companion-blink-every"]).toBe("6000ms");
  });
});

describe.skipIf(!hasDesign)("Mur's colours", () => {
  it("every companion colour matches DESIGN.md", () => {
    const named = tree(tree(tree(design, "companions"), "mur"), "colors");
    expect(Object.keys(named).sort()).toEqual(Object.keys(COLORS).sort());
    for (const [id, hex] of Object.entries(named)) {
      expect(COLORS[id]?.body.toLowerCase(), id).toBe(
        (hex as string).toLowerCase(),
      );
    }
  });
});

describe("companion milestones (Wave 3A)", () => {
  it("maps lifetime captures to stages I-IV at the milestones", () => {
    const [, ii, iii, iv] = companionMilestones.stages;
    expect(
      [0, ii - 1, ii, iii, iv - 1, iv, 10_000].map(companionStage),
    ).toEqual([1, 1, 2, 3, 3, 4, 4]);
  });
});
