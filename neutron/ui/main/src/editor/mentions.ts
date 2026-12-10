/**
 * `#project` / `@person` / `@note` (Wave 4A, Rich Input Phase 3): the menu
 * rows the editor shows while typing a token, and the target a chip opens.
 * Both ask the host's `relations.*` index; the Markdown text stays the truth.
 */
import type { CommandValue, RelationKind } from "@neutron/contracts/lite";
import type { MainHost } from "../host.js";
import type { MentionChar, MentionItem } from "./extensions.js";
import { isMentionKey } from "./markdown.js";

/** What a chip (or a relation view) is about. */
export interface RelationTarget {
  kind: RelationKind;
  /** Lowercase tag or handle; a note's ULID. */
  key: string;
  /** Heading text: `#finance`, `@lina`, or the note's title. */
  label: string;
}

const MAX_ITEMS = 8;

const notesHint = (n: number) => `${String(n)} ${n === 1 ? "note" : "notes"}`;

/**
 * Menu rows for a typed `#query` / `@query`: known tags (or people and notes)
 * first, then the typed token itself when it is new. A failed lookup is just
 * an empty menu; typing still works.
 */
export async function suggestMentions(
  host: MainHost,
  char: MentionChar,
  query: string,
): Promise<MentionItem[]> {
  const ask = (kind: RelationKind) =>
    host
      .invoke("relations.suggest", { kind, prefix: query.slice(0, 64) })
      .then((v: CommandValue<"relations.suggest">) => v.items)
      .catch(() => []);
  const items: MentionItem[] = [];
  if (char === "#") {
    for (const s of await ask("project")) {
      items.push({ id: s.key, label: `#${s.key}`, hint: notesHint(s.count) });
    }
  } else {
    const [people, notes] = await Promise.all([ask("person"), ask("note")]);
    for (const s of notes) {
      items.push({ id: s.key, label: s.label, hint: "Note" });
    }
    for (const s of people) {
      if (!items.some((i) => i.id === s.key)) {
        items.push({ id: s.key, label: `@${s.key}`, hint: notesHint(s.count) });
      }
    }
  }
  const typed = query.toLowerCase();
  if (isMentionKey(char, query) && !items.some((i) => i.id === typed)) {
    items.push({
      id: query,
      label: `${char}${query}`,
      hint: char === "#" ? "New tag" : "New person",
    });
  }
  return items.slice(0, MAX_ITEMS);
}

/**
 * What a clicked chip opens: a tag's project, or for `@handle` the note whose
 * title answers to it (the host links it the same way), else the person.
 */
export async function chipTarget(
  host: MainHost,
  char: MentionChar,
  id: string,
): Promise<RelationTarget> {
  const key = id.toLowerCase();
  if (char === "#") return { kind: "project", key, label: `#${key}` };
  const notes = await host
    .invoke("relations.suggest", { kind: "note", prefix: key })
    .then((v) => v.items)
    .catch(() => []);
  const note = notes.find((n) => n.key === key && n.noteId !== undefined);
  return note?.noteId
    ? { kind: "note", key: note.noteId, label: note.label }
    : { kind: "person", key, label: `@${key}` };
}
