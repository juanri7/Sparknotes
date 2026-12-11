/**
 * Action due dates (wave 2): local calendar days as `YYYY-MM-DD`, the due
 * popovers' chips, and the label a due chip reads. Shared by the Actions view
 * and line to action. English only in v1.
 */
import { dayLabel } from "./format.js";

const pad = (n: number): string => String(n).padStart(2, "0");

/** The local calendar day of `d`, as `YYYY-MM-DD`. */
export function localDay(d = new Date()): string {
  return `${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local midnight of a `YYYY-MM-DD` day. */
export function dayOf(iso: string): Date {
  const [y = 1970, m = 1, d = 1] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

const plusDays = (d: Date, n: number): Date =>
  new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

/** Whole local days from `now`'s day to `day`; negative before it. */
export const daysFrom = (now: Date, day: Date): number =>
  Math.round((day.getTime() - plusDays(now, 0).getTime()) / 86_400_000);

const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "short" });
/** "Mon", "Tue", … */
export const weekday = (d: Date): string => WEEKDAY.format(d);

/** Today, Tomorrow, and Next week (the coming Monday, never today). */
export function dueChips(now = new Date()): { label: string; due: string }[] {
  return [
    { label: "Today", due: localDay(now) },
    { label: "Tomorrow", due: localDay(plusDays(now, 1)) },
    {
      label: "Next week",
      due: localDay(plusDays(now, (8 - now.getDay()) % 7 || 7)),
    },
  ];
}

/** Today, Tomorrow, Yesterday, 3d late, a weekday this week, else Dec 21. */
export function dueLabel(due: string, now = new Date()): string {
  const day = dayOf(due);
  const n = daysFrom(now, day);
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  if (n === -1) return "Yesterday";
  if (n < -1) return `${String(-n)}d late`;
  if (n < 7) return weekday(day);
  return dayLabel(day.getTime(), now.getTime());
}
