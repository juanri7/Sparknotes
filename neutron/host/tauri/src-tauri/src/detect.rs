//! The rule that finds actions in a note (automatic Actions).
//!
//! Reads `body_lines` and decides which lines mean "to do". The rule is the
//! spec's (docs/superpowers/specs/2026-12-16-automatic-actions-design.md);
//! the checks in `is_action` are numbered the same.

use crate::body_lines::{is_list, BodyLine, LineKind};

/// One action the rule found: its title and the note lines it covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub title: String,
    /// `lines[0]` is the first line; one entry for a single line.
    pub lines: Vec<String>,
}

// The spec's word lists, copied as written.
const PHRASES: &[&str] = &[
    "should",
    "need to",
    "needs to",
    "have to",
    "has to",
    "must",
    "remember to",
    "don't forget",
    "todo",
    "i'll",
    "i will",
    "gotta",
    "waiting on",
    "waiting for",
    "follow up",
    "owes me",
];
const QUESTION_WORDS: &[&str] = &[
    "what", "why", "how", "when", "where", "who", "which", "is", "are", "do", "does", "did", "can",
    "could", "would", "will",
];
/// Today's verbs, then Juan's.
const VERBS: &[&str] = &[
    "add", "apply", "ask", "book", "buy", "call", "cancel", "change", "check", "clean", "complete",
    "confirm", "draft", "email", "file", "finish", "fix", "follow", "get", "nudge", "order", "pay",
    "ping", "plan", "prepare", "present", "print", "profile", "raise", "register", "renew",
    "reply", "research", "return", "review", "schedule", "send", "set", "share", "sign", "start",
    "submit", "test", "text", "try", "update", "upload", "write", "organize", "pick", "read",
    "polish", "meet", "define", "give", "collate",
];
const TWO_WORD_VERBS: &[&str] = &[
    "set up",
    "figure out",
    "follow up",
    "reach out",
    "sign up",
    "check in",
];
const STATUS: &[&str] = &[
    "is", "are", "was", "were", "went", "seems", "seemed", "looks", "done", "already", "finished",
    "shipped", "sent", "approved", "live",
];
const DELIVERABLES: &[&str] = &[
    "one pager",
    "landing page",
    "deck",
    "slides",
    "doc",
    "video",
    "wiki",
    "page",
    "promo",
    "materials",
    "assets",
    "brief",
    "spec",
    "proposal",
    "report",
    "roadmap",
    "synthesis",
    "survey",
    "prototype",
    "mockup",
    "agenda",
    "demo",
    "journey",
    "email",
    "invite",
    "pr",
    "ticket",
];

/// Lowercase words: runs of letters and digits, with one inner apostrophe
/// (`don't`, `i'll`); a curly apostrophe counts as a straight one.
fn words(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.to_lowercase().replace('\u{2019}', "'").chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < chars.len() && chars[i].is_alphanumeric() {
            i += 1;
        }
        if chars.get(i) == Some(&'\'') && chars.get(i + 1).is_some_and(|c| c.is_alphabetic()) {
            i += 1;
            while i < chars.len() && chars[i].is_alphabetic() {
                i += 1;
            }
        }
        out.push(chars[start..i].iter().collect());
    }
    out
}

/// Whether any phrase appears in `words` as whole words.
fn has_phrase(words: &[String], phrases: &[&str]) -> bool {
    let joined = format!(" {} ", words.join(" "));
    phrases.iter().any(|p| joined.contains(&format!(" {p} ")))
}

fn names_deliverable(words: &[String]) -> bool {
    words.len() <= 12 && has_phrase(words, DELIVERABLES)
}

fn is_status(words: &[String]) -> bool {
    words.iter().any(|w| STATUS.contains(&w.as_str()))
}

/// More than one sentence: ". ", "! " or "? " and a letter, inside the line,
/// after a word of 4 or more letters ("Mr.", "Dr.", "e.g." end none).
// ponytail: a long abbreviation ("Prof. Lee", "approx. 5") still splits, and
// a short last word ("Call Bob. Then…") doesn't; add an abbreviation list if
// real notes show either.
fn has_sentences(text: &str) -> bool {
    let c: Vec<char> = text.chars().collect();
    c.windows(3).enumerate().any(|(i, w)| {
        matches!(w[0], '.' | '!' | '?')
            && w[1] == ' '
            && w[2].is_alphabetic()
            && c[..i]
                .iter()
                .rev()
                .take_while(|ch| ch.is_alphabetic())
                .count()
                >= 4
    })
}

/// The spec's rule on a line's plain text (checks 3 to 9; checkboxes are
/// decided in `detect`).
pub fn is_action(text: &str) -> bool {
    let all = words(text);
    // 3. Too short.
    if all.len() <= 1 {
        return false;
    }
    // A long line or a paragraph of sentences is prose: 4 and 6 don't apply.
    let prose = all.len() > 20 || has_sentences(text);
    // 4. A to-do phrase anywhere.
    if !prose && has_phrase(&all, PHRASES) {
        return true;
    }
    // 5. A question is not an action, unless it names a deliverable.
    if text.trim_end().ends_with('?') {
        return names_deliverable(&all)
            && !QUESTION_WORDS.contains(&all[0].as_str())
            && !is_status(&all);
    }
    // 6. A to-do verb first, after a short all-caps project tag.
    let toks: Vec<&str> = text.split_whitespace().collect();
    let is_tag = |t: &str| (2..=5).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_uppercase());
    let w = if toks.len() > 1 && is_tag(toks[0]) {
        words(&toks[1..].join(" "))
    } else {
        all.clone()
    };
    let verb_first = w.first().is_some_and(|f| VERBS.contains(&f.as_str()))
        || (w.len() >= 2 && TWO_WORD_VERBS.contains(&format!("{} {}", w[0], w[1]).as_str()));
    if !prose && verb_first && !(w.len() > 1 && STATUS.contains(&w[1].as_str())) {
        return true;
    }
    // 7. A status line is not an action; 8. a deliverable is.
    !is_status(&all) && names_deliverable(&all)
}

/// A line the rule may read: text in a paragraph or list item, not a quote,
/// table row or rule.
fn readable(l: &BodyLine) -> bool {
    let marks = l.text.chars().filter(|&c| c != ' ').count();
    let is_rule = marks >= 3 && l.text.chars().all(|c| matches!(c, '-' | '*' | '_' | ' '));
    matches!(
        l.kind,
        LineKind::Paragraph | LineKind::Bullet | LineKind::Ordered | LineKind::Task { .. }
    ) && !l.text.is_empty()
        && !l.text.starts_with(['>', '|'])
        && !is_rule
}

/// An open checkbox always counts and a done one never does.
fn passes(l: &BodyLine) -> bool {
    match l.kind {
        LineKind::Task { checked } => !checked,
        _ => is_action(&l.text),
    }
}

/// The actions in a note's lines, in order.
pub fn detect(lines: &[BodyLine]) -> Vec<Candidate> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let l = &lines[i];
        if !readable(l) {
            i += 1;
            continue;
        }
        // A colon header covers the lines under it: a list header's more
        // indented list lines, a paragraph header's list that follows.
        let under = lines[i + 1..]
            .iter()
            .take_while(|c| is_list(&c.kind) && (!is_list(&l.kind) || c.indent > l.indent))
            .count();
        let header = l
            .text
            .strip_suffix(':')
            .map(str::trim)
            .filter(|h| !h.is_empty());
        // An empty child (a fresh "- ") stays in the block but is no line of it.
        let block: Vec<String> = lines[i..=i + under]
            .iter()
            .map(|c| c.text.clone())
            .filter(|t| !t.is_empty())
            .collect();
        if let (Some(title), true, true) = (header, block.len() > 1, passes(l)) {
            out.push(Candidate {
                title: title.to_string(),
                lines: block,
            });
            i += under + 1;
            continue;
        }
        // Anything else is read line by line (a failed header's children too).
        if passes(l) {
            out.push(Candidate {
                title: l.text.clone(),
                lines: vec![l.text.clone()],
            });
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::body_lines::body_lines;

    fn found(body: &str) -> Vec<Candidate> {
        detect(&body_lines(body))
    }
    fn one(title: &str, lines: &[&str]) -> Candidate {
        Candidate {
            title: title.into(),
            lines: lines.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn every_fixture_line_reads_as_expected() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../fixtures/detect_cases.json")).unwrap();
        for c in cases {
            let line = c["line"].as_str().unwrap();
            assert_eq!(
                found(line).len() == 1,
                c["expect"].as_bool().unwrap(),
                "{line}"
            );
        }
    }
    #[test]
    fn a_colon_header_that_passes_makes_one_action() {
        assert_eq!(
            found("Create deck:\n- intro\n- approach"),
            [one("Create deck", &["Create deck:", "intro", "approach"])]
        );
    }
    #[test]
    fn a_list_header_takes_its_more_indented_lines() {
        assert_eq!(
            found("- Create deck:\n  - intro\n  - approach\n- Video for FDE"),
            [
                one("Create deck", &["Create deck:", "intro", "approach"]),
                one("Video for FDE", &["Video for FDE"])
            ]
        );
    }
    #[test]
    fn a_header_that_fails_checks_each_line_on_its_own() {
        assert_eq!(
            found("Groceries:\n- milk\n- Buy oat milk"),
            [one("Buy oat milk", &["Buy oat milk"])]
        );
        assert_eq!(
            found("Next steps:\n- Send the deck to Yash\n- Book a room").len(),
            2
        );
    }
    #[test]
    fn a_blank_line_ends_the_block() {
        assert_eq!(
            found("Create deck:\n- intro\n\n- Book a room"),
            [
                one("Create deck", &["Create deck:", "intro"]),
                one("Book a room", &["Book a room"])
            ]
        );
    }
    #[test]
    fn an_empty_child_is_not_one_of_the_lines() {
        assert_eq!(
            found("Create deck:\n- intro\n- "),
            [one("Create deck", &["Create deck:", "intro"])]
        );
        // With no child left, the header is read on its own.
        assert_eq!(
            found("Create deck:\n- "),
            [one("Create deck:", &["Create deck:"])]
        );
    }
    #[test]
    fn checkboxes_decide_first() {
        assert_eq!(found("- [ ] milk"), [one("milk", &["milk"])]);
        assert!(found("- [x] Send invoice").is_empty());
    }
    #[test]
    fn headings_code_quotes_and_rules_are_never_actions() {
        assert!(found(
            "# Plan the offsite\n```\nSend the deck\n```\n> Send the deck\n| Send | deck |\n---"
        )
        .is_empty());
    }
    #[test]
    fn quiet_lists_stay_quiet() {
        assert!(found("Groceries:\n- milk\n- eggs\n- sourdough bread\n- coffee beans").is_empty());
        assert!(found(
            "Reading:\n- Dune Part Two\n- Thinking in Systems\n- Atomic Habits by James Clear"
        )
        .is_empty());
    }
    #[test]
    fn a_line_of_more_than_20_words_is_prose() {
        let words = |n: usize| {
            (0..n - 2)
                .map(|i| format!("word{i}"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(found(&format!("Need to {}", words(20))).len(), 1);
        assert!(found(&format!("Need to {}", words(21))).is_empty());
        assert!(found(&format!("Send the {}", words(21))).is_empty());
        // An open checkbox is an action at any length.
        assert_eq!(found(&format!("- [ ] Need to {}", words(25))).len(), 1);
    }
    #[test]
    fn a_line_of_several_sentences_is_prose() {
        assert!(found("Managers must make time. It pays off.").is_empty());
        assert!(found("Start by writing it down! Then share it.").is_empty());
        assert!(found("Is it done? We should check.").is_empty());
        // One sentence with a full stop at its end is still one.
        assert_eq!(found("We should check the build.").len(), 1);
        // Two sentences keep rule 6 off ("slides" still makes it one by rule 8).
        assert!(has_sentences(
            "Finish the slides tonight. Then send them to Maria."
        ));
    }
    #[test]
    fn an_abbreviation_does_not_end_a_sentence() {
        for line in [
            "Email Mr. Alvarez about the contract",
            "Call Dr. Smith tomorrow",
            "Pick a vendor, e.g. Acme",
        ] {
            assert_eq!(found(line).len(), 1, "{line}");
        }
    }
    #[test]
    fn non_ascii_lines_do_not_panic() {
        assert!(found("- Llamar al dentista el lunes\n- Café ☕ con Ana 日本語").is_empty());
        assert_eq!(found("- Revisar el deck ✨").len(), 1); // "deck" is a deliverable
    }
}
