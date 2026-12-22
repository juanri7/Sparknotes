/**
 * The host's `body_lines.rs` reads lines from the same fixture, so a line's
 * plain text means one thing in the editor and in the host.
 */
import { readFileSync } from "node:fs";
import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { editorExtensions } from "./extensions.js";
import { lineText } from "./lineActions.js";
import { parseMarkdown } from "./markdown.js";

interface Case {
  md: string;
  text: string | null;
}

const cases = JSON.parse(
  readFileSync(
    new URL("../../../../contracts/fixtures/line-text.json", import.meta.url),
    "utf8",
  ),
) as Case[];

const schema = getSchema(
  editorExtensions((s) => s, {
    items: () => Promise.resolve([]),
    render: () => ({}),
  }),
);

describe("line text fixture", () => {
  it.each(cases)("$md", ({ md, text }) => {
    const doc = Node.fromJSON(schema, parseMarkdown(md));
    let got: string | null = null;
    doc.descendants((node) => {
      if (got === null && node.type.name === "paragraph") {
        got = lineText(node) || null;
      }
      return got === null;
    });
    expect(got).toBe(text);
  });
});
