//! Action items (task 19, CAP-11/FR-23).
//!
//! "Actions" are action items in a note's `meta["actions"]`, a JSON array of
//! `{id, text, done, order, due?, doneAt?, createdAt?, source?}`. This module
//! parses them from `NoteRecord.meta`, groups the open ones by due date
//! against the local today (OVERDUE / DUE SOON / LATER / UNDATED), lists the
//! done ones (kept forever, newest first), and applies toggle / reorder /
//! due-date mutations.
//!
//! Pure logic over the meta JSON; the dispatcher owns persistence and passes
//! the time zone (`chrono::Local` in the app, a fixed offset in tests).

use std::collections::{HashMap, HashSet};

use chrono::TimeZone;
use serde_json::Value;

use crate::body_lines::{body_lines, LineKind};
use crate::contracts_gen::{ActionGroup, ActionItem, ActionItemDue, ActionsListValue, NoteColor};
use crate::dates::due_in;
use crate::detect::{detect, Candidate};
use crate::ports::NoteRecord;

/// The keys this module owns on an item; every other key (`createdAt`,
/// `source`, whatever a later writer adds) rides along in `extra`.
const OWNED_KEYS: [&str; 8] = [
    "id", "text", "due", "done", "doneAt", "order", "lines", "removed",
];

/// Set on an auto action whose date was read from its line: the date goes
/// with the line, unlike one a person set.
const LINE_DATED: &str = "dueFromLine";

/// One parsed action item, before contract shaping.
#[derive(Debug, Clone, Default)]
pub struct ParsedAction {
    pub id: String,
    pub text: String,
    pub due: Option<String>,
    pub done: bool,
    pub done_at: Option<String>,
    pub order: i64,
    /// The note lines a several-lines action stands for; empty means one
    /// line, its `text`.
    pub lines: Vec<String>,
    /// Taken out of the list by the user; kept so the line is not found again.
    pub removed: bool,
    /// The item's other keys, written back unchanged.
    pub extra: serde_json::Map<String, Value>,
}

impl ParsedAction {
    /// The first line the action stands for.
    pub fn first_line(&self) -> &str {
        self.lines.first().map_or(&self.text, |l| l.as_str())
    }

    /// Every line the action stands for.
    pub fn all_lines(&self) -> Vec<&str> {
        if self.lines.is_empty() {
            vec![self.text.as_str()]
        } else {
            self.lines.iter().map(String::as_str).collect()
        }
    }

    /// Who made the action (`auto`, `manual`, ...), when it says.
    pub fn source(&self) -> Option<&str> {
        self.extra.get("source").and_then(Value::as_str)
    }
}

/// Parse the `actions` array from a note's meta map. Lenient: malformed
/// entries are skipped; a missing or non-array `actions` yields [].
pub fn parse_meta_actions(meta: &serde_json::Map<String, Value>) -> Vec<ParsedAction> {
    let Some(arr) = meta.get("actions").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut items: Vec<ParsedAction> = arr
        .iter()
        .enumerate()
        .filter_map(|(i, v)| {
            let o = v.as_object()?;
            let text = o.get("text")?.as_str()?.trim().to_string();
            if text.is_empty() {
                return None;
            }
            let id = o
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&format!("a{i}"))
                .to_string();
            let due = o
                .get("due")
                .and_then(Value::as_str)
                .filter(|d| is_due_date(d))
                .map(str::to_string);
            let done = o.get("done").and_then(Value::as_bool).unwrap_or(false);
            let done_at = o
                .get("doneAt")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let order = o.get("order").and_then(Value::as_i64).unwrap_or(i as i64);
            // One entry is just the text again, so it is not kept.
            let lines: Vec<String> = o
                .get("lines")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|l| !l.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .filter(|l: &Vec<String>| l.len() >= 2)
                .unwrap_or_default();
            let removed = o.get("removed").and_then(Value::as_bool) == Some(true);
            let mut extra = o.clone();
            for k in OWNED_KEYS {
                extra.remove(k);
            }
            Some(ParsedAction {
                id,
                text,
                due,
                done,
                done_at,
                order,
                lines,
                removed,
                extra,
            })
        })
        .collect();
    items.sort_by(|a, b| a.order.cmp(&b.order).then(a.id.cmp(&b.id)));
    items
}

/// Serialize back to the `meta["actions"]` JSON shape.
pub fn serialize_meta_actions(items: &[ParsedAction]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|it| {
                let mut o = it.extra.clone();
                o.insert("id".to_string(), Value::String(it.id.clone()));
                o.insert("text".to_string(), Value::String(it.text.clone()));
                o.insert("done".to_string(), Value::Bool(it.done));
                o.insert("order".to_string(), Value::Number(it.order.into()));
                if let Some(d) = &it.due {
                    o.insert("due".to_string(), Value::String(d.clone()));
                }
                if let Some(dt) = &it.done_at {
                    o.insert("doneAt".to_string(), Value::String(dt.clone()));
                }
                if it.lines.len() >= 2 {
                    o.insert("lines".to_string(), serde_json::json!(it.lines));
                }
                if it.removed {
                    o.insert("removed".to_string(), Value::Bool(true));
                }
                Value::Object(o)
            })
            .collect(),
    )
}

fn is_due_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && s[..4].chars().all(|c| c.is_ascii_digit())
        && s[5..7].chars().all(|c| c.is_ascii_digit())
        && s[8..].chars().all(|c| c.is_ascii_digit())
}

/// `Err` unless `due` is absent or a real `YYYY-MM-DD` day (no Feb 30).
pub fn check_due(due: Option<&str>) -> Result<(), String> {
    match due {
        Some(d) if !is_due_date(d) || chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d").is_err() => {
            Err(format!("'{d}' is not a calendar date"))
        }
        _ => Ok(()),
    }
}

/// Derive `(YYYY-MM-DD, YYYY-MM-DDTHH:MM:SSZ)` from a single RFC 3339 instant
/// so date and time never split across UTC midnight.
pub fn utc_date_and_timestamp(now_iso: &str) -> (String, String) {
    let dt = chrono::DateTime::parse_from_rfc3339(now_iso)
        .map(|d| d.with_timezone(&chrono::Utc))
        .unwrap_or_else(|_| chrono::Utc::now());
    (
        dt.format("%Y-%m-%d").to_string(),
        dt.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
    )
}

/// The calendar day an RFC 3339 instant falls on in `tz`. An unreadable
/// instant counts as now.
pub fn local_date<Tz: TimeZone>(iso: &str, tz: &Tz) -> chrono::NaiveDate {
    chrono::DateTime::parse_from_rfc3339(iso)
        .map(|d| d.with_timezone(&chrono::Utc))
        .unwrap_or_else(|_| chrono::Utc::now())
        .with_timezone(tz)
        .date_naive()
}

/// `actions.list` over every note's items. Open items group by due date
/// against today in `tz`: overdue (before today), due soon (today through
/// today+6), later, undated; each group sorts by due date, then order. Done
/// items are kept forever and list newest `doneAt` first.
pub fn list_value<Tz: TimeZone>(notes: &[NoteRecord], now_iso: &str, tz: &Tz) -> ActionsListValue {
    let today = local_date(now_iso, tz);
    let soon_end = (today + chrono::Days::new(6)).to_string();
    let today = today.to_string();
    let mut groups = ActionGroup {
        overdue: Vec::new(),
        due_soon: Vec::new(),
        later: Vec::new(),
        undated: Vec::new(),
    };
    let mut done = Vec::new();
    for n in notes {
        for a in parse_meta_actions(&n.meta).iter().filter(|a| !a.removed) {
            let bucket = match a.due.as_deref() {
                _ if a.done => &mut done,
                None => &mut groups.undated,
                Some(d) if d < today.as_str() => &mut groups.overdue,
                Some(d) if d <= soon_end.as_str() => &mut groups.due_soon,
                Some(_) => &mut groups.later,
            };
            bucket.push(to_contract_public(n, a, tz));
        }
    }
    for g in [
        &mut groups.overdue,
        &mut groups.due_soon,
        &mut groups.later,
        &mut groups.undated,
    ] {
        g.sort_by(|a, b| a.due.cmp(&b.due).then(a.order.cmp(&b.order)));
    }
    done.sort_by_key(|a| std::cmp::Reverse(a.done_at));
    ActionsListValue { groups, done }
}

/// Shape a parsed action as the contract [`ActionItem`] for the note it lives
/// in. `createdAt` is the item's stored day, else the note's creation day in
/// `tz`.
pub fn to_contract_public<Tz: TimeZone>(
    note: &NoteRecord,
    a: &ParsedAction,
    tz: &Tz,
) -> ActionItem {
    ActionItem {
        // The note's colour; a value that is not a NoteColor is left out.
        color: note
            .meta
            .get("color")
            .and_then(Value::as_str)
            .and_then(|c| c.parse::<NoteColor>().ok()),
        created_at: a
            .extra
            .get("createdAt")
            .and_then(Value::as_str)
            .and_then(|s| s.parse().ok())
            .unwrap_or_else(|| {
                local_date(&note.created_at, tz)
                    .to_string()
                    .parse()
                    .expect("a NaiveDate prints as YYYY-MM-DD")
            }),
        done: a.done,
        done_at: a.done_at.as_deref().and_then(|s| {
            chrono::DateTime::parse_from_rfc3339(s)
                .ok()
                .map(|dt| dt.with_timezone(&chrono::Utc))
        }),
        due: a
            .due
            .as_deref()
            .and_then(|d| d.parse::<ActionItemDue>().ok()),
        id: a.id.parse().expect("parser guarantees a non-empty id"),
        lines: a
            .lines
            .iter()
            .map(|l| l.parse().expect("parser guarantees non-empty lines"))
            .collect(),
        note_id: note.id.parse().expect("note ids are ULIDs"),
        note_title: note.title.clone(),
        order: a.order,
        text: a.text.parse().expect("parser guarantees non-empty text"),
    }
}

/// Toggle an item's done state within a note's parsed actions.
/// Returns the updated item, or an error when the id is unknown.
pub fn toggle_in(
    items: &mut [ParsedAction],
    action_id: &str,
    done: bool,
    now: &str,
) -> Result<ParsedAction, String> {
    let it = items
        .iter_mut()
        .find(|a| a.id == action_id)
        .ok_or_else(|| format!("unknown action '{action_id}'"))?;
    it.done = done;
    it.done_at = if done { Some(now.to_string()) } else { None };
    Ok(it.clone())
}

/// Hide an item (`removed`) or bring it back. It stays in the note's meta, so
/// the rule that finds actions and Enrich both know the user dismissed it.
/// Returns the updated item, or an error when the id is unknown.
pub fn remove_in(
    items: &mut [ParsedAction],
    action_id: &str,
    removed: bool,
) -> Result<ParsedAction, String> {
    let it = items
        .iter_mut()
        .find(|a| a.id == action_id)
        .ok_or_else(|| format!("unknown action '{action_id}'"))?;
    it.removed = removed;
    Ok(it.clone())
}

/// Move an item one step within its ordering. Returns the updated item.
pub fn reorder_in(
    items: &mut [ParsedAction],
    action_id: &str,
    up: bool,
) -> Result<ParsedAction, String> {
    let idx = items
        .iter()
        .position(|a| a.id == action_id)
        .ok_or_else(|| format!("unknown action '{action_id}'"))?;
    let other = if up {
        idx.checked_sub(1)
    } else {
        idx.checked_add(1)
    };
    let Some(o) = other.filter(|&j| j < items.len()) else {
        return Ok(items[idx].clone());
    };
    items.swap(idx, o);
    for (i, item) in items.iter_mut().enumerate() {
        item.order = i as i64;
    }
    Ok(items[o].clone())
}

/// Set (`Some`, a `YYYY-MM-DD` day) or clear (`None`) an item's due date.
/// Returns the updated item, or an error when the id is unknown.
pub fn set_due_in(
    items: &mut [ParsedAction],
    action_id: &str,
    due: Option<&str>,
) -> Result<ParsedAction, String> {
    let it = items
        .iter_mut()
        .find(|a| a.id == action_id)
        .ok_or_else(|| format!("unknown action '{action_id}'"))?;
    it.due = due.map(str::to_string);
    it.extra.remove(LINE_DATED);
    Ok(it.clone())
}

/// Line to action (wave 2 E): append a manual action straight to the
/// `meta["actions"]` JSON. Existing items are never re-serialized, so their
/// keys (known or not) stay as they are. An open action with the same
/// trimmed text (case-sensitive, like a line's match) comes back instead of
/// a duplicate; a removed action never counts. With `lines` (two or more),
/// the action stands for those lines: it is always appended, and every open
/// action whose lines all lie inside them is folded into it. Without `due`,
/// it takes the first day its lines (or its text) name, read on `created_at`.
/// Returns the action's id and whether it was appended.
pub fn append_manual(
    meta: &mut serde_json::Map<String, Value>,
    text: &str,
    lines: Option<&[String]>,
    due: Option<&str>,
    created_at: &str,
) -> Result<(String, bool), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("action text is empty".to_string());
    }
    check_due(due)?;
    let lines: Option<Vec<&str>> = lines.map(|ls| {
        ls.iter()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect()
    });
    if lines.as_ref().is_some_and(|ls| ls.len() < 2) {
        return Err("a several-lines action needs two or more lines".to_string());
    }
    // No date given: the first day its lines (or its text) name, read today.
    let due = due.map(str::to_string).or_else(|| {
        let today = chrono::NaiveDate::parse_from_str(created_at, "%Y-%m-%d").ok()?;
        let from = lines.clone().unwrap_or_else(|| vec![text]);
        let day = from.iter().find_map(|l| due_in(l, today))?;
        Some(day.format("%Y-%m-%d").to_string())
    });
    let items = parse_meta_actions(meta);
    if lines.is_none() {
        if let Some(open) = items
            .iter()
            .find(|a| !a.done && !a.removed && a.text == text)
        {
            return Ok((open.id.clone(), false));
        }
    }
    let order = items.iter().map(|a| a.order).max().map_or(0, |m| m + 1);
    let id = ulid::Ulid::new().to_string();
    let mut item = serde_json::json!({
        "id": id, "text": text, "done": false, "order": order,
        "createdAt": created_at, "source": "manual"
    });
    if let Some(ls) = &lines {
        item["lines"] = serde_json::json!(ls);
    }
    if let Some(d) = due {
        item["due"] = Value::String(d);
    }
    // A non-array `actions` holds no items the parser would read.
    if !meta.get("actions").is_some_and(Value::is_array) {
        meta.insert("actions".to_string(), Value::Array(Vec::new()));
    }
    if let Some(Value::Array(raw)) = meta.get_mut("actions") {
        if let Some(ls) = &lines {
            // Folded items leave the raw array by id; the rest are untouched.
            let folded: HashSet<&str> = items
                .iter()
                .filter(|a| !a.done && !a.removed)
                .filter(|a| a.all_lines().iter().all(|l| ls.contains(l)))
                .map(|a| a.id.as_str())
                .collect();
            raw.retain(|v| {
                !v.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|i| folded.contains(i))
            });
        }
        raw.push(item);
    }
    Ok((id, true))
}

/// The lines an action keeps for a candidate: none for a single line.
fn group_lines(c: &Candidate) -> Vec<String> {
    if c.lines.len() >= 2 {
        c.lines.clone()
    } else {
        Vec::new()
    }
}

/// Keep a note's actions in step with its lines, in the same write as a
/// save: groups follow their block, new lines become auto actions, an open
/// auto action whose lines are gone is dropped, and a checkbox moves its
/// action. `prev` is the body this save replaces (None for a new note).
/// Returns true when `meta["actions"]` was rewritten; a note that changes
/// nothing is left as it was.
pub fn reconcile(
    meta: &mut serde_json::Map<String, Value>,
    body: &str,
    prev: Option<&str>,
    today: &str,
    done_at: &str,
) -> bool {
    let lines = body_lines(body);
    let cands = detect(&lines);
    let present: HashSet<&str> = lines
        .iter()
        .map(|l| l.text.as_str())
        .filter(|t| !t.is_empty())
        .collect();
    let mut items = parse_meta_actions(meta);
    let before = serialize_meta_actions(&items);

    // An open auto action follows the block it was found in, so it keeps its
    // id and place as the block is edited. Manual, done and removed actions
    // never follow; a block that starts with one of their lines is theirs.
    let follows = |it: &ParsedAction| it.source() == Some("auto") && !it.done && !it.removed;
    let fixed: HashSet<&str> = items
        .iter()
        .filter(|it| !follows(it))
        .flat_map(|it| it.all_lines())
        .collect();
    let mut by_first: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut by_line: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, it) in items.iter().enumerate().filter(|(_, it)| follows(it)) {
        by_first.entry(it.first_line()).or_default().push(i);
        for l in it.all_lines() {
            by_line.entry(l).or_default().push(i);
        }
    }
    let cands: Vec<&Candidate> = cands
        .iter()
        .filter(|c| !fixed.contains(c.lines[0].as_str()))
        .collect();
    // Pass A: same first line. Pass B: any line in common.
    let mut taken: HashSet<usize> = HashSet::new();
    let mut matched: Vec<Option<usize>> = vec![None; cands.len()];
    for pass_b in [false, true] {
        for (n, c) in cands.iter().enumerate() {
            if matched[n].is_some() {
                continue;
            }
            let hit = if pass_b {
                c.lines
                    .iter()
                    .filter_map(|l| by_line.get(l.as_str()))
                    .flatten()
                    .filter(|i| !taken.contains(i))
                    .min()
            } else {
                by_first
                    .get(c.lines[0].as_str())
                    .and_then(|v| v.iter().find(|i| !taken.contains(i)))
            };
            if let Some(&i) = hit {
                taken.insert(i);
                matched[n] = Some(i);
            }
        }
    }
    // The day a line names, read when an action is found and when its first
    // line changes; any other save leaves a date alone.
    let due_of = |line: &str| {
        let today = chrono::NaiveDate::parse_from_str(today, "%Y-%m-%d").ok()?;
        Some(due_in(line, today)?.format("%Y-%m-%d").to_string())
    };
    for (c, i) in cands.iter().zip(&matched) {
        if let Some(i) = i {
            if items[*i].first_line() != c.lines[0] {
                match due_of(&c.lines[0]) {
                    Some(d) => {
                        items[*i].due = Some(d);
                        items[*i].extra.insert(LINE_DATED.into(), Value::Bool(true));
                    }
                    // The words that set the date are gone: so is the date.
                    None if items[*i].extra.remove(LINE_DATED).is_some() => {
                        items[*i].due = None;
                    }
                    None => {}
                }
            }
            items[*i].text = c.title.clone();
            items[*i].lines = group_lines(c);
        }
    }
    // An undated one left over whose lines all sit in a found block (a header
    // typed above it) is part of that block's action now.
    let gathered: Vec<bool> = items
        .iter()
        .enumerate()
        .map(|(i, it)| {
            follows(it)
                && (it.due.is_none() || it.extra.contains_key(LINE_DATED))
                && !taken.contains(&i)
                && cands.iter().any(|c| {
                    it.all_lines()
                        .iter()
                        .all(|l| c.lines.iter().any(|cl| cl == l))
                })
        })
        .collect();
    let mut gathered = gathered.into_iter();
    items.retain(|_| !gathered.next().unwrap_or(false));

    // New lines become auto actions, unless any action already has them.
    let mut claimed: HashSet<String> = items
        .iter()
        .flat_map(|it| it.all_lines().into_iter().map(str::to_string))
        .collect();
    let mut order = items.iter().map(|a| a.order).max().map_or(0, |m| m + 1);
    for (c, _) in cands.iter().zip(&matched).filter(|(_, m)| m.is_none()) {
        if claimed.contains(&c.lines[0]) {
            continue;
        }
        claimed.extend(c.lines.iter().cloned());
        let mut extra = serde_json::Map::new();
        extra.insert("createdAt".to_string(), Value::String(today.to_string()));
        extra.insert("source".to_string(), Value::String("auto".to_string()));
        let due = due_of(&c.lines[0]);
        if due.is_some() {
            extra.insert(LINE_DATED.into(), Value::Bool(true));
        }
        items.push(ParsedAction {
            id: ulid::Ulid::new().to_string(),
            text: c.title.clone(),
            due,
            order,
            lines: group_lines(c),
            extra,
            ..Default::default()
        });
        order += 1;
    }

    // An untouched open auto action goes when its lines do.
    items.retain(|it| {
        it.source() != Some("auto")
            || it.done
            || it.removed
            || (it.due.is_some() && !it.extra.contains_key(LINE_DATED))
            || it.all_lines().iter().any(|l| present.contains(l))
    });

    // A checkbox decides its action's done state. An open box reopens only
    // when this save opened it: the line is new, or it was ticked before. An
    // action finished before boxes followed it keeps its open box.
    let prev_lines = prev.map(body_lines);
    let opened_now = |text: &str| {
        prev_lines.as_ref().is_none_or(|p| {
            p.iter()
                .find(|l| l.text == text)
                .is_none_or(|l| l.kind == LineKind::Task { checked: true })
        })
    };
    let mut by_text: HashMap<&str, usize> = HashMap::new();
    for (i, it) in items.iter().enumerate() {
        if !it.removed {
            by_text.entry(it.first_line()).or_insert(i);
        }
    }
    let boxes: Vec<(usize, bool, &str)> = lines
        .iter()
        .filter_map(|l| match l.kind {
            LineKind::Task { checked } => by_text
                .get(l.text.as_str())
                .map(|&i| (i, checked, l.text.as_str())),
            _ => None,
        })
        .collect();
    for (i, checked, text) in boxes {
        let it = &mut items[i];
        if checked && !it.done {
            it.done = true;
            it.done_at = Some(done_at.to_string());
        } else if !checked && it.done && opened_now(text) {
            it.done = false;
            it.done_at = None;
        }
    }

    let after = serialize_meta_actions(&items);
    if after == before {
        return false;
    }
    meta.insert("actions".to_string(), after);
    true
}

/// Keeps done actions (no longer removed), drops every other item, then
/// reconciles so the note's lines are found again. Returns the previous
/// `meta["actions"]` as JSON text ("[]" when absent), for `restore`.
pub fn reset(
    meta: &mut serde_json::Map<String, Value>,
    body: &str,
    today: &str,
    done_at: &str,
) -> String {
    let before = snapshot_of(meta);
    let mut items = parse_meta_actions(meta);
    items.retain(|it| it.done);
    for it in &mut items {
        it.removed = false;
    }
    meta.insert("actions".to_string(), serialize_meta_actions(&items));
    // The body doesn't change, so no box does: done actions stay done.
    reconcile(meta, body, Some(body), today, done_at);
    before
}

/// Marks every open action removed, so reconcile keeps their lines quiet.
/// Done actions are untouched. Returns the previous snapshot, like `reset`.
pub fn clear(meta: &mut serde_json::Map<String, Value>) -> String {
    let before = snapshot_of(meta);
    let mut items = parse_meta_actions(meta);
    for it in items.iter_mut().filter(|it| !it.done) {
        it.removed = true;
    }
    meta.insert("actions".to_string(), serialize_meta_actions(&items));
    before
}

/// Puts `snapshot` back as `meta["actions"]`; Err unless it is a JSON array.
/// Returns the replaced snapshot.
pub fn restore(
    meta: &mut serde_json::Map<String, Value>,
    snapshot: &str,
) -> Result<String, String> {
    let value: Value = serde_json::from_str(snapshot).map_err(|e| e.to_string())?;
    if !value.is_array() {
        return Err("the snapshot is not a list of actions".to_string());
    }
    let before = snapshot_of(meta);
    meta.insert("actions".to_string(), value);
    Ok(before)
}

fn snapshot_of(meta: &serde_json::Map<String, Value>) -> String {
    meta.get("actions")
        .map_or_else(|| "[]".to_string(), Value::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta_with(actions: Value) -> serde_json::Map<String, Value> {
        let mut m = serde_json::Map::new();
        m.insert("actions".to_string(), actions);
        m
    }

    #[test]
    fn parse_skips_malformed() {
        let m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Good", "due": "2026-09-30", "done": false, "order": 0},
            {"text": "  "},
            null,
            {"id": "a2", "text": "No due", "order": 1},
        ]));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, "a1");
        assert!(items[0].due.is_some());
        assert!(items[1].due.is_none());
    }

    /// Keys the parser doesn't own (`createdAt`, `source`, anything a later
    /// writer adds) ride through every mutation untouched.
    #[test]
    fn unknown_keys_round_trip_through_toggle_and_reorder() {
        let m = meta_with(serde_json::json!([
            {"id": "a1", "text": "First", "done": false, "order": 0,
             "createdAt": "2026-12-01", "source": "manual", "later": {"k": [1, 2]}},
            {"id": "a2", "text": "Second", "done": false, "order": 1, "source": "enrich"},
        ]));
        let mut items = parse_meta_actions(&m);
        toggle_in(&mut items, "a1", true, "2026-12-08T10:00:00Z").expect("toggle");
        reorder_in(&mut items, "a2", true).expect("reorder");
        set_due_in(&mut items, "a1", Some("2026-12-14")).expect("set due");
        let out = serialize_meta_actions(&items);
        let by_id = |id: &str| {
            out.as_array()
                .expect("array")
                .iter()
                .find(|v| v["id"] == id)
                .cloned()
                .expect("item")
        };
        let a1 = by_id("a1");
        assert_eq!(a1["createdAt"], "2026-12-01");
        assert_eq!(a1["source"], "manual");
        assert_eq!(a1["later"], serde_json::json!({"k": [1, 2]}));
        assert_eq!(a1["done"], true);
        assert_eq!(a1["due"], "2026-12-14");
        assert_eq!(by_id("a2")["source"], "enrich");
    }

    fn note(created_at: &str, actions: Value) -> NoteRecord {
        NoteRecord {
            id: "01ARZ3NDEKTSV4RRFFQ69G5FAV".to_string(),
            rev: 1,
            title: "Note".to_string(),
            body: String::new(),
            tags: vec![],
            meta: meta_with(actions),
            created_at: created_at.to_string(),
            updated_at: created_at.to_string(),
            legacy_id: None,
            content_hash: String::new(),
        }
    }

    fn ids(items: &[ActionItem]) -> Vec<&str> {
        items.iter().map(|i| i.id.as_str()).collect()
    }

    /// UTC−5, where 02:00 UTC on Dec 9 is still the evening of Dec 8.
    fn utc_minus_5() -> chrono::FixedOffset {
        chrono::FixedOffset::west_opt(5 * 3600).expect("valid offset")
    }

    #[test]
    fn groups_follow_the_local_date() {
        let n = note(
            "2026-11-01T00:00:00Z",
            serde_json::json!([
                {"id": "late", "text": "late", "due": "2026-12-07"},
                {"id": "today", "text": "today", "due": "2026-12-08"},
                {"id": "edge", "text": "edge", "due": "2026-12-14"},
                {"id": "later", "text": "later", "due": "2026-12-15"},
                {"id": "none", "text": "none"},
            ]),
        );
        // Dec 9, 02:00 UTC is Dec 8 locally: today runs through Dec 14.
        let v = list_value(
            std::slice::from_ref(&n),
            "2026-12-09T02:00:00Z",
            &utc_minus_5(),
        );
        assert_eq!(ids(&v.groups.overdue), ["late"]);
        assert_eq!(ids(&v.groups.due_soon), ["today", "edge"]);
        assert_eq!(ids(&v.groups.later), ["later"]);
        assert_eq!(ids(&v.groups.undated), ["none"]);
        // The same instant by the UTC calendar is Dec 9.
        let utc = list_value(&[n], "2026-12-09T02:00:00Z", &chrono::Utc);
        assert_eq!(ids(&utc.groups.overdue), ["late", "today"]);
        assert_eq!(ids(&utc.groups.due_soon), ["edge", "later"]);
    }

    #[test]
    fn color_is_the_notes_and_an_unknown_one_is_left_out() {
        let items = serde_json::json!([
            {"id": "open", "text": "open"},
            {"id": "done", "text": "done", "done": true, "doneAt": "2026-12-08T08:00:00Z"},
        ]);
        let colored = |color: Option<&str>| {
            let mut n = note("2026-11-01T00:00:00Z", items.clone());
            if let Some(c) = color {
                n.meta
                    .insert("color".to_string(), Value::String(c.to_string()));
            }
            let v = list_value(&[n], "2026-12-09T12:00:00Z", &chrono::Utc);
            (v.groups.undated[0].color, v.done[0].color)
        };
        assert_eq!(
            colored(Some("teal")),
            (Some(NoteColor::Teal), Some(NoteColor::Teal))
        );
        assert_eq!(colored(Some("plaid")), (None, None));
        assert_eq!(colored(None), (None, None));
    }

    #[test]
    fn done_items_stay_and_list_newest_first() {
        let n = note(
            "2026-11-01T00:00:00Z",
            serde_json::json!([
                {"id": "old", "text": "old", "done": true, "doneAt": "2026-09-29T23:00:00Z"},
                {"id": "open", "text": "open"},
                {"id": "new", "text": "new", "done": true, "doneAt": "2026-12-08T08:00:00Z",
                 "due": "2026-12-01"},
                {"id": "mid", "text": "mid", "done": true, "doneAt": "2026-11-15T08:00:00Z"},
            ]),
        );
        let v = list_value(&[n], "2026-12-09T12:00:00Z", &chrono::Utc);
        assert_eq!(ids(&v.done), ["new", "mid", "old"]);
        // Open groups hold open items only: done and due Dec 1 is not overdue.
        assert!(v.groups.overdue.is_empty());
        assert_eq!(ids(&v.groups.undated), ["open"]);
    }

    #[test]
    fn created_at_is_stored_else_the_notes_local_creation_day() {
        let n = note(
            "2026-12-09T02:00:00Z",
            serde_json::json!([
                {"id": "stored", "text": "s", "createdAt": "2026-12-01"},
                {"id": "bare", "text": "b"},
            ]),
        );
        let v = list_value(&[n], "2026-12-09T03:00:00Z", &utc_minus_5());
        let created = |id: &str| {
            v.groups
                .undated
                .iter()
                .find(|i| i.id.as_str() == id)
                .map(|i| i.created_at.to_string())
        };
        assert_eq!(created("stored").as_deref(), Some("2026-12-01"));
        assert_eq!(created("bare").as_deref(), Some("2026-12-08"));
    }

    #[test]
    fn set_due_sets_and_clears() {
        let m = meta_with(serde_json::json!([{"id": "a1", "text": "t"}]));
        let mut items = parse_meta_actions(&m);
        let set = set_due_in(&mut items, "a1", Some("2026-12-14")).expect("set");
        assert_eq!(set.due.as_deref(), Some("2026-12-14"));
        let cleared = set_due_in(&mut items, "a1", None).expect("clear");
        assert!(cleared.due.is_none());
        assert!(serialize_meta_actions(&items)[0].get("due").is_none());
        assert!(set_due_in(&mut items, "nope", None).is_err());
    }

    #[test]
    fn append_manual_keeps_existing_items_byte_for_byte() {
        let existing = serde_json::json!({
            "id": "a0", "text": "From Enrich", "done": true, "order": 4,
            "doneAt": "2026-12-01T10:00:00Z", "source": "enrich",
            "createdAt": "2026-11-30", "later": {"k": [1, 2]}
        });
        let before = serde_json::to_string(&existing).unwrap();
        let mut m = meta_with(serde_json::json!([existing]));
        m.insert("summary".to_string(), Value::String("kept".into()));

        let (id, _) = append_manual(
            &mut m,
            "  Call Bob  ",
            None,
            Some("2026-12-09"),
            "2026-12-08",
        )
        .expect("appends");

        let arr = m["actions"].as_array().expect("still an array");
        assert_eq!(arr.len(), 2);
        assert_eq!(serde_json::to_string(&arr[0]).unwrap(), before);
        assert_eq!(
            arr[1],
            serde_json::json!({
                "id": id, "text": "Call Bob", "done": false, "order": 5,
                "due": "2026-12-09", "createdAt": "2026-12-08", "source": "manual"
            })
        );
        assert_eq!(m["summary"], "kept");
    }

    #[test]
    fn append_manual_starts_a_missing_list_without_a_due() {
        let mut m = serde_json::Map::new();
        let (id, _) = append_manual(&mut m, "Ship it", None, None, "2026-12-08").expect("appends");
        assert!(!id.is_empty());
        assert_eq!(
            m["actions"],
            serde_json::json!([{
                "id": id, "text": "Ship it", "done": false, "order": 0,
                "createdAt": "2026-12-08", "source": "manual"
            }])
        );
    }

    #[test]
    fn append_manual_returns_the_open_action_with_the_same_text() {
        let mut m = meta_with(serde_json::json!([
            {"id": "d0", "text": "Call Bob", "done": true, "order": 0}
        ]));
        let (first, added) =
            append_manual(&mut m, "Call Bob", None, None, "2026-12-08").expect("ok");
        assert!(added, "a done action is no match");
        let (again, added) =
            append_manual(&mut m, " Call Bob ", None, Some("2026-12-09"), "2026-12-08")
                .expect("ok");
        assert_eq!((again.as_str(), added), (first.as_str(), false));
        let (other, added) =
            append_manual(&mut m, "call bob", None, None, "2026-12-08").expect("ok");
        assert!(added && other != first, "case-sensitive");
        assert_eq!(m["actions"].as_array().map(Vec::len), Some(3));
        assert!(m["actions"][1].get("due").is_none());
    }

    #[test]
    fn append_manual_reads_the_date_from_the_words() {
        let mut m = meta_with(serde_json::json!([]));
        append_manual(&mut m, "call mama next week", None, None, "2026-12-20").expect("ok");
        let lines = ["Plan:".to_string(), "ship by fri".to_string()];
        append_manual(&mut m, "Plan", Some(&lines), None, "2026-12-20").expect("ok");
        assert_eq!(m["actions"][0]["due"], "2026-12-21");
        assert_eq!(m["actions"][1]["due"], "2026-12-25");
    }

    #[test]
    fn append_manual_keeps_a_given_due() {
        let mut m = meta_with(serde_json::json!([]));
        append_manual(
            &mut m,
            "call mama next week",
            None,
            Some("2026-12-23"),
            "2026-12-20",
        )
        .expect("ok");
        assert_eq!(m["actions"][0]["due"], "2026-12-23");
    }

    #[test]
    fn append_manual_rejects_empty_text_and_bad_dates() {
        let mut m = meta_with(serde_json::json!([]));
        assert!(append_manual(&mut m, " \t ", None, None, "2026-12-08").is_err());
        assert!(append_manual(&mut m, "x", None, Some("2026-02-30"), "2026-12-08").is_err());
        assert!(append_manual(&mut m, "x", None, Some("2026-1-05"), "2026-12-08").is_err());
        assert_eq!(m["actions"], serde_json::json!([]));
    }

    fn three_lines() -> Vec<String> {
        ["Create deck:", "intro", "approach"]
            .map(String::from)
            .to_vec()
    }

    #[test]
    fn create_with_lines_folds_open_single_line_actions() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "intro", "done": false, "order": 0, "source": "auto"},
            {"id": "a2", "text": "elsewhere", "done": false, "order": 1, "source": "auto"}
        ]));
        let lines = three_lines();
        let (id, added) =
            append_manual(&mut m, "Create deck", Some(&lines), None, "2026-12-17").expect("ok");
        assert!(added);
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 2, "intro folded in: {items:?}");
        assert!(items.iter().all(|a| a.id != "a1"));
        let made = items.iter().find(|a| a.id == id).expect("new item");
        assert_eq!(made.lines, lines);
        assert_eq!(made.source(), Some("manual"));
        assert_eq!(made.order, 2);
    }

    #[test]
    fn create_with_lines_keeps_done_ones() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "intro", "done": true, "order": 0}
        ]));
        let lines = three_lines();
        append_manual(&mut m, "Create deck", Some(&lines), None, "2026-12-17").expect("ok");
        let items = parse_meta_actions(&m);
        assert!(items.iter().any(|a| a.id == "a1" && a.done));
        assert_eq!(items.len(), 2);
    }

    #[test]
    fn create_with_lines_folds_a_group_inside_the_selection() {
        let mut m = meta_with(serde_json::json!([
            {"id": "g1", "text": "intro", "done": false, "order": 0, "source": "auto",
             "lines": ["intro", "approach"]},
            {"id": "g2", "text": "intro", "done": false, "order": 1, "source": "auto",
             "lines": ["intro", "outside"]},
            {"id": "r1", "text": "approach", "done": false, "order": 2, "removed": true}
        ]));
        let lines = three_lines();
        append_manual(&mut m, "Create deck", Some(&lines), None, "2026-12-17").expect("ok");
        let ids: Vec<String> = parse_meta_actions(&m).into_iter().map(|a| a.id).collect();
        assert!(!ids.contains(&"g1".to_string()), "inside group folded");
        assert!(
            ids.contains(&"g2".to_string()),
            "a group reaching outside stays"
        );
        assert!(ids.contains(&"r1".to_string()), "removed stays");
    }

    #[test]
    fn create_with_fewer_than_two_lines_is_an_error() {
        let mut m = meta_with(serde_json::json!([]));
        let one = vec!["only".to_string()];
        let err = append_manual(&mut m, "x", Some(&one), None, "2026-12-17").unwrap_err();
        assert_eq!(err, "a several-lines action needs two or more lines");
        assert_eq!(m["actions"], serde_json::json!([]));
    }

    #[test]
    fn create_ignores_a_removed_action_with_the_same_text() {
        let mut m = meta_with(serde_json::json!([
            {"id": "r1", "text": "Video for FDE", "done": false, "order": 0, "removed": true}
        ]));
        let (id, added) =
            append_manual(&mut m, "Video for FDE", None, None, "2026-12-17").expect("ok");
        assert!(added && id != "r1");
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 2);
        assert!(items.iter().any(|a| a.id == "r1" && a.removed));
        assert!(items.iter().any(|a| a.id == id && !a.removed));
    }

    #[test]
    fn lines_and_removed_round_trip() {
        let item = serde_json::json!({"id":"a1","text":"Create deck","done":false,"order":0,
            "lines":["Create deck:","intro","approach"],"removed":true,"source":"auto","createdAt":"2026-12-17"});
        let meta = meta_with(serde_json::json!([item.clone()]));
        let parsed = parse_meta_actions(&meta);
        assert_eq!(parsed[0].lines, ["Create deck:", "intro", "approach"]);
        assert!(parsed[0].removed);
        assert_eq!(parsed[0].source(), Some("auto"));
        assert_eq!(serialize_meta_actions(&parsed), serde_json::json!([item]));
    }

    #[test]
    fn remove_sets_and_clears_the_flag() {
        let meta = meta_with(serde_json::json!([
            {"id":"a1","text":"Call Bob","done":false,"order":0,"source":"auto"}
        ]));
        let mut items = parse_meta_actions(&meta);
        assert!(remove_in(&mut items, "a1", true).unwrap().removed);
        assert!(items[0].removed);
        assert_eq!(serialize_meta_actions(&items)[0]["removed"], true);
        assert!(!remove_in(&mut items, "a1", false).unwrap().removed);
        assert!(serialize_meta_actions(&items)[0].get("removed").is_none());
        assert!(remove_in(&mut items, "nope", true).is_err());
    }

    #[test]
    fn a_single_entry_lines_reads_as_one_line() {
        let meta = meta_with(serde_json::json!([
            {"id":"a1","text":"Call Bob","lines":["x"],"removed":false,"order":0}
        ]));
        let parsed = parse_meta_actions(&meta);
        assert!(parsed[0].lines.is_empty() && !parsed[0].removed);
        assert_eq!(parsed[0].first_line(), "Call Bob");
        assert_eq!(parsed[0].all_lines(), ["Call Bob"]);
        let out = serialize_meta_actions(&parsed);
        assert!(out[0].get("lines").is_none() && out[0].get("removed").is_none());
    }

    #[test]
    fn list_skips_removed_actions() {
        let n = note(
            "2026-11-01T00:00:00Z",
            serde_json::json!([
                {"id": "gone", "text": "gone", "removed": true},
                {"id": "kept", "text": "kept"},
                {"id": "old", "text": "old", "removed": true, "done": true,
                 "doneAt": "2026-12-08T08:00:00Z"},
            ]),
        );
        let v = list_value(&[n], "2026-12-09T12:00:00Z", &chrono::Utc);
        assert_eq!(ids(&v.groups.undated), ["kept"]);
        assert_eq!(v.done.len(), 0);
    }

    #[test]
    fn list_items_carry_their_lines() {
        let n = note(
            "2026-11-01T00:00:00Z",
            serde_json::json!([
                {"id": "many", "text": "Create deck", "order": 0,
                 "lines": ["Create deck:", "intro", "approach"]},
                {"id": "one", "text": "Call Bob", "order": 1},
            ]),
        );
        let v = list_value(&[n], "2026-12-09T12:00:00Z", &chrono::Utc);
        let lines = |i: usize| -> Vec<&str> {
            v.groups.undated[i]
                .lines
                .iter()
                .map(|l| l.as_str())
                .collect()
        };
        assert_eq!(lines(0), ["Create deck:", "intro", "approach"]);
        assert!(lines(1).is_empty());
    }

    #[test]
    fn local_date_is_the_instant_in_local_time() {
        let at = "2026-12-08T23:30:00Z";
        let want = chrono::DateTime::parse_from_rfc3339(at)
            .unwrap()
            .with_timezone(&chrono::Local)
            .format("%Y-%m-%d")
            .to_string();
        assert_eq!(local_date(at, &chrono::Local).to_string(), want);
    }

    #[test]
    fn reorder_in_breaks_equal_order_ties() {
        let mut items = vec![
            ParsedAction {
                id: "a1".into(),
                text: "First".into(),
                due: None,
                done: false,
                done_at: None,
                extra: Default::default(),
                order: 0,
                lines: Vec::new(),
                removed: false,
            },
            ParsedAction {
                id: "a2".into(),
                text: "Second".into(),
                due: None,
                done: false,
                done_at: None,
                extra: Default::default(),
                order: 0,
                lines: Vec::new(),
                removed: false,
            },
            ParsedAction {
                id: "a3".into(),
                text: "Third".into(),
                due: None,
                done: false,
                done_at: None,
                extra: Default::default(),
                order: 0,
                lines: Vec::new(),
                removed: false,
            },
        ];

        let moved = reorder_in(&mut items, "a2", true).expect("reorder up");
        assert_eq!(moved.id, "a2");
        assert_eq!(moved.order, 0);
        assert_eq!(
            items
                .iter()
                .map(|i| (i.id.as_str(), i.order))
                .collect::<Vec<_>>(),
            vec![("a2", 0), ("a1", 1), ("a3", 2)]
        );

        let serialized = meta_with(serialize_meta_actions(&items));
        let reparsed = parse_meta_actions(&serialized);
        assert_eq!(
            reparsed.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            vec!["a2", "a1", "a3"]
        );

        let moved_down = reorder_in(&mut items, "a2", false).expect("reorder down");
        assert_eq!(moved_down.id, "a2");
        assert_eq!(moved_down.order, 1);
        assert_eq!(
            items
                .iter()
                .map(|i| (i.id.as_str(), i.order))
                .collect::<Vec<_>>(),
            vec![("a1", 0), ("a2", 1), ("a3", 2)]
        );
    }

    const TODAY: &str = "2026-12-17";
    const AT: &str = "2026-12-17T15:00:00Z";

    fn run(meta: &mut serde_json::Map<String, Value>, body: &str) -> bool {
        reconcile(meta, body, None, TODAY, AT)
    }

    /// A save that replaces `prev` with `body`.
    fn run_after(meta: &mut serde_json::Map<String, Value>, prev: &str, body: &str) -> bool {
        reconcile(meta, body, Some(prev), TODAY, AT)
    }

    fn texts(meta: &serde_json::Map<String, Value>) -> Vec<String> {
        parse_meta_actions(meta)
            .into_iter()
            .map(|a| a.text)
            .collect()
    }

    #[test]
    fn reconcile_adds_auto_actions_for_new_lines() {
        let mut m = serde_json::Map::new();
        let body = "Notes from Monday sync\n- Research competitor onboarding\n- Legal is reviewing the contract\n- Video for FDE";
        assert!(run(&mut m, body));
        assert_eq!(
            texts(&m),
            ["Research competitor onboarding", "Video for FDE"]
        );
        let items = parse_meta_actions(&m);
        for it in &items {
            assert_eq!(it.source(), Some("auto"));
            assert_eq!(it.extra["createdAt"], TODAY);
            assert!(!it.done);
        }
        assert_ne!(items[0].id, items[1].id);
    }

    fn due_of(meta: &serde_json::Map<String, Value>) -> Vec<Option<String>> {
        parse_meta_actions(meta)
            .into_iter()
            .map(|a| a.due)
            .collect()
    }

    #[test]
    fn reconcile_dates_a_new_auto_action() {
        let mut m = serde_json::Map::new();
        reconcile(&mut m, "- read this tomorrow", None, "2026-12-18", AT);
        assert_eq!(due_of(&m), [Some("2026-12-19".to_string())]);
    }

    #[test]
    fn reconcile_dates_a_line_when_its_text_changes() {
        let mut m = serde_json::Map::new();
        let at = |m: &mut serde_json::Map<String, Value>, body: &str, today: &str| {
            reconcile(m, body, None, today, AT);
        };
        at(&mut m, "Prepare dinner:\n- buy fish", "2026-12-18");
        assert_eq!(due_of(&m), [None]);
        let id = parse_meta_actions(&m)[0].id.clone();

        at(&mut m, "Prepare dinner tonight:\n- buy fish", "2026-12-18");
        assert_eq!(due_of(&m), [Some("2026-12-18".to_string())]);
        assert_eq!(parse_meta_actions(&m)[0].id, id);

        // The same body a day later is not re-read.
        at(&mut m, "Prepare dinner tonight:\n- buy fish", "2026-12-19");
        assert_eq!(due_of(&m), [Some("2026-12-18".to_string())]);
    }

    #[test]
    fn reconcile_keeps_a_hand_set_date_until_the_line_names_one() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Prepare dinner", "due": "2026-12-30", "done": false,
             "order": 0, "source": "auto", "lines": ["Prepare dinner:", "buy fish"]}
        ]));
        reconcile(
            &mut m,
            "Prepare the dinner:\n- buy fish",
            None,
            "2026-12-18",
            AT,
        );
        assert_eq!(due_of(&m), [Some("2026-12-30".to_string())]);
        reconcile(
            &mut m,
            "Prepare dinner tomorrow:\n- buy fish",
            None,
            "2026-12-18",
            AT,
        );
        assert_eq!(due_of(&m), [Some("2026-12-19".to_string())]);
        assert_eq!(parse_meta_actions(&m)[0].id, "a1");
    }

    #[test]
    fn reconcile_clears_a_word_date_when_the_line_drops_it() {
        let mut m = serde_json::Map::new();
        reconcile(
            &mut m,
            "Prepare dinner tomorrow:\n- buy fish",
            None,
            "2026-12-18",
            AT,
        );
        assert_eq!(due_of(&m), [Some("2026-12-19".to_string())]);
        reconcile(
            &mut m,
            "Prepare dinner:\n- buy fish",
            None,
            "2026-12-18",
            AT,
        );
        assert_eq!(due_of(&m), [None]);
    }

    #[test]
    fn a_date_read_from_a_line_goes_with_the_line() {
        let mut m = serde_json::Map::new();
        reconcile(&mut m, "- Call Bob tomorrow", None, "2026-12-18", AT);
        reconcile(&mut m, "- Call Bob tomorrow at 5", None, "2026-12-18", AT);
        assert_eq!(texts(&m), ["Call Bob tomorrow at 5"]);
        reconcile(&mut m, "nothing", None, "2026-12-18", AT);
        assert!(texts(&m).is_empty());
    }

    #[test]
    fn a_date_set_by_hand_keeps_its_action() {
        let mut m = serde_json::Map::new();
        reconcile(&mut m, "- Call Bob tomorrow", None, "2026-12-18", AT);
        let mut items = parse_meta_actions(&m);
        let id = items[0].id.clone();
        set_due_in(&mut items, &id, Some("2026-12-30")).expect("set");
        m.insert("actions".to_string(), serialize_meta_actions(&items));
        reconcile(&mut m, "nothing", None, "2026-12-18", AT);
        assert_eq!(texts(&m), ["Call Bob tomorrow"]);
    }

    #[test]
    fn reconcile_is_idempotent() {
        let mut m = serde_json::Map::new();
        let body = "- Research competitor onboarding\n- Video for FDE";
        assert!(run(&mut m, body));
        let before = m.clone();
        assert!(!run(&mut m, body));
        assert_eq!(m, before);
    }

    #[test]
    fn reconcile_leaves_a_note_without_actions_untouched() {
        let mut m = serde_json::Map::new();
        assert!(!run(&mut m, "Groceries:\n- milk\n- eggs"));
        assert!(!m.contains_key("actions"));
    }

    #[test]
    fn a_pasted_article_finds_no_actions() {
        let article = "\
Managers must make time for one-on-ones every week. Start by writing down what each person needs to grow. It sounds simple, but most teams skip it.

Start by writing down the three goals you care about most this quarter. Then share them with your team and ask what they need to hit them.

Good feedback should be specific and timely. Review the last week with each report and name one thing that went well. Waiting too long makes it stale.

Plan the next quarter with the whole team in the room! Everyone should know what success looks like before the work starts.

Teams that write their plans down should expect fewer surprises, because everyone can see the same page and argue about it before the work starts rather than after.

You need to protect your focus time. Block two hours each morning and treat it like a meeting with your most important client.";
        let mut m = serde_json::Map::new();
        assert!(!run(&mut m, article));
        assert!(!m.contains_key("actions"));
    }

    #[test]
    fn a_line_that_already_has_an_action_is_not_added_again() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Video for FDE", "done": true, "order": 0, "source": "manual"}
        ]));
        run(&mut m, "- Video for FDE");
        assert_eq!(parse_meta_actions(&m).len(), 1);
    }

    #[test]
    fn a_removed_line_stays_quiet() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Video for FDE", "done": false, "order": 0,
             "source": "auto", "removed": true}
        ]));
        assert!(!run(&mut m, "- Video for FDE"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert!(items[0].removed);
    }

    #[test]
    fn deleting_a_line_drops_its_open_auto_action() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Book a room", "done": false, "order": 0, "source": "auto"}
        ]));
        assert!(run(&mut m, "nothing here"));
        assert!(parse_meta_actions(&m).is_empty());
    }

    #[test]
    fn an_auto_action_with_a_due_date_survives_its_line() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Book a room", "done": false, "order": 0,
             "source": "auto", "due": "2026-12-20"}
        ]));
        assert!(!run(&mut m, "nothing here"));
        assert_eq!(parse_meta_actions(&m).len(), 1);
    }

    #[test]
    fn done_and_manual_actions_survive_their_lines() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Book a room", "done": true, "order": 0, "source": "auto"},
            {"id": "a2", "text": "Call Sam", "done": false, "order": 1, "source": "manual"}
        ]));
        assert!(!run(&mut m, ""));
        assert_eq!(parse_meta_actions(&m).len(), 2);
    }

    #[test]
    fn an_auto_group_follows_its_block() {
        let mut m = meta_with(serde_json::json!([
            {"id": "g1", "text": "Create deck", "done": false, "order": 0,
             "source": "auto", "lines": ["Create deck:", "intro"]}
        ]));
        assert!(run(&mut m, "Create deck:\n- intro\n- approach"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "g1");
        assert_eq!(items[0].lines, ["Create deck:", "intro", "approach"]);
    }

    #[test]
    fn a_header_typed_first_becomes_the_group() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Create deck:", "done": false, "order": 0, "source": "auto"}
        ]));
        assert!(run(&mut m, "Create deck:\n- intro"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "a1");
        assert_eq!(items[0].text, "Create deck");
        assert_eq!(items[0].lines, ["Create deck:", "intro"]);
    }

    #[test]
    fn a_group_whose_children_go_keeps_its_id() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Create deck", "done": false, "order": 0,
             "source": "auto", "lines": ["Create deck:", "intro"]}
        ]));
        assert!(run(&mut m, "Create deck:"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "a1");
        assert_eq!(items[0].text, "Create deck:");
        assert!(items[0].lines.is_empty());
        assert!(m["actions"][0].get("lines").is_none());
    }

    #[test]
    fn a_renamed_header_keeps_the_group() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Create deck", "done": false, "order": 0,
             "source": "auto", "lines": ["Create deck:", "intro", "approach"]}
        ]));
        assert!(run(&mut m, "Create slides:\n- intro\n- approach"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "a1");
        assert_eq!(items[0].text, "Create slides");
        assert_eq!(items[0].lines, ["Create slides:", "intro", "approach"]);
    }

    #[test]
    fn a_line_indented_under_a_header_joins_the_group() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Draft intro", "done": false, "order": 0, "source": "auto"}
        ]));
        assert!(run(&mut m, "Create deck:\n- Draft intro"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "a1");
        assert_eq!(items[0].text, "Create deck");
        assert_eq!(items[0].lines, ["Create deck:", "Draft intro"]);
    }

    #[test]
    fn two_groups_sharing_a_child_keep_their_ids() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Create deck", "done": false, "order": 0,
             "source": "auto", "lines": ["Create deck:", "review"]},
            {"id": "a2", "text": "Write report", "done": false, "order": 1,
             "source": "auto", "lines": ["Write report:", "review"]}
        ]));
        run(&mut m, "Write report:\n- review\n\nCreate deck:\n- review");
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 2);
        assert_eq!(
            (items[0].id.as_str(), items[0].text.as_str()),
            ("a1", "Create deck")
        );
        assert_eq!(
            (items[1].id.as_str(), items[1].text.as_str()),
            ("a2", "Write report")
        );
    }

    #[test]
    fn a_header_typed_above_auto_lines_gathers_them_into_one_action() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Book a room", "done": false, "order": 0, "source": "auto"},
            {"id": "a2", "text": "Send invite", "done": false, "order": 1, "source": "auto"}
        ]));
        assert!(run(&mut m, "Plan offsite:\n- Book a room\n- Send invite"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "Plan offsite");
        assert_eq!(
            items[0].lines,
            ["Plan offsite:", "Book a room", "Send invite"]
        );
        assert!(!items[0].done);
    }

    #[test]
    fn a_dated_line_still_joins_a_header_typed_above_it() {
        let mut m = serde_json::Map::new();
        run(&mut m, "- Book a room\n- Send invite tomorrow");
        assert_eq!(parse_meta_actions(&m).len(), 2);
        run(
            &mut m,
            "Plan offsite:\n- Book a room\n- Send invite tomorrow",
        );
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "Plan offsite");
    }

    #[test]
    fn a_dated_auto_line_stays_its_own_action_under_a_new_header() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Book a room", "done": false, "order": 0, "source": "auto"},
            {"id": "a2", "text": "Send invite", "done": false, "order": 1,
             "source": "auto", "due": "2026-12-20"}
        ]));
        run(&mut m, "Plan offsite:\n- Book a room\n- Send invite");
        let items = parse_meta_actions(&m);
        assert_eq!(
            items.iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            ["a1", "a2"]
        );
        assert_eq!(items[1].text, "Send invite");
    }

    #[test]
    fn a_manual_header_is_not_followed() {
        let mut m = meta_with(serde_json::json!([
            {"id": "m1", "text": "Create deck:", "done": false, "order": 0, "source": "manual"}
        ]));
        assert!(!run(&mut m, "Create deck:\n- intro"));
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "m1");
        assert!(items[0].lines.is_empty());
    }

    #[test]
    fn a_ticked_box_marks_its_action_done() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Send invoice", "done": false, "order": 0, "source": "auto"}
        ]));
        assert!(run(&mut m, "- [x] Send invoice"));
        let items = parse_meta_actions(&m);
        assert!(items[0].done);
        assert_eq!(items[0].done_at.as_deref(), Some(AT));
    }

    #[test]
    fn an_unticked_box_reopens_its_action() {
        let mut m = meta_with(serde_json::json!([
            {"id": "a1", "text": "Send invoice", "done": true, "doneAt": AT,
             "order": 0, "source": "auto"}
        ]));
        assert!(run(&mut m, "- [ ] Send invoice"));
        let items = parse_meta_actions(&m);
        assert!(!items[0].done);
        assert!(items[0].done_at.is_none());
    }

    fn done_send_invoice() -> serde_json::Map<String, Value> {
        meta_with(serde_json::json!([
            {"id": "a1", "text": "Send invoice", "done": true, "doneAt": AT,
             "order": 0, "source": "manual"}
        ]))
    }

    #[test]
    fn an_untouched_open_box_leaves_its_done_action_done() {
        let mut m = done_send_invoice();
        assert!(!run_after(
            &mut m,
            "- [ ] Send invoice",
            "- [ ] Send invoice\n- more"
        ));
        let items = parse_meta_actions(&m);
        assert!(items[0].done);
        assert_eq!(items[0].done_at.as_deref(), Some(AT));
    }

    #[test]
    fn a_box_unticked_in_this_save_reopens_its_action() {
        let mut m = done_send_invoice();
        assert!(run_after(
            &mut m,
            "- [x] Send invoice",
            "- [ ] Send invoice"
        ));
        let items = parse_meta_actions(&m);
        assert!(!items[0].done);
        assert!(items[0].done_at.is_none());
    }

    #[test]
    fn a_new_open_box_reopens_its_action() {
        let mut m = done_send_invoice();
        assert!(run_after(&mut m, "other", "- [ ] Send invoice"));
        assert!(!parse_meta_actions(&m)[0].done);
        let mut m = done_send_invoice();
        assert!(run(&mut m, "- [ ] Send invoice"));
        assert!(!parse_meta_actions(&m)[0].done);
    }

    #[test]
    fn two_identical_lines_make_one_action() {
        let mut m = serde_json::Map::new();
        run(&mut m, "- Book a room\n- Book a room");
        assert_eq!(parse_meta_actions(&m).len(), 1);
    }

    #[test]
    fn reconcile_handles_a_long_note() {
        let mut body = String::new();
        for i in 0..500 {
            body.push_str(&format!(
                "- Research topic {i}\n- Legal {i} is reviewing the contract\n\nCreate deck {i}:\n- intro {i}\n"
            ));
        }
        let mut m = serde_json::Map::new();
        let t = std::time::Instant::now();
        assert!(run(&mut m, &body));
        assert!(!run(&mut m, &body));
        assert!(t.elapsed() < std::time::Duration::from_secs(1));
        assert!(parse_meta_actions(&m).len() >= 500);
    }

    #[test]
    fn reset_clears_open_actions_and_finds_them_again() {
        let mut m = meta_with(serde_json::json!([
            {"id": "m1", "text": "Ping Yash", "done": false, "order": 0, "source": "manual"},
            {"id": "e1", "text": "Finish the slide", "done": false, "order": 1, "source": "enrich"},
            {"id": "r1", "text": "Video for FDE", "done": false, "order": 2,
             "source": "auto", "removed": true},
            {"id": "d1", "text": "Send invoice", "done": true, "doneAt": AT,
             "order": 3, "source": "manual"}
        ]));
        reset(&mut m, "- Video for FDE\n- Send invoice", TODAY, AT);
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 2);
        let done = items.iter().find(|i| i.done).expect("the done action");
        assert_eq!(
            (done.id.as_str(), done.text.as_str()),
            ("d1", "Send invoice")
        );
        let open = items.iter().find(|i| !i.done).expect("the found action");
        assert_eq!(open.text, "Video for FDE");
        assert_eq!(open.source(), Some("auto"));
        assert!(!open.removed);
        assert_ne!(open.id, "r1");
    }

    #[test]
    fn reset_keeps_done_actions_and_forgets_their_removal() {
        let mut m = meta_with(serde_json::json!([
            {"id": "d1", "text": "Send invoice", "done": true, "doneAt": AT,
             "order": 0, "source": "auto", "removed": true}
        ]));
        reset(&mut m, "nothing here", TODAY, AT);
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 1);
        assert!(items[0].done && !items[0].removed);
        assert_eq!(items[0].done_at.as_deref(), Some(AT));
    }

    fn clearable() -> Value {
        serde_json::json!([
            {"id": "a1", "text": "Video for FDE", "done": false, "order": 0, "source": "auto"},
            {"id": "m1", "text": "Ping Yash", "done": false, "order": 1, "source": "manual"},
            {"id": "e1", "text": "Finish the slide", "done": false, "order": 2, "source": "enrich"},
            {"id": "d1", "text": "Send invoice", "done": true, "doneAt": AT,
             "order": 3, "source": "manual"},
            {"id": "r1", "text": "Old news", "done": false, "order": 4,
             "source": "auto", "removed": true}
        ])
    }

    #[test]
    fn clear_removes_every_open_action_and_keeps_done() {
        let original = clearable();
        let mut m = meta_with(original.clone());
        let snapshot = clear(&mut m);
        let items = parse_meta_actions(&m);
        assert_eq!(items.len(), 5);
        for it in &items {
            assert!(it.removed || it.done, "{} is still open", it.id);
        }
        let done = items.iter().find(|i| i.id == "d1").expect("done action");
        assert!(done.done && !done.removed);
        assert_eq!(m["actions"][3], original[3]);
        restore(&mut m, &snapshot).expect("restores");
        assert_eq!(m["actions"], original);
    }

    #[test]
    fn cleared_lines_stay_quiet_and_new_lines_are_found() {
        let body = "- Video for FDE";
        let mut m = serde_json::Map::new();
        assert!(run(&mut m, body));
        clear(&mut m);
        assert!(!run(&mut m, body));
        assert!(parse_meta_actions(&m).iter().all(|a| a.removed));
        assert!(run(&mut m, &format!("{body}\n- send the invoice")));
        let open: Vec<_> = parse_meta_actions(&m)
            .into_iter()
            .filter(|a| !a.removed)
            .map(|a| a.text)
            .collect();
        assert_eq!(open, ["send the invoice"]);
    }

    #[test]
    fn restore_puts_the_snapshot_back_exactly() {
        let original = serde_json::json!([
            {"id": "m1", "text": "Ping Yash", "done": false, "order": 0, "source": "manual"},
            {"id": "r1", "text": "Video for FDE", "done": false, "order": 1,
             "source": "auto", "removed": true}
        ]);
        let mut m = meta_with(original.clone());
        let snapshot = reset(&mut m, "- Video for FDE", TODAY, AT);
        assert_ne!(m["actions"], original);
        restore(&mut m, &snapshot).expect("restores");
        assert_eq!(m["actions"], original);
    }

    #[test]
    fn restore_returns_what_it_replaced_and_accepts_empty() {
        let mut m = meta_with(serde_json::json!([{"id": "a1", "text": "Ping Yash"}]));
        let replaced = restore(&mut m, "[]").expect("restores");
        assert_eq!(m["actions"], serde_json::json!([]));
        assert_eq!(
            serde_json::from_str::<Value>(&replaced).expect("json"),
            serde_json::json!([{"id": "a1", "text": "Ping Yash"}])
        );
        let mut none = serde_json::Map::new();
        assert_eq!(reset(&mut none, "nothing here", TODAY, AT), "[]");
    }

    #[test]
    fn restore_rejects_a_snapshot_that_is_not_an_array() {
        let original = serde_json::json!([{"id": "a1", "text": "Ping Yash"}]);
        for bad in ["{}", "nope"] {
            let mut m = meta_with(original.clone());
            assert!(restore(&mut m, bad).is_err(), "{bad}");
            assert_eq!(m["actions"], original);
        }
    }
}
