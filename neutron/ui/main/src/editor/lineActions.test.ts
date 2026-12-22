import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import { editorExtensions } from "./extensions.js";
import {
  lineActionsOf,
  lineRoleFor,
  linesAt,
  type LineAction,
} from "./lineActions.js";
import { parseMarkdown } from "./markdown.js";

const act = (id: string, lines: string[], done = false): LineAction => ({
  id,
  text: lines[0] ?? "",
  done,
  lines,
});

describe("lineActionsOf", () => {
  it("skips removed actions", () => {
    const got = lineActionsOf([
      { id: "a", text: "Keep", done: false, order: 0 },
      { id: "b", text: "Gone", done: false, order: 1, removed: true },
    ]);
    expect(got.map((a) => a.id)).toEqual(["a"]);
  });

  it("reads lines and falls back to the text", () => {
    const got = lineActionsOf([
      { id: "a", text: "Plan", done: false, order: 0, lines: ["Plan", "more"] },
      { id: "b", text: "Solo", done: false, order: 1, lines: ["only one"] },
      { id: "c", text: "Plain", done: true, order: 2 },
    ]);
    expect(got.map((a) => a.lines)).toEqual([
      ["Plan", "more"],
      ["Solo"],
      ["Plain"],
    ]);
  });
});

describe("lineRoleFor", () => {
  const a = act("a", ["Plan trip", "book flights", "pack"]);

  it("marks the first line and members", () => {
    expect(lineRoleFor("Plan trip", [a])).toEqual({ action: a, first: true });
    expect(lineRoleFor("pack", [a])).toEqual({ action: a, first: false });
    expect(lineRoleFor("other", [a])).toBeUndefined();
  });

  it("prefers an open action", () => {
    const done = act("d", ["Plan trip"], true);
    expect(lineRoleFor("Plan trip", [done, a])?.action.id).toBe("a");
    expect(lineRoleFor("Plan trip", [a, done])?.action.id).toBe("a");
  });
});

describe("linesAt", () => {
  const schema = getSchema(
    editorExtensions((s) => s, {
      items: () => Promise.resolve([]),
      render: () => ({}),
    }),
  );
  const docOf = (md: string) => Node.fromJSON(schema, parseMarkdown(md));

  it("finds a group's lines in order", () => {
    const doc = docOf("intro\n\n- Create deck:\n- [ ] intro\n- body\n\nbody");
    const at = linesAt(doc, ["Create deck:", "intro", "body"]);
    expect(at.map((p) => doc.nodeAt(p)?.textContent)).toEqual([
      "Create deck:",
      "intro",
      "body",
    ]);
    // The "intro" after "Create deck:", not the one before it.
    expect(at[1]).toBeGreaterThan(at[0] as number);
    expect(at[0]).toBeGreaterThan(doc.child(0).nodeSize);
    // The last "body" is the one right after, not the loose one at the end.
    expect(at[2]).toBeLessThan(
      doc.content.size - (doc.lastChild?.nodeSize ?? 0),
    );
  });

  it("skips a later line that is gone and finds the ones after it", () => {
    const doc = docOf("Create deck:\n- intro\n- body");
    const at = linesAt(doc, ["Create deck:", "gone", "body"]);
    expect(at.map((p) => doc.nodeAt(p)?.textContent)).toEqual([
      "Create deck:",
      "body",
    ]);
  });

  it("is empty when the first line is gone", () => {
    const doc = docOf("intro\n\nbody");
    expect(linesAt(doc, ["Create deck:", "intro"])).toEqual([]);
  });
});
