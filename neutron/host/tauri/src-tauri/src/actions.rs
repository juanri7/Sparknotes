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

use chrono::TimeZone;
use serde_json::Value;

use crate::contracts_gen::{ActionGroup, ActionItem, ActionItemDue, ActionsListValue};
use crate::ports::NoteRecord;

/// The keys this module owns on an item; every other key (`createdAt`,
/// `source`, whatever a later writer adds) rides along in `extra`.
const OWNED_KEYS: [&str; 6] = ["id", "text", "due", "done", "doneAt", "order"];

/// One parsed action item, before contract shaping.
#[derive(Debug, Clone, Default)]
pub struct ParsedAction {
    pub id: String,
    pub text: String,
    pub due: Option<String>,
    pub done: bool,
    pub done_at: Option<String>,
    pub order: i64,
    /// The item's other keys, written back unchanged.
    pub extra: serde_json::Map<String, Value>,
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
        for a in parse_meta_actions(&n.meta) {
            let bucket = match a.due.as_deref() {
                _ if a.done => &mut done,
                None => &mut groups.undated,
                Some(d) if d < today.as_str() => &mut groups.overdue,
                Some(d) if d <= soon_end.as_str() => &mut groups.due_soon,
                Some(_) => &mut groups.later,
            };
            bucket.push(to_contract_public(n, &a, tz));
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
    Ok(it.clone())
}

/// Line to action (wave 2 E): append a manual action straight to the
/// `meta["actions"]` JSON. Existing items are never re-serialized, so their
/// keys (known or not) stay as they are. An open action with the same
/// trimmed text (case-sensitive, like a line's match) comes back instead of
/// a duplicate. Returns the action's id and whether it was appended.
pub fn append_manual(
    meta: &mut serde_json::Map<String, Value>,
    text: &str,
    due: Option<&str>,
    created_at: &str,
) -> Result<(String, bool), String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("action text is empty".to_string());
    }
    check_due(due)?;
    let items = parse_meta_actions(meta);
    if let Some(open) = items.iter().find(|a| !a.done && a.text == text) {
        return Ok((open.id.clone(), false));
    }
    let order = items.iter().map(|a| a.order).max().map_or(0, |m| m + 1);
    let id = ulid::Ulid::new().to_string();
    let mut item = serde_json::json!({
        "id": id, "text": text, "done": false, "order": order,
        "createdAt": created_at, "source": "manual"
    });
    if let Some(d) = due {
        item["due"] = Value::String(d.to_string());
    }
    // A non-array `actions` holds no items the parser would read.
    if !meta.get("actions").is_some_and(Value::is_array) {
        meta.insert("actions".to_string(), Value::Array(Vec::new()));
    }
    if let Some(Value::Array(items)) = meta.get_mut("actions") {
        items.push(item);
    }
    Ok((id, true))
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

        let (id, _) = append_manual(&mut m, "  Call Bob  ", Some("2026-12-09"), "2026-12-08")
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
        let (id, _) = append_manual(&mut m, "Ship it", None, "2026-12-08").expect("appends");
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
        let (first, added) = append_manual(&mut m, "Call Bob", None, "2026-12-08").expect("ok");
        assert!(added, "a done action is no match");
        let (again, added) =
            append_manual(&mut m, " Call Bob ", Some("2026-12-09"), "2026-12-08").expect("ok");
        assert_eq!((again.as_str(), added), (first.as_str(), false));
        let (other, added) = append_manual(&mut m, "call bob", None, "2026-12-08").expect("ok");
        assert!(added && other != first, "case-sensitive");
        assert_eq!(m["actions"].as_array().map(Vec::len), Some(3));
        assert!(m["actions"][1].get("due").is_none());
    }

    #[test]
    fn append_manual_rejects_empty_text_and_bad_dates() {
        let mut m = meta_with(serde_json::json!([]));
        assert!(append_manual(&mut m, " \t ", None, "2026-12-08").is_err());
        assert!(append_manual(&mut m, "x", Some("2026-02-30"), "2026-12-08").is_err());
        assert!(append_manual(&mut m, "x", Some("2026-1-05"), "2026-12-08").is_err());
        assert_eq!(m["actions"], serde_json::json!([]));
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
            },
            ParsedAction {
                id: "a2".into(),
                text: "Second".into(),
                due: None,
                done: false,
                done_at: None,
                extra: Default::default(),
                order: 0,
            },
            ParsedAction {
                id: "a3".into(),
                text: "Third".into(),
                due: None,
                done: false,
                done_at: None,
                extra: Default::default(),
                order: 0,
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
}
