/**
 * Action items (task 19, CAP-11/FR-23).
 *
 * In Neutron (current), "Actions" are action items extracted from notes by
 * enrichment — not user-created automations. They live in the note's
 * `meta["actions"]` as a JSON array and are surfaced in the Actions view
 * grouped by due date (TODAY / THIS WEEK / LATER / UNDATED).
 *
 * This module is pure (AD-2): no I/O, no DOM, no clock reads. The caller
 * supplies `today` / `now`. Grouping, toggle, reorder and filter are all
 * pure functions over `ActionItem[]`.
 */

export interface ActionItem {
  readonly id: string;
  readonly noteId: string;
  readonly text: string;
  /** Due date as `YYYY-MM-DD`, or undefined when undated. */
  readonly due?: string;
  readonly done: boolean;
  /** ISO timestamp of when it was marked done; undefined when not done. */
  readonly doneAt?: string;
  /** Position within its note's action list (stable order). */
  readonly order: number;
}

export type ActionGroup = "today" | "thisWeek" | "later" | "undated";

export interface GroupedActions {
  readonly today: readonly ActionItem[];
  readonly thisWeek: readonly ActionItem[];
  readonly later: readonly ActionItem[];
  readonly undated: readonly ActionItem[];
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a well-formed `YYYY-MM-DD` date (format only, not calendar). */
export function isDueDate(s: string): boolean {
  return DUE_RE.test(s);
}

/**
 * Parse action items from a note's meta map. Lenient: entries that are not
 * well-formed objects are skipped; missing optional fields get defaults.
 * Never throws — a corrupt meta must not break the Actions view.
 */
export function parseActionItems(
  noteId: string,
  meta: Record<string, unknown>,
): ActionItem[] {
  const raw = meta["actions"];
  if (!Array.isArray(raw)) return [];
  const explicitIds = new Set<string>();
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const rec = e as Record<string, unknown>;
    const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
    if (text === "") continue;
    if (typeof rec["id"] === "string" && rec["id"] !== "") {
      explicitIds.add(rec["id"]);
    }
  }
  const seenIds = new Set<string>();
  const items: ActionItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e: unknown = raw[i];
    if (typeof e !== "object" || e === null) continue;
    const rec = e as Record<string, unknown>;
    const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
    if (text === "") continue;
    const explicitId =
      typeof rec["id"] === "string" && rec["id"] !== "" ? rec["id"] : undefined;
    let id: string;
    if (explicitId !== undefined && !seenIds.has(explicitId)) {
      id = explicitId;
    } else {
      let candidateIdx = i;
      while (
        seenIds.has(`a${candidateIdx.toString()}`) ||
        explicitIds.has(`a${candidateIdx.toString()}`)
      ) {
        candidateIdx++;
      }
      id = `a${candidateIdx.toString()}`;
    }
    seenIds.add(id);
    const due =
      typeof rec["due"] === "string" && isDueDate(rec["due"])
        ? rec["due"]
        : undefined;
    const done = rec["done"] === true;
    const doneAt =
      typeof rec["doneAt"] === "string" && rec["doneAt"] !== ""
        ? rec["doneAt"]
        : undefined;
    const order =
      typeof rec["order"] === "number" && Number.isFinite(rec["order"])
        ? Math.floor(rec["order"])
        : i;
    const item: ActionItem = {
      id,
      noteId,
      text,
      done,
      order,
      ...(due !== undefined ? { due } : {}),
      ...(doneAt !== undefined ? { doneAt } : {}),
    };
    items.push(item);
  }
  return items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/** Serialize back to the `meta["actions"]` JSON shape. */
export function serializeActionItems(items: readonly ActionItem[]): unknown[] {
  return items.map((it) => {
    const o: Record<string, unknown> = {
      id: it.id,
      text: it.text,
      done: it.done,
      order: it.order,
    };
    if (it.due !== undefined) o["due"] = it.due;
    if (it.doneAt !== undefined) o["doneAt"] = it.doneAt;
    return o;
  });
}

/**
 * Group items by due date relative to `today` (`YYYY-MM-DD`):
 * - today: due <= today
 * - thisWeek: today < due <= today+7d
 * - later: due > today+7d
 * - undated: no due date
 *
 * Done items stay in their groups (the view may hide or dim them); they are
 * never cleared. Within a group, items sort by due date, then by order.
 */
export function groupActionItems(
  items: readonly ActionItem[],
  today: string,
): GroupedActions {
  const todayItems: ActionItem[] = [];
  const weekItems: ActionItem[] = [];
  const laterItems: ActionItem[] = [];
  const undatedItems: ActionItem[] = [];
  const weekEnd = addDays(today, 7);
  for (const it of items) {
    if (it.due === undefined) {
      undatedItems.push(it);
    } else if (it.due <= today) {
      todayItems.push(it);
    } else if (it.due <= weekEnd) {
      weekItems.push(it);
    } else {
      laterItems.push(it);
    }
  }
  const byDueOrder = (a: ActionItem, b: ActionItem) =>
    (a.due ?? "").localeCompare(b.due ?? "") ||
    a.order - b.order ||
    a.id.localeCompare(b.id);
  todayItems.sort(byDueOrder);
  weekItems.sort(byDueOrder);
  laterItems.sort(byDueOrder);
  undatedItems.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return {
    today: todayItems,
    thisWeek: weekItems,
    later: laterItems,
    undated: undatedItems,
  };
}

/** Add `n` days to a `YYYY-MM-DD` date. Pure calendar arithmetic on the string. */
export function addDays(date: string, n: number): string {
  const parts = date.split("-").map(Number);
  const y = parts[0] ?? 1970;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  const p = (v: number) => v.toString().padStart(2, "0");
  return `${dt.getUTCFullYear().toString()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

/**
 * Toggle an item's done state scoped to `(noteId, actionId)`. Returns a new
 * array (no mutation). Marking done stamps `doneAt`; unmarking clears it.
 */
export function toggleActionItem(
  items: readonly ActionItem[],
  noteId: string,
  actionId: string,
  done: boolean,
  now: string,
): ActionItem[] {
  return items.map((it) => {
    if (it.noteId !== noteId || it.id !== actionId) return it;
    if (done) return { ...it, done, doneAt: now };
    return {
      id: it.id,
      noteId: it.noteId,
      text: it.text,
      ...(it.due !== undefined ? { due: it.due } : {}),
      done,
      order: it.order,
    };
  });
}

/**
 * Move an item one step within its note's ordering, scoped to
 * `(noteId, actionId)`. `direction` is "up" or "down". Only items of the same
 * note are reordered, and dense sequential `order` values (`0..n-1`) are
 * assigned so equal-order ties always reorder cleanly. Returns a new array.
 */
export function reorderActionItem(
  items: readonly ActionItem[],
  noteId: string,
  actionId: string,
  direction: "up" | "down",
): ActionItem[] {
  // Neighbors within the same note, in current order.
  const sameNote = items
    .map((it, i) => ({ it, i }))
    .filter(({ it }) => it.noteId === noteId)
    .sort((a, b) => a.it.order - b.it.order || a.i - b.i);
  const pos = sameNote.findIndex(({ it }) => it.id === actionId);
  if (pos < 0) return [...items];
  const other = direction === "up" ? pos - 1 : pos + 1;
  if (other < 0 || other >= sameNote.length) return [...items];
  const reordered = [...sameNote];
  const currentEntry = reordered[pos];
  const swapEntry = reordered[other];
  if (currentEntry === undefined || swapEntry === undefined) return [...items];
  reordered[pos] = swapEntry;
  reordered[other] = currentEntry;

  const newOrderByIndex = new Map<number, number>();
  for (let order = 0; order < reordered.length; order++) {
    const entry = reordered[order];
    if (entry !== undefined) {
      newOrderByIndex.set(entry.i, order);
    }
  }

  return items.map((it, i) => {
    const nextOrder = newOrderByIndex.get(i);
    return nextOrder !== undefined ? { ...it, order: nextOrder } : it;
  });
}

/** Case-insensitive substring filter over item text. Empty query returns all. */
export function filterActionItems(
  items: readonly ActionItem[],
  query: string,
): ActionItem[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [...items];
  return items.filter((it) => it.text.toLowerCase().includes(needle));
}
