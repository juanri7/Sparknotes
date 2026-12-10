// @vitest-environment jsdom
/**
 * Note colors (Wave 2, F): the fake host mirrors the host's `note.set_color`
 * and the `colorNames` settings merge, so the shell tests run against the
 * same rules as `dispatcher.rs`.
 */
import { describe, expect, it } from "vitest";
import { makeShellFake, note } from "./testHost.js";

describe("the fake host mirrors note.set_color (F2)", () => {
  it("sets and clears meta.color, moves the rev, keeps updatedAt and the other meta", async () => {
    const n = note(1, "Standup", "body", { meta: { summary: "kept" } });
    const fake = makeShellFake([n]);
    const changed: unknown[] = [];
    fake.host.onNoteChanged((p) => changed.push(p));

    const set = await fake.host.invoke("note.set_color", {
      id: n.id,
      color: "teal",
    });
    expect(set.meta).toEqual({ summary: "kept", color: "teal" });
    expect(set.rev).toBe(2);
    expect(set.updatedAt).toBe(n.updatedAt);
    expect(changed).toEqual([{ noteId: n.id, rev: 2, change: "updated" }]);

    const cleared = await fake.host.invoke("note.set_color", {
      id: n.id,
      color: null,
    });
    expect(cleared.meta).toEqual({ summary: "kept" });
    expect(cleared.updatedAt).toBe(n.updatedAt);
    expect(fake.noteOf(n.id).meta).toEqual({ summary: "kept" });
  });

  it("merges colorNames name by name, like the host", async () => {
    const fake = makeShellFake();
    const { rev } = fake.settings;
    await fake.host.invoke("settings.update", {
      rev,
      patch: { colorNames: { orange: "Q1 launch", blue: "1:1s" } },
    });
    const saved = await fake.host.invoke("settings.update", {
      rev: rev + 1,
      patch: { colorNames: { orange: "" } },
    });
    expect(saved.colorNames).toEqual({ orange: "", blue: "1:1s" });
  });
});
