/**
 * The fake host's actions commands mirror the host's (`actions.rs`,
 * `dispatcher.rs`), so the shell tests that lean on them test real behavior.
 */
import { describe, expect, it } from "vitest";
import type { NoteChanged } from "../host.js";
import { localDay } from "./due.js";
import { makeShellFake, note } from "./testHost.js";

const OLD = {
  id: "a0",
  text: "Old",
  done: false,
  order: 2,
  source: "enrich",
  later: 1,
};
const N = note(1, "Standup", "Call Bob", { meta: { actions: [OLD] } });

describe("the fake host's actions commands", () => {
  it("actions.create appends a manual action after the others and keeps theirs as they were", async () => {
    const fake = makeShellFake([N]);
    const changed: NoteChanged[] = [];
    fake.host.onNoteChanged((p) => changed.push(p));
    const item = await fake.host.invoke("actions.create", {
      noteId: N.id,
      text: "  Call Bob ",
      due: "2026-12-09",
    });
    expect(item).toMatchObject({
      noteId: N.id,
      noteTitle: "Standup",
      text: "Call Bob",
      done: false,
      order: 3,
      due: "2026-12-09",
    });
    const saved = fake.noteOf(N.id);
    expect(saved.rev).toBe(2);
    expect(saved.body).toBe("Call Bob");
    expect(saved.meta?.["actions"]).toEqual([
      OLD,
      {
        id: item.id,
        text: "Call Bob",
        done: false,
        order: 3,
        due: "2026-12-09",
        createdAt: localDay(),
        source: "manual",
      },
    ]);
    expect(changed).toEqual([{ noteId: N.id, rev: 2, change: "updated" }]);
  });

  it("actions.create starts a list and rejects empty text and bad dates", async () => {
    const fake = makeShellFake([note(2, "", "")]);
    const id = note(2, "", "").id;
    for (const bad of [
      { noteId: id, text: " \t " },
      { noteId: id, text: "x", due: "2026-02-30" },
    ]) {
      await expect(
        fake.host.invoke("actions.create", bad),
      ).rejects.toMatchObject({ error: { class: "io_failed" } });
    }
    expect(fake.noteOf(id).rev).toBe(1);
    const item = await fake.host.invoke("actions.create", {
      noteId: id,
      text: "Ship it",
    });
    expect(item.order).toBe(0);
    expect(item.due).toBeUndefined();
  });

  it("actions.create returns the open action with that text instead of a duplicate", async () => {
    const done = { id: "d0", text: "Call Bob", done: true, order: 0 };
    const n = note(3, "", "Call Bob", { meta: { actions: [done] } });
    const fake = makeShellFake([n]);
    const first = await fake.host.invoke("actions.create", {
      noteId: n.id,
      text: "Call Bob",
    });
    expect(first.id).not.toBe("d0");
    const changed: NoteChanged[] = [];
    fake.host.onNoteChanged((p) => changed.push(p));
    const again = await fake.host.invoke("actions.create", {
      noteId: n.id,
      text: " Call Bob ",
      due: "2026-12-09",
    });
    expect(again).toEqual(first);
    expect(changed).toEqual([]);
    expect(fake.noteOf(n.id).rev).toBe(2);
    expect(fake.noteOf(n.id).meta?.["actions"]).toHaveLength(2);
  });

  it("actions.toggle flips done and doneAt and keeps the other keys", async () => {
    const fake = makeShellFake([N]);
    const item = await fake.host.invoke("actions.toggle", {
      noteId: N.id,
      actionId: "a0",
      done: true,
    });
    expect(item).toMatchObject({ id: "a0", done: true });
    expect(item.doneAt).toBeTypeOf("string");
    const saved = fake.noteOf(N.id);
    expect(saved.rev).toBe(2);
    expect(saved.meta?.["actions"]).toEqual([
      { ...OLD, done: true, doneAt: item.doneAt },
    ]);
    await fake.host.invoke("actions.toggle", {
      noteId: N.id,
      actionId: "a0",
      done: false,
    });
    expect(fake.noteOf(N.id).meta?.["actions"]).toEqual([OLD]);
  });
});
