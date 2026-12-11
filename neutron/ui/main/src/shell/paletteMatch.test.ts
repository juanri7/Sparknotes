import { describe, expect, it } from "vitest";
import { matchLabel, parseQuery, rank } from "./paletteMatch.js";

const hit = (label: string, query: string): string | null => {
  const m = matchLabel(label, query);
  return m && label.slice(m.from, m.to);
};

describe("matchLabel", () => {
  it("highlights the contiguous substring, case-insensitively", () => {
    expect(hit("Enrich note", "en")).toBe("En");
    expect(hit("Open Settings", "SET")).toBe("Set");
    expect(hit("Generate summary", "enera")).toBe("enera");
  });

  it("ranks a prefix over a word start over the middle of a word", () => {
    expect(matchLabel("Enrich note", "en")?.tier).toBe(0);
    expect(matchLabel("Open Settings", "set")?.tier).toBe(1);
    expect(matchLabel("Reset text size", "set")?.tier).toBe(2);
  });

  it("finds several words anywhere and highlights only the first word", () => {
    const m = matchLabel("Enrich note", "note enrich");
    expect(m?.tier).toBe(3);
    expect(hit("Enrich note", "note enrich")).toBe("note");
  });

  it("finds letters in order but never highlights scattered ones", () => {
    // e-n-t are in "Enrich note", but only the run "En" sat together.
    expect(matchLabel("Enrich note", "ent")?.tier).toBe(4);
    expect(hit("Enrich note", "ent")).toBe("En");
    // No two letters together: found, nothing highlighted.
    const scattered = matchLabel("Open Chat", "oct");
    expect(scattered).not.toBeNull();
    expect(scattered?.from).toBe(scattered?.to);
  });

  it("matches nothing when a letter is missing, or with a blank query", () => {
    expect(matchLabel("Enrich note", "enz")).toBeNull();
    expect(matchLabel("Enrich note", "   ")).toBeNull();
  });

  it("can be strict, for labels that a search index already matched", () => {
    expect(matchLabel("Enrich note", "ent", { loose: false })).toBeNull();
    expect(hit("Enrich note", "note")).toBe("note");
  });
});

describe("parseQuery", () => {
  it("turns an Action: prefix into the Actions-only filter", () => {
    expect(parseQuery("Action: call")).toEqual({
      actionsOnly: true,
      query: "call",
    });
    expect(parseQuery("action:")).toEqual({ actionsOnly: true, query: "" });
    expect(parseQuery("actions: x")).toEqual({
      actionsOnly: true,
      query: "x",
    });
    expect(parseQuery("act")).toEqual({ actionsOnly: false, query: "act" });
    expect(parseQuery("go Action: x").actionsOnly).toBe(false);
  });
});

describe("rank", () => {
  const labels = ["Rename note", "Open Chat", "Enrich note", "Open Settings"];
  const ranked = (q: string) => rank(labels, q, (l) => l).map((r) => r.item);

  it("keeps everything, in order, for an empty query", () => {
    expect(ranked("")).toEqual(labels);
  });

  it("puts the best match first and drops what does not match", () => {
    expect(ranked("en")).toEqual([
      "Enrich note", // prefix
      "Rename note", // inside a word, earlier in the label than...
      "Open Chat", // ...these two, in label order among equals
      "Open Settings",
    ]);
    expect(ranked("chat")).toEqual(["Open Chat"]);
  });
});
