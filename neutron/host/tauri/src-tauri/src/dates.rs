//! The due date a line names ("tomorrow", "by monday", "Dec 20").

use chrono::{Datelike, Duration, Months, NaiveDate};

const DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];
const MONTHS: [&str; 12] = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
];

/// The day `text` names, if it names one. Words match whole and ignore case;
/// when several phrases appear, the first in reading order wins.
pub fn due_in(text: &str, today: NaiveDate) -> Option<NaiveDate> {
    let mark = |c: char| matches!(c, '/' | '\'' | '\u{2019}');
    let lower = text.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !(c.is_alphanumeric() || mark(c)))
        .map(|w| w.trim_matches(mark))
        .filter(|w| !w.is_empty())
        .collect();
    (0..words.len()).find_map(|i| phrase_at(&words[i..], today))
}

/// Short weekdays that are never ordinary words.
const STRONG: [(&str, i64); 7] = [
    ("mon", 0),
    ("tue", 1),
    ("tues", 1),
    ("thu", 3),
    ("thur", 3),
    ("thurs", 3),
    ("fri", 4),
];
/// Short weekdays that are also words ("sat down"): only after by, on or next.
const WEAK: [(&str, i64); 3] = [("wed", 2), ("sat", 5), ("sun", 6)];
const NUMBERS: [&str; 12] = [
    "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
    "twelve",
];
/// After a fraction, these make it an amount ("1/2 cup"), not a date.
const AMOUNTS: [&str; 19] = [
    "cup",
    "cups",
    "tsp",
    "tbsp",
    "teaspoon",
    "teaspoons",
    "tablespoon",
    "tablespoons",
    "oz",
    "lb",
    "lbs",
    "inch",
    "inches",
    "mile",
    "miles",
    "hour",
    "hours",
    "hr",
    "hrs",
];

fn phrase_at(w: &[&str], today: NaiveDate) -> Option<NaiveDate> {
    let at = |n: usize| w.get(n).copied().unwrap_or("");
    let wd = i64::from(today.weekday().num_days_from_monday());
    let in_days = |n: i64| today + Duration::days(n);
    // Days from today to the next such weekday; 0 when it is today.
    let weekday = |s: &str, weak_ok: bool| day_index(s, weak_ok).map(|t| (t - wd).rem_euclid(7));
    let span = |n: &str, unit: &str| count(n).and_then(|n| span(today, n, unit));
    match (at(0), at(1), at(2), at(3)) {
        ("today" | "tonight" | "eod", ..) | ("this", "morning" | "afternoon" | "evening", ..) => {
            Some(today)
        }
        ("day", "after", "tomorrow", _) => Some(in_days(2)),
        ("tomorrow" | "tmrw" | "tmr", ..) => Some(in_days(1)),
        // Weeks run Monday to Sunday; "next week" is its Monday: punted to
        // first thing next week.
        ("week", "after", "next", _) => Some(in_days(14 - wd)),
        ("next", "week", ..) => Some(in_days(7 - wd)),
        ("next", "weekend", ..) => Some(in_days(12 - wd)),
        ("next", "month", ..) => today.checked_add_months(Months::new(1)),
        ("next", d, ..) => weekday(d, true).map(|n| in_days(if n == 0 { 7 } else { n })),
        ("end", "of", "month", _) | ("eom", ..) => today
            .with_day(1)?
            .checked_add_months(Months::new(1))?
            .pred_opt(),
        ("in", n, unit, _) if span(n, unit).is_some() => span(n, unit),
        (n, unit, "from", "now") if span(n, unit).is_some() => span(n, unit),
        ("this", "week", ..) | ("end", "of", "week", _) | ("eow", ..) => {
            Some(in_days((4 - wd).rem_euclid(7)))
        }
        ("this", "weekend", ..) | ("weekend", ..) => Some(in_days((5 - wd).max(0))),
        ("by" | "on", d, ..) if weekday(d, true).is_some() => weekday(d, true).map(in_days),
        (d, ..) if weekday(d, false).is_some() => weekday(d, false).map(in_days),
        (a, b, ..) => {
            if let (Some(m), Some(d)) = (month(a), day_number(b)) {
                next_occurrence(m, d, today)
            } else if let (Some(d), Some(m)) = (day_number(a), month(b)) {
                next_occurrence(m, d, today)
            } else if a == "24/7" || b == "of" || AMOUNTS.contains(&b) {
                None
            } else {
                slash_date(a, today)
            }
        }
    }
}

/// Monday 0 to Sunday 6, for a day's name or its short form.
fn day_index(s: &str, weak_ok: bool) -> Option<i64> {
    let short = |list: &[(&str, i64)]| list.iter().find(|(w, _)| *w == s).map(|(_, i)| *i);
    DAYS.iter()
        .position(|d| *d == s)
        .map(|i| i as i64)
        .or_else(|| short(&STRONG))
        .or_else(|| if weak_ok { short(&WEAK) } else { None })
}

/// "3", "three", "a": how many, one or more.
fn count(w: &str) -> Option<u32> {
    if matches!(w, "a" | "an") {
        return Some(1);
    }
    if (1..=3).contains(&w.len()) && w.bytes().all(|b| b.is_ascii_digit()) {
        return w.parse().ok().filter(|n| *n > 0);
    }
    NUMBERS.iter().position(|n| *n == w).map(|i| i as u32 + 1)
}

/// `n` days, weeks or months after `today`; a month past a short one ends on its last day.
fn span(today: NaiveDate, n: u32, unit: &str) -> Option<NaiveDate> {
    match unit {
        "day" | "days" => Some(today + Duration::days(n.into())),
        "week" | "weeks" => Some(today + Duration::weeks(n.into())),
        "month" | "months" => today.checked_add_months(Months::new(n)),
        _ => None,
    }
}

fn month(w: &str) -> Option<u32> {
    let i = MONTHS
        .iter()
        .position(|m| w == *m || w == &m[..3] || (w == "sept" && *m == "september"))?;
    Some(i as u32 + 1)
}

/// "20", "20th", "1st": a day of the month.
fn day_number(w: &str) -> Option<u32> {
    let digits = w.trim_end_matches(char::is_alphabetic);
    if !["", "st", "nd", "rd", "th"].contains(&&w[digits.len()..])
        || !digits.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    digits.parse().ok()
}

/// A month and day without a year mean the next time it comes round.
fn next_occurrence(month: u32, day: u32, today: NaiveDate) -> Option<NaiveDate> {
    (today.year()..today.year() + 5)
        .find_map(|y| NaiveDate::from_ymd_opt(y, month, day).filter(|d| *d >= today))
}

/// "a/b" and "a/b/yyyy": month/day, unless a is over 12 (then day/month).
fn slash_date(w: &str, today: NaiveDate) -> Option<NaiveDate> {
    let p: Vec<&str> = w.split('/').collect();
    if !(2..=3).contains(&p.len())
        || !p
            .iter()
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    let (a, b) = (p[0].parse::<u32>().ok()?, p[1].parse::<u32>().ok()?);
    let (m, d) = if a > 12 { (b, a) } else { (a, b) };
    match p.get(2) {
        Some(y) if y.len() == 4 => NaiveDate::from_ymd_opt(y.parse().ok()?, m, d),
        Some(_) => None,
        None => next_occurrence(m, d, today),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").expect("date")
    }

    #[test]
    fn due_in_reads_the_spec_phrases() {
        let today = day("2026-12-18"); // a Friday
        let cases = [
            ("read this tomorrow", "2026-12-19"),
            ("prepare report on it by monday", "2026-12-21"),
            ("Prepare dinner tonight", "2026-12-18"),
            ("call Bob friday", "2026-12-18"),
            ("call Bob next friday", "2026-12-25"),
            ("ship next week", "2026-12-21"),
            ("wrap up EOW", "2026-12-18"),
            ("clean garage this weekend", "2026-12-19"),
            ("send it Dec 20", "2026-12-20"),
            ("send it December 17", "2027-12-17"),
            ("pay rent 1/2", "2027-01-02"),
            ("file 31/12", "2026-12-31"),
            ("file 12/31/2026", "2026-12-31"),
            ("tmrw: book flights", "2026-12-19"),
            ("café mañana tomorrow 🎉", "2026-12-19"),
        ];
        for (text, due) in cases {
            assert_eq!(due_in(text, today), Some(day(due)), "{text}");
        }
    }

    #[test]
    fn due_in_ignores_lookalikes() {
        let today = day("2026-12-18");
        for text in [
            "Monday's notes",
            "mondays are slow",
            "sundays",
            "13/13",
            "明日までに送る",
            "sat down with Ana",
            "1/2 cup sugar",
            "3/4 of the budget",
            "24/7 support line",
            "sun is out",
            "in 0 days",
        ] {
            assert_eq!(due_in(text, today), None, "{text}");
        }
    }

    #[test]
    fn due_in_reads_the_new_phrases() {
        let today = day("2026-12-20"); // a Sunday
        let cases = [
            ("call mama next week", "2026-12-21"),
            ("call papa week after next", "2026-12-28"),
            ("call papa in 2 weeks", "2027-01-03"),
            ("dentist 7 weeks from now", "2027-02-07"),
            ("renew passport next month", "2027-01-20"),
            ("review budget in 3 months", "2027-03-20"),
            ("pay bills end of month", "2026-12-31"),
            ("wrap up eom", "2026-12-31"),
            ("pick up cake day after tomorrow", "2026-12-22"),
            ("hike next weekend", "2026-12-26"),
            ("send deck by fri", "2026-12-25"),
            ("lunch on sat", "2026-12-26"),
            ("lunch next sat", "2026-12-26"),
            ("call tue", "2026-12-22"),
            ("in a week", "2026-12-27"),
            ("in three days", "2026-12-23"),
            ("pay rent 1/2", "2027-01-02"),
        ];
        for (text, due) in cases {
            assert_eq!(due_in(text, today), Some(day(due)), "{text}");
        }
    }

    #[test]
    fn next_month_clamps() {
        assert_eq!(
            due_in("next month", day("2027-01-31")),
            Some(day("2027-02-28"))
        );
    }
}
