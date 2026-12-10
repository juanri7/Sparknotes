import { describe, expect, it } from "vitest";
import { applyBody, createNote } from "./index.js";

describe("core note domain", () => {
  it("creates a note at rev 1", () => {
    const note = createNote("n1", "hello", "2026-09-29T00:00:00Z");
    expect(note.rev).toBe(1);
    expect(note.body).toBe("hello");
  });

  it("applyBody bumps rev without mutating", () => {
    const before = createNote("n1", "hello", "2026-09-29T00:00:00Z");
    const after = applyBody(before, "world", "2026-09-29T00:00:01Z");
    expect(after.rev).toBe(2);
    expect(after.body).toBe("world");
    expect(before.body).toBe("hello");
    expect(before.rev).toBe(1);
  });
});
