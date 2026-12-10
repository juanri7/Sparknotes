//! Wave 4A (Rich Input Phase 3): `#project` tags and `@person` / `@note`
//! mentions, read from a note body's canonical Markdown.
//!
//! The Markdown text is the only truth. The store re-derives a note's
//! relations from its body inside every save (`save_note_in`), so export and
//! import rebuild them with no hidden metadata. The token rules mirror the
//! editor's (`ui/main/src/editor/markdown.ts`, `MENTION_*`):
//!
//! - Closed ``` fences and inline code spans never hold tokens.
//! - A token starts at the line start, after whitespace, or after one of
//!   ``([{"'*_~`!?,;`` — never inside a word, a URL, an e-mail address, or
//!   after a `\`.
//! - Its first character is a letter; it runs over letters, digits, `_` and
//!   `-` (and `.` inside an `@handle`); trailing `-`, `_` and `.` are not
//!   part of it. Keys are lowercased and at most [`MAX_KEY_CHARS`] long.

/// Longest key (characters, without the sigil) that counts as a token.
pub const MAX_KEY_CHARS: usize = 64;
/// Longest block snippet kept for a bullet (characters).
pub const MAX_SNIPPET_CHARS: usize = 200;
/// Characters a token may follow (besides whitespace and the line start).
const OPENERS: &str = "([{\"'*_~`!?,;";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sigil {
    /// `#project`
    Tag,
    /// `@person` or `@note-handle`
    Mention,
}

/// One token found in a body.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BodyRef {
    pub sigil: Sigil,
    /// Lowercased token text, without the sigil.
    pub key: String,
    /// 0-based line of the body the token sits on.
    pub line: usize,
    /// The line is a list or task item (a bullet), not a paragraph or heading.
    pub in_item: bool,
    /// The item's text as one clean line (items only).
    pub snippet: Option<String>,
}

/// Every token in `body`, in reading order, one per (sigil, key, line).
pub fn parse_body(body: &str) -> Vec<BodyRef> {
    let lines: Vec<&str> = body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let mut out: Vec<BodyRef> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(close) = fence_close(&lines, i) {
            i = close + 1;
            continue;
        }
        let (text, in_item) = match item_text(line) {
            Some(t) => (t, true),
            None => (heading_text(line).unwrap_or(line), false),
        };
        let snippet = in_item.then(|| clean_snippet(text));
        for (sigil, key) in tokens(&blank_code_spans(text)) {
            let dup = out
                .iter()
                .any(|r| r.line == i && r.sigil == sigil && r.key == key);
            if !dup {
                out.push(BodyRef {
                    sigil,
                    key,
                    line: i,
                    in_item,
                    snippet: snippet.clone(),
                });
            }
        }
        i += 1;
    }
    out
}

/// Whether `key` is exactly what a `#key` (or `@key`) token reads as: a tag
/// stored by Enrich can be suggested only if typing it gives back that tag.
pub fn is_key(sigil: Sigil, key: &str) -> bool {
    let mark = if sigil == Sigil::Tag { '#' } else { '@' };
    tokens(&format!("{mark}{key}")) == [(sigil, key.to_string())]
}

/// Whether a note belongs in the `@` menu for a typed (lowercase) prefix:
/// it has a handle, and the prefix is in its title or in its handle.
pub fn note_matches(title: &str, handle: &str, prefix: &str) -> bool {
    !handle.is_empty() && (handle.contains(prefix) || title.to_lowercase().contains(prefix))
}

/// The `@handle` a note title answers to: lowercased, spaces to `-`, only
/// letters, digits, `_`, `-` and `.` kept. Empty when it could not be a token.
pub fn handle_of(title: &str) -> String {
    let mut out = String::new();
    for c in title.trim().chars() {
        if c.is_whitespace() || c == '-' {
            if !out.is_empty() && !out.ends_with('-') {
                out.push('-');
            }
        } else if c.is_alphanumeric() || c == '_' || c == '.' {
            out.extend(c.to_lowercase());
        }
    }
    let trimmed = out.trim_end_matches(['-', '_', '.']).to_string();
    let starts_with_letter = trimmed.chars().next().is_some_and(char::is_alphabetic);
    if starts_with_letter && trimmed.chars().count() <= MAX_KEY_CHARS {
        trimmed
    } else {
        String::new()
    }
}

/// A closed fence opening at `i` (```` ```lang ````), as the editor reads it:
/// the line index of its closing ```` ``` ````. An unclosed fence is text.
fn fence_close(lines: &[&str], i: usize) -> Option<usize> {
    let rest = lines[i].strip_prefix("```")?;
    if rest.contains('`') {
        return None;
    }
    (i + 1..lines.len()).find(|&j| {
        lines[j]
            .strip_prefix("```")
            .is_some_and(|r| r.chars().all(|c| c == ' ' || c == '\t'))
    })
}

/// The text of a `- `, `* `, `+ `, `- [ ] ` or `1. ` item line.
fn item_text(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches(' ');
    let b = rest.as_bytes();
    if matches!(b.first(), Some(b'-' | b'*' | b'+')) && b.get(1) == Some(&b' ') {
        let after = &rest[2..];
        let a = after.as_bytes();
        let task = a.len() >= 4
            && a[0] == b'['
            && matches!(a[1], b' ' | b'x' | b'X')
            && a[2] == b']'
            && a[3] == b' ';
        return Some(if task { &after[4..] } else { after });
    }
    let digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
    if (1..=9).contains(&digits) && rest[digits..].starts_with(". ") {
        return Some(&rest[digits + 2..]);
    }
    None
}

fn heading_text(line: &str) -> Option<&str> {
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes) && line.as_bytes().get(hashes) == Some(&b' ') {
        Some(&line[hashes + 1..])
    } else {
        None
    }
}

/// Replace inline code spans (and an escaped backtick) with spaces so their
/// contents never read as tokens. Same span rule as the editor: a run of N
/// backticks closes at the next run of exactly N.
fn blank_code_spans(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let run_at = |at: usize| chars[at..].iter().take_while(|&&c| c == '`').count();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' && chars.get(i + 1) == Some(&'`') {
            out.push_str("  ");
            i += 2;
            continue;
        }
        if chars[i] != '`' {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let n = run_at(i);
        let mut j = i + n;
        let mut close = None;
        while j < chars.len() {
            if chars[j] == '`' {
                let m = run_at(j);
                if m == n {
                    close = Some(j);
                    break;
                }
                j += m;
            } else {
                j += 1;
            }
        }
        let end = close.map_or(i + n, |c| c + n);
        out.extend(std::iter::repeat_n(' ', end - i));
        i = end;
    }
    out
}

fn tokens(text: &str) -> Vec<(Sigil, String)> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    for (i, &c) in chars.iter().enumerate() {
        let sigil = match c {
            '#' => Sigil::Tag,
            '@' => Sigil::Mention,
            _ => continue,
        };
        let after_boundary = i == 0 || {
            let p = chars[i - 1];
            p.is_whitespace() || OPENERS.contains(p)
        };
        if !after_boundary || !chars.get(i + 1).is_some_and(|c| c.is_alphabetic()) {
            continue;
        }
        let body: String = chars[i + 1..]
            .iter()
            .take_while(|&&c| {
                c.is_alphanumeric() || c == '_' || c == '-' || (c == '.' && sigil == Sigil::Mention)
            })
            .collect();
        let key = body.trim_end_matches(['-', '_', '.']);
        if key.chars().count() <= MAX_KEY_CHARS {
            out.push((sigil, key.to_lowercase()));
        }
    }
    out
}

/// A bullet's text as one plain line: emphasis, code and link syntax
/// dropped, whitespace collapsed, capped at [`MAX_SNIPPET_CHARS`].
fn clean_snippet(text: &str) -> String {
    let mut s = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // `![alt](url)` is dropped; `[text](url)` keeps its text.
        if c == '!' && chars.get(i + 1) == Some(&'[') {
            if let Some(end) = link_end(&chars, i + 1) {
                i = end;
                continue;
            }
        }
        if c == '[' {
            if let Some(end) = link_end(&chars, i) {
                let close = chars[i..]
                    .iter()
                    .position(|&c| c == ']')
                    .map_or(i, |p| i + p);
                s.extend(&chars[i + 1..close]);
                i = end;
                continue;
            }
        }
        let pair = chars.get(i + 1) == Some(&c);
        if c == '`' || ((c == '*' || c == '~' || c == '_') && pair) {
            i += if c == '`' { 1 } else { 2 };
            continue;
        }
        s.push(if c.is_whitespace() { ' ' } else { c });
        i += 1;
    }
    let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > MAX_SNIPPET_CHARS {
        let cut: String = collapsed.chars().take(MAX_SNIPPET_CHARS - 1).collect();
        format!("{}…", cut.trim_end())
    } else {
        collapsed
    }
}

/// `[text](url)` starting at `open` (the `[`): the index just past `)`.
fn link_end(chars: &[char], open: usize) -> Option<usize> {
    let close = open + chars[open..].iter().position(|&c| c == ']')?;
    if chars.get(close + 1) != Some(&'(') {
        return None;
    }
    let paren = close + 1 + chars[close + 1..].iter().position(|&c| c == ')')?;
    Some(paren + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(body: &str) -> Vec<(char, String, usize, bool)> {
        parse_body(body)
            .into_iter()
            .map(|r| {
                let s = if r.sigil == Sigil::Tag { '#' } else { '@' };
                (s, r.key, r.line, r.in_item)
            })
            .collect()
    }

    #[test]
    fn finds_tags_and_mentions_at_note_level_and_in_items() {
        let body = "Planning #Finance with @lina\n- Ask @lina about Q3 budget #finance\n- [ ] ship #launch-v2.";
        assert_eq!(
            keys(body),
            vec![
                ('#', "finance".into(), 0, false),
                ('@', "lina".into(), 0, false),
                ('@', "lina".into(), 1, true),
                ('#', "finance".into(), 1, true),
                ('#', "launch-v2".into(), 2, true),
            ]
        );
    }

    #[test]
    fn ignores_code_urls_emails_headings_and_numbers() {
        let body = "```\n#notatag @nobody\n```\n`#code` and ``@x ` y``\nmail a@b.com, see https://x.test/#frag?u=@q\n# Heading, not a tag\n#42 issue, C#, \\#escaped\n## Notes for #real";
        assert_eq!(keys(body), vec![('#', "real".into(), 7, false)]);
    }

    #[test]
    fn an_unclosed_fence_is_text_and_crlf_lines_keep_their_index() {
        assert_eq!(
            keys("```\r\n#open\r\n@someone"),
            vec![
                ('#', "open".into(), 1, false),
                ('@', "someone".into(), 2, false)
            ]
        );
    }

    #[test]
    fn token_edges_follow_punctuation_and_trim_trailing_separators() {
        assert_eq!(
            keys("(#alpha), **#beta** @jo.doe. @x_- #é-café"),
            vec![
                ('#', "alpha".into(), 0, false),
                ('#', "beta".into(), 0, false),
                ('@', "jo.doe".into(), 0, false),
                ('@', "x".into(), 0, false),
                ('#', "é-café".into(), 0, false),
            ]
        );
        let long = format!("#{}", "a".repeat(MAX_KEY_CHARS + 1));
        assert!(keys(&long).is_empty());
    }

    #[test]
    fn duplicate_tokens_on_one_line_count_once() {
        assert_eq!(keys("#a #A #a").len(), 1);
    }

    #[test]
    fn item_snippets_are_clean_single_lines() {
        let refs = parse_body(
            "  1. **Ask** `@lina` about [Q3](https://x.test) ![i](neutron-asset://01K6ATT0000000000000000001) ~~old~~  #budget",
        );
        assert_eq!(refs.len(), 1);
        assert_eq!(
            refs[0].snippet.as_deref(),
            Some("Ask @lina about Q3 old #budget")
        );
        let long = format!("- #t {}", "word ".repeat(80));
        let snippet = parse_body(&long)[0].snippet.clone().unwrap_or_default();
        assert_eq!(snippet.chars().count(), MAX_SNIPPET_CHARS);
        assert!(snippet.ends_with('…'));
    }

    #[test]
    fn keys_that_round_trip_as_tokens() {
        assert!(is_key(Sigil::Tag, "q3-budget"));
        assert!(!is_key(Sigil::Tag, "Q3"));
        assert!(!is_key(Sigil::Tag, "two words"));
        assert!(!is_key(Sigil::Tag, "2026"));
        assert!(is_key(Sigil::Mention, "jo.doe"));
    }

    #[test]
    fn handles_from_titles() {
        assert_eq!(handle_of("Q3 Planning: Budget"), "q3-planning-budget");
        assert_eq!(handle_of("  Lina's  notes  "), "linas-notes");
        assert_eq!(handle_of("2026 goals"), "");
        assert_eq!(handle_of(""), "");
        assert_eq!(handle_of("Café — menu"), "café-menu");
    }
}
