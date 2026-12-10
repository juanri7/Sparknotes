/** Small text helpers for rows and the reader's status line. English only in v1. */

const SHORT_DATE = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
});

const startOfDay = (ms: number): number => new Date(ms).setHours(0, 0, 0, 0);

/** A day as "Oct 4", with the year when it isn't this year's. */
export function dayLabel(t: number, now: number): string {
  const d = new Date(t);
  const label = SHORT_DATE.format(d);
  return d.getFullYear() === new Date(now).getFullYear()
    ? label
    : `${label} ${String(d.getFullYear())}`;
}

/** The date slot of a note row: now, 2m, 1h, Yesterday, Oct 4. */
export function dateSlot(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${String(m)}m`;
  if (m < 60 * 24) return `${String(Math.floor(m / 60))}h`;
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  return days === 1 ? "Yesterday" : dayLabel(t, now);
}

/** A note's local day (midnight, in ms): the key of its group in the list. */
export const dayOf = (iso: string): number => startOfDay(Date.parse(iso));

const WEEKDAY: Intl.DateTimeFormatOptions = {
  weekday: "short",
  month: "short",
  day: "numeric",
};
const WEEKDAY_DATE = new Intl.DateTimeFormat("en-US", WEEKDAY);
const WEEKDAY_DATE_YEAR = new Intl.DateTimeFormat("en-US", {
  ...WEEKDAY,
  year: "numeric",
});

/** A day header in the list: Today, Yesterday, Sat, Dec 5, or Fri, Dec 5, 2025. */
export function dayHeader(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const d = new Date(t);
  return (
    d.getFullYear() === new Date(now).getFullYear()
      ? WEEKDAY_DATE
      : WEEKDAY_DATE_YEAR
  ).format(d);
}

/** The reader's "Edited 1h ago". */
export function editedAgo(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const m = Math.floor(Math.max(0, now - t) / 60_000);
  if (m < 1) return "Edited just now";
  if (m < 60) return `Edited ${String(m)}m ago`;
  if (m < 60 * 24) return `Edited ${String(Math.floor(m / 60))}h ago`;
  const d = Math.floor(m / (60 * 24));
  return d < 7 ? `Edited ${String(d)}d ago` : `Edited ${dayLabel(t, now)}`;
}

/** The updater's "Last checked 3m ago": 12s ago, 3m ago, 2h ago, 1d ago. */
export function ageLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.floor(Math.max(0, now - t) / 1000);
  if (s < 2) return "just now";
  if (s < 60) return `${String(s)}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${String(h)}h ago` : `${String(Math.floor(h / 24))}d ago`;
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\([^)\n]+\)/g;

/** Replace inline Markdown images `![alt](url)` with `[image]` for compact previews. */
function cleanImageSyntax(text: string): string {
  return text.replace(MARKDOWN_IMAGE_RE, "[image]");
}

/** One line of body for a row preview; the row clamps it with an ellipsis. */
export function preview(body: string): string {
  return cleanImageSyntax(body.slice(0, 1000))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

/**
 * What a list row shows. Captures are saved without a title, so a
 * title-less note shows its first line as the title and the rest as the
 * preview, instead of a column of "Untitled".
 */
export function rowText(
  title: string,
  body: string,
): { title: string; body: string } {
  if (title.trim() !== "") return { title, body: preview(body) };
  const text = body.trim();
  if (text === "") return { title: "Untitled", body: "" };
  const nl = text.indexOf("\n");
  return nl === -1
    ? { title: cleanImageSyntax(text).trim() || "Untitled", body: "" }
    : {
        title: cleanImageSyntax(text.slice(0, nl)).trim() || "Untitled",
        body: preview(text.slice(nl + 1)),
      };
}

export const tagLabel = (tag: string): string =>
  tag.startsWith("#") ? tag : `#${tag}`;
