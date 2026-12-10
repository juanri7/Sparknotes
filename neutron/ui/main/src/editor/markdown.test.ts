import { describe, expect, it } from "vitest";
import type { JSONContent } from "@tiptap/core";
import {
  isMentionKey,
  parseInline,
  parseMarkdown,
  sameInline,
  serializeMarkdown,
  writeInline,
} from "./markdown.js";

const ID = "01K6ATT0000000000000000001";
const roundTrip = (md: string) => serializeMarkdown(parseMarkdown(md));

/** Drop the `md` source attributes: what the editor would hold after edits. */
function stripSources(node: JSONContent): JSONContent {
  const { attrs, content, ...rest } = node;
  const kept = attrs
    ? Object.fromEntries(Object.entries(attrs).filter(([k]) => k !== "md"))
    : undefined;
  return {
    ...rest,
    ...(kept && Object.keys(kept).length > 0 && { attrs: kept }),
    ...(content && { content: content.map(stripSources) }),
  };
}
const canonical = (md: string) =>
  serializeMarkdown(stripSources(parseMarkdown(md)));

/** Same blocks, and inline runs that read the same (`sameInline`). */
function sameDoc(a: JSONContent, b: JSONContent): boolean {
  const inline = (n: JSONContent) =>
    n.type === "paragraph" || n.type === "heading";
  if (a.type !== b.type) return false;
  const attrs = (n: JSONContent) =>
    JSON.stringify(Object.entries(n.attrs ?? {}).filter(([k]) => k !== "md"));
  if (attrs(a) !== attrs(b)) return false;
  if (inline(a)) return sameInline(a.content, b.content);
  const ca = a.content ?? [];
  const cb = b.content ?? [];
  return (
    ca.length === cb.length &&
    ca.every((n, i) => sameDoc(n, cb[i] as JSONContent))
  );
}

describe("round trip: a body that is never edited is written back byte for byte", () => {
  const bodies = [
    "",
    "hello",
    "hello\n",
    "line one\nline two",
    "a\n\n\nb\n\n",
    "  leading spaces\ttabs\t",
    "snake_case_name and file_name.txt",
    "2 * 3 * 4 = 24",
    "**bold** and *italic* and _under_ and __strong__ and ~~gone~~",
    "a\\*b and C:\\Users\\me and \\\\server\\share",
    "unbalanced ** stars * and ` tick",
    "# Heading\n## Sub *it*\n#hashtag is text",
    "- one\n- two\n  - nested\n    - deeper\n- three",
    "* star\n+ plus\n- dash",
    "1. first\n2. second\n3. third",
    "- [ ] todo\n- [x] done\n  - [ ] nested todo",
    "- \n- [ ] \n1. ",
    "```js\nconst x = 1;\n\n- not a list\n```\nafter",
    "```\nunclosed fence stays text",
    "see [docs](https://example.com/docs) now",
    `notes\n![image](neutron-asset://${ID})`,
    "![remote](https://example.com/x.png) stays text",
    "`code with ** stars` and ``a ` tick``",
    "\\- not a list\n\\# not a heading",
    "line\r\nwindows",
    "Ask @Lina about #Q3-budget. (#alpha), **#beta** @jo.doe.",
    "- [ ] ping @lina #Finance\nmail a@b.com, see https://x.test/#frag",
    "`#code` #42 C# \\#esc #é-café",
  ];
  for (const body of bodies) {
    it(JSON.stringify(body), () => {
      expect(roundTrip(body)).toBe(body.replace(/\r\n/g, "\n"));
    });
  }
});

describe("parsing", () => {
  it("keeps plain lines as one paragraph each, blank lines included", () => {
    const doc = parseMarkdown("a\n\nb");
    expect(doc.content?.map((n) => n.type)).toEqual([
      "paragraph",
      "paragraph",
      "paragraph",
    ]);
    expect(doc.content?.[1]?.content).toBeUndefined();
  });

  it("nests lists by indentation and splits on a change of kind", () => {
    const doc = parseMarkdown("- a\n  - [ ] b\n- c\n1. d");
    expect(doc.content?.map((n) => n.type)).toEqual([
      "bulletList",
      "orderedList",
    ]);
    const first = doc.content?.[0]?.content?.[0];
    expect(first?.content?.[1]?.type).toBe("taskList");
    expect(first?.content?.[1]?.content?.[0]?.attrs).toEqual({
      checked: false,
    });
  });

  it("reads emphasis the CommonMark way", () => {
    const marks = (s: string) =>
      parseInline(s).map((n) => [
        n.text ?? n.type,
        (n.marks ?? []).map((m) => m.type).sort(),
      ]);
    expect(marks("***x***")).toEqual([["x", ["bold", "italic"]]]);
    expect(marks("*a **b***")).toEqual([
      ["a ", ["italic"]],
      ["b", ["bold", "italic"]],
    ]);
    expect(marks("snake_case_word")).toEqual([["snake_case_word", []]]);
    expect(marks("~~x~~ ~y~")).toEqual([
      ["x", ["strike"]],
      [" ~y~", []],
    ]);
  });

  it("only turns neutron-asset image references into images", () => {
    expect(parseInline(`![a](neutron-asset://${ID})`)).toEqual([
      { type: "image", attrs: { src: `neutron-asset://${ID}`, alt: "a" } },
    ]);
    expect(parseInline("![a](https://x.test/i.png)")[0]?.type).toBe("text");
  });
});

describe("canonical writing (edited lines)", () => {
  const bodies = [
    "**bold** and *italic* and ~~strike~~",
    "**bold _and italic_** then `code`",
    "[**bold link**](https://a.test) and [plain](https://b.test)",
    "- [x] done\n  1. sub\n  2. sub two",
    "## Title with `code`",
    `![image](neutron-asset://${ID}) caption`,
  ];
  for (const body of bodies) {
    it(`reads back the same: ${JSON.stringify(body)}`, () => {
      const out = canonical(body);
      expect(sameDoc(parseMarkdown(out), parseMarkdown(body))).toBe(true);
      // ...and is a fixed point.
      expect(canonical(out)).toBe(out);
    });
  }

  it("normalizes alternate spellings only on the line that changed", () => {
    expect(canonical("__a__ _b_ [X]")).toBe("**a** *b* [X]");
    expect(canonical("- [X] done")).toBe("- [x] done");
    expect(canonical("1. a\n1. b")).toBe("1. a\n2. b");
  });

  it("escapes a delimiter only when the plain text would read differently", () => {
    const text = (t: string): JSONContent[] => [{ type: "text", text: t }];
    expect(writeInline(text("2 * 3"))).toBe("2 * 3");
    expect(writeInline(text("a *b* c"))).toBe("a \\*b\\* c");
    expect(sameInline(parseInline("a \\*b\\* c"), text("a *b* c"))).toBe(true);
  });

  it("keeps edge spaces outside emphasis so it reads back", () => {
    const nodes: JSONContent[] = [
      { type: "text", text: "bold ", marks: [{ type: "bold" }] },
      { type: "text", text: "plain" },
    ];
    expect(writeInline(nodes)).toBe("**bold** plain");
  });

  it("escapes a paragraph that would otherwise read as a block", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "- dash" }] },
        { type: "paragraph", content: [{ type: "text", text: "# hash" }] },
      ],
    };
    const out = serializeMarkdown(doc);
    expect(out).toBe("\\- dash\n\\# hash");
    expect(stripSources(parseMarkdown(out))).toEqual(doc);
  });
});

describe("fuzz: whatever the editor holds is written so it reads back", () => {
  // Deterministic PRNG (mulberry32): failures reproduce.
  function rng(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Words a note holds, delimiters and all; marks land on whole words, the
  // way toggling Bold or Italic over a selection does.
  const WORDS = [
    "note",
    "x_y",
    "2*3",
    "a~b",
    "C:\\dir",
    "[1]",
    "(see)",
    "end.",
    "`tick`",
    "*",
    "_",
    "é",
  ];
  const MARKS = ["bold", "italic", "strike", "code", "link"];

  it("2000 random lines of marked words", () => {
    const next = rng(42);
    const pick = <T>(xs: T[]) => xs[Math.floor(next() * xs.length)] as T;
    const failures: string[] = [];
    for (let n = 0; n < 2000; n++) {
      const nodes: JSONContent[] = [];
      const len = 1 + Math.floor(next() * 6);
      for (let k = 0; k < len; k++) {
        const marks = MARKS.filter(() => next() < 0.25).map((type) =>
          type === "link"
            ? { type, attrs: { href: "https://x.test" } }
            : { type },
        );
        if (k > 0) nodes.push({ type: "text", text: " " });
        const text = pick(WORDS);
        nodes.push({ type: "text", text, ...(marks.length > 0 && { marks }) });
      }
      const out = writeInline(nodes);
      if (!sameInline(parseInline(out), nodes)) failures.push(out);
    }
    expect(failures).toEqual([]);
  });
});

describe("editing one line leaves every other line's source alone", () => {
  it("re-emits untouched lines verbatim", () => {
    const body = "__keep__ this\n- *star* item\nchange me";
    const doc = parseMarkdown(body);
    const last = doc.content?.[2];
    if (!last) throw new Error("missing line");
    last.content = [
      { type: "text", text: "changed", marks: [{ type: "italic" }] },
    ];
    expect(serializeMarkdown(doc)).toBe(
      "__keep__ this\n- *star* item\n*changed*",
    );
  });
});

describe("#tags and @mentions (Wave 4A): the same token rules as the host", () => {
  /** `(sigil, lowercased key)` per chip, the way `relations.rs` reports them. */
  const tokens = (line: string) =>
    parseInline(line)
      .filter((n) => n.type === "mention")
      .map((n) => [
        String(n.attrs?.["mentionSuggestionChar"]),
        String(n.attrs?.["id"]).toLowerCase(),
      ]);

  it("matches relations.rs on edges, punctuation and trailing separators", () => {
    expect(tokens("(#alpha), **#beta** @jo.doe. @x_- #é-café")).toEqual([
      ["#", "alpha"],
      ["#", "beta"],
      ["@", "jo.doe"],
      ["@", "x"],
      ["#", "é-café"],
    ]);
    expect(
      tokens(
        "`#code` mail a@b.com https://x.test/#frag?u=@q #42 C# \\#escaped",
      ),
    ).toEqual([]);
    expect(tokens(`#${"a".repeat(65)}`)).toEqual([]);
  });

  it("keeps the typed case in the chip and writes the token back as typed", () => {
    const [chip] = parseInline("#Finance").filter((n) => n.type === "mention");
    expect(chip?.attrs).toEqual({
      id: "Finance",
      label: null,
      mentionSuggestionChar: "#",
    });
    expect(writeInline([chip ?? {}])).toBe("#Finance");
  });

  it("a typed token and its chip read the same, so neither forces a rewrite", () => {
    const chip = parseInline("ping @lina");
    expect(sameInline(chip, [{ type: "text", text: "ping @lina" }])).toBe(true);
  });

  it("knows which typed queries are whole tokens", () => {
    expect(isMentionKey("#", "q3-budget")).toBe(true);
    expect(isMentionKey("@", "jo.doe")).toBe(true);
    expect(isMentionKey("#", "2026")).toBe(false);
    expect(isMentionKey("#", "a b")).toBe(false);
    expect(isMentionKey("#", "trailing-")).toBe(false);
    expect(isMentionKey("#", "")).toBe(false);
  });
});
