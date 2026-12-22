//! Note body lines, read the way the editor reads them (automatic Actions).
//!
//! The editor's Markdown model (`ui/main/src/editor/markdown.ts`) is
//! line-based: one line is one block. This reads a body into the same lines
//! and gives each the plain text the editor's `lineText` shows, so a rule
//! that runs here sees what the writer sees. The two are tied together by
//! `contracts/fixtures/line-text.json`, which both sides test against.

/// What a body line is, as the editor would parse it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LineKind {
    Blank,
    Heading,
    Fence,
    Paragraph,
    Bullet,
    Ordered,
    Task { checked: bool },
}

/// One body line: its kind, leading spaces and plain text (`""` for Blank,
/// Heading, Fence and image-only lines).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BodyLine {
    pub kind: LineKind,
    pub indent: usize,
    pub text: String,
}

/// Exactly one entry per `\n`-separated line, in order (a trailing `\r` is dropped).
pub fn body_lines(body: &str) -> Vec<BodyLine> {
    let lines: Vec<&str> = body
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let mut out = Vec::with_capacity(lines.len());
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        // An unclosed fence is just text.
        if is_fence_open(line) {
            if let Some(end) = (i + 1..lines.len()).find(|&j| is_fence_close(lines[j])) {
                for _ in i..=end {
                    out.push(BodyLine {
                        kind: LineKind::Fence,
                        indent: 0,
                        text: String::new(),
                    });
                }
                i = end + 1;
                continue;
            }
        }
        out.push(read_line(line));
        i += 1;
    }
    out
}

fn is_fence_open(line: &str) -> bool {
    line.strip_prefix("```")
        .is_some_and(|rest| !rest.contains('`'))
}

fn is_fence_close(line: &str) -> bool {
    line.strip_prefix("```")
        .is_some_and(|rest| rest.chars().all(|c| c == ' ' || c == '\t'))
}

fn read_line(line: &str) -> BodyLine {
    let indent = line.len() - line.trim_start_matches(' ').len();
    let (kind, text) = if let Some((kind, text)) = list_line(line) {
        (kind, plain_text(text))
    } else if is_heading(line) {
        (LineKind::Heading, String::new())
    } else if line.trim().is_empty() {
        (LineKind::Blank, String::new())
    } else {
        (LineKind::Paragraph, plain_text(unescape_block(line)))
    };
    BodyLine { kind, indent, text }
}

/// The kind and inline text of a task, bullet or ordered line.
fn list_line(line: &str) -> Option<(LineKind, &str)> {
    let rest = line.trim_start_matches(' ');
    let b = rest.as_bytes();
    if matches!(b.first(), Some(b'-' | b'*' | b'+')) && b.get(1) == Some(&b' ') {
        let after = &rest[2..];
        let t = after.as_bytes();
        if t.len() >= 4 && t[0] == b'[' && matches!(t[1], b' ' | b'x' | b'X') && &t[2..4] == b"] " {
            return Some((
                LineKind::Task {
                    checked: t[1] != b' ',
                },
                &after[4..],
            ));
        }
        return Some((LineKind::Bullet, after));
    }
    let digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
    if (1..=9).contains(&digits) && rest[digits..].starts_with(". ") {
        return Some((LineKind::Ordered, &rest[digits + 2..]));
    }
    None
}

fn is_heading(line: &str) -> bool {
    let hashes = line.bytes().take_while(|&c| c == b'#').count();
    (1..=6).contains(&hashes) && line[hashes..].starts_with(' ')
}

/// A paragraph line: a leading `\` before block syntax is an escape.
fn unescape_block(line: &str) -> &str {
    match line.strip_prefix('\\') {
        Some(rest) if rest.starts_with("```") || is_heading(rest) || list_line(rest).is_some() => {
            rest
        }
        _ => line,
    }
}

/// Tick or untick the first task line whose text is `line_text` and whose
/// box is not already `checked`. Only the box character changes; every other
/// byte (indentation, `\r\n`) stays. `None` when no line changes.
pub fn set_checkbox(body: &str, line_text: &str, checked: bool) -> Option<String> {
    let at = body_lines(body).iter().position(|l| {
        l.text == line_text && matches!(l.kind, LineKind::Task { checked: c } if c != checked)
    })?;
    let mut out = String::with_capacity(body.len());
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        if i == at {
            // The box character sits after the indent and "- [".
            let pos = line.len() - line.trim_start_matches(' ').len() + 3;
            out.push_str(&line[..pos]);
            out.push(if checked { 'x' } else { ' ' });
            out.push_str(&line[pos + 1..]);
        } else {
            out.push_str(line);
        }
    }
    Some(out)
}

pub fn is_list(kind: &LineKind) -> bool {
    matches!(
        kind,
        LineKind::Bullet | LineKind::Ordered | LineKind::Task { .. }
    )
}

// ---------------------------------------------------------------- inline

enum Tok {
    Text(String),
    Delim {
        ch: char,
        n: usize,
        open: bool,
        close: bool,
    },
}

/// `#tag` / `@handle` openers, the same as `relations.rs` and `markdown.ts`.
const MENTION_OPENERS: &str = "([{\"'*_~`!?,;";
const MAX_MENTION_CHARS: usize = 64;
const ULID_CHARS: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// JS `\s` (the editor's test): not U+0085, but U+FEFF.
fn is_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{FEFF}'
}

/// JS `[\p{P}\p{S}]` for the editor, which reads UTF-16 units: an astral
/// character is two surrogates, neither punctuation nor space.
// ponytail: non-ASCII punctuation is "not a letter, digit, space or control";
// marks and format characters next to a delimiter may differ. Add a Unicode
// category table if a fixture ever shows it.
fn is_punct(c: char) -> bool {
    if c.is_ascii() {
        c.is_ascii_punctuation()
    } else {
        (c as u32) <= 0xFFFF && !c.is_alphanumeric() && !c.is_whitespace() && !c.is_control()
    }
}

/// One line of inline Markdown as the editor's `lineText` shows it, trimmed
/// the way JS `trim` does (a BOM goes, U+0085 stays).
pub fn plain_text(inline: &str) -> String {
    let chars: Vec<char> = inline.chars().collect();
    inline_text(&chars).trim_matches(is_space).to_string()
}

/// `parseInline` from `markdown.ts`, keeping only the text it would show.
fn inline_text(src: &[char]) -> String {
    let mut toks: Vec<Tok> = Vec::new();
    let mut text = String::new();
    let mut i = 0;
    while i < src.len() {
        let c = src[i];
        let next = src.get(i + 1).copied().unwrap_or('\0');
        if c == '\\' && matches!(next, '*' | '_' | '~' | '`' | '[' | ']') {
            text.push(next);
            i += 2;
            continue;
        }
        if c == '`' {
            let run = run_len(src, i, '`');
            if let Some(close) = find_backtick_run(src, i + run, run) {
                flush(&mut toks, &mut text);
                toks.push(Tok::Text(unpad_code(&src[i + run..close])));
                i = close + run;
            } else {
                text.extend(std::iter::repeat_n('`', run));
                i += run;
            }
            continue;
        }
        if c == '!' && next == '[' {
            if let Some(len) = image_len(src, i) {
                flush(&mut toks, &mut text);
                i += len;
                continue;
            }
        }
        if c == '[' {
            if let Some((inner, len)) = link_at(src, i) {
                flush(&mut toks, &mut text);
                toks.push(Tok::Text(inline_text(inner)));
                i += len;
                continue;
            }
        }
        if c == '#' || c == '@' {
            if let Some(n) = mention_len(src, i) {
                // A chip keeps its `#tag` / `@name`; its `_` never pairs.
                text.extend(&src[i..=i + n]);
                i += 1 + n;
                continue;
            }
        }
        if matches!(c, '*' | '_' | '~') {
            let n = run_len(src, i, c);
            if c == '~' && n != 2 {
                text.extend(std::iter::repeat_n(c, n));
                i += n;
                continue;
            }
            let before = if i == 0 { ' ' } else { src[i - 1] };
            let after = src.get(i + n).copied().unwrap_or(' ');
            let left =
                !is_space(after) && (!is_punct(after) || is_space(before) || is_punct(before));
            let right =
                !is_space(before) && (!is_punct(before) || is_space(after) || is_punct(after));
            flush(&mut toks, &mut text);
            toks.push(Tok::Delim {
                ch: c,
                n,
                // `_` never opens or closes inside a word (snake_case stays text).
                open: if c == '_' {
                    left && (!right || is_punct(before))
                } else {
                    left
                },
                close: if c == '_' {
                    right && (!left || is_punct(after))
                } else {
                    right
                },
            });
            i += n;
            continue;
        }
        text.push(c);
        i += 1;
    }
    flush(&mut toks, &mut text);
    match_delimiters(&mut toks);
    toks.iter()
        .map(|t| match t {
            Tok::Text(s) => s.clone(),
            Tok::Delim { ch, n, .. } => ch.to_string().repeat(*n),
        })
        .collect()
}

fn flush(toks: &mut Vec<Tok>, text: &mut String) {
    if !text.is_empty() {
        toks.push(Tok::Text(std::mem::take(text)));
    }
}

fn run_len(s: &[char], at: usize, ch: char) -> usize {
    s[at..].iter().take_while(|&&c| c == ch).count()
}

fn find_backtick_run(s: &[char], from: usize, run: usize) -> Option<usize> {
    let mut i = from;
    while i < s.len() {
        if s[i] == '`' {
            let n = run_len(s, i, '`');
            if n == run {
                return Some(i);
            }
            i += n;
        } else {
            i += 1;
        }
    }
    None
}

/// A code span's content, with the one space of padding on each side dropped.
fn unpad_code(s: &[char]) -> String {
    let all: String = s.iter().collect();
    if s.len() > 2 && s[0] == ' ' && s[s.len() - 1] == ' ' && !all.trim().is_empty() {
        s[1..s.len() - 1].iter().collect()
    } else {
        all
    }
}

fn starts_with_at(s: &[char], at: usize, lit: &str) -> bool {
    let n = lit.chars().count();
    s.len() >= at + n && s[at..at + n].iter().copied().eq(lit.chars())
}

/// Length of `![alt](neutron-asset://ULID)` at `at`, if there is one.
fn image_len(s: &[char], at: usize) -> Option<usize> {
    let mut j = at + 2;
    while j < s.len() && s[j] != ']' && s[j] != '\n' {
        j += 1;
    }
    if !starts_with_at(s, j, "](neutron-asset://") {
        return None;
    }
    j += "](neutron-asset://".len();
    let id = s.get(j..j + 26)?;
    if !id.iter().all(|c| ULID_CHARS.contains(*c)) || s.get(j + 26) != Some(&')') {
        return None;
    }
    Some(j + 27 - at)
}

/// The text and length of `[text](url)` at `at`; the text may hold escapes
/// and code spans (whose `]` does not end it).
fn link_at(s: &[char], at: usize) -> Option<(&[char], usize)> {
    let mut j = at + 1;
    loop {
        match s.get(j)? {
            '`' => {
                let close = s[j + 1..].iter().position(|&c| c == '`' || c == '\n')? + j + 1;
                if s[close] != '`' {
                    return None;
                }
                j = close + 1;
            }
            '\\' => {
                if matches!(s.get(j + 1)?, '\n' | '\r' | '\u{2028}' | '\u{2029}') {
                    return None;
                }
                j += 2;
            }
            ']' | '\n' => break,
            _ => j += 1,
        }
    }
    if j == at + 1 || !starts_with_at(s, j, "](") {
        return None;
    }
    let url_start = j + 2;
    let url = s[url_start..]
        .iter()
        .take_while(|&&c| !is_space(c) && c != '(' && c != ')')
        .count();
    if url == 0 || s.get(url_start + url) != Some(&')') {
        return None;
    }
    Some((&s[at + 1..j], url_start + url + 1 - at))
}

/// Length (in characters, without the sigil) of the token at `s[at]`, if any.
fn mention_len(s: &[char], at: usize) -> Option<usize> {
    if at > 0 && !is_space(s[at - 1]) && !MENTION_OPENERS.contains(s[at - 1]) {
        return None;
    }
    if !s.get(at + 1).is_some_and(|c| c.is_alphabetic()) {
        return None;
    }
    let handle = s[at] == '@';
    let mut n = s[at + 1..]
        .iter()
        .take_while(|&&c| c.is_alphanumeric() || matches!(c, '_' | '-') || (handle && c == '.'))
        .count();
    while n > 0 && matches!(s[at + n], '-' | '_' | '.') {
        n -= 1;
    }
    (n <= MAX_MENTION_CHARS).then_some(n)
}

/// CommonMark's emphasis pass, cut down: each closer takes the nearest
/// matching opener, and unmatched delimiters between them turn back into text.
fn match_delimiters(toks: &mut [Tok]) {
    let mut c = 0;
    while c < toks.len() {
        let Tok::Delim {
            ch,
            n: cn,
            close: true,
            ..
        } = toks[c]
        else {
            c += 1;
            continue;
        };
        let opener = (0..c).rev().find(
            |&o| matches!(toks[o], Tok::Delim { ch: oc, open: true, n, .. } if oc == ch && n > 0),
        );
        let (Some(o), true) = (opener, cn > 0) else {
            c += 1;
            continue;
        };
        let Tok::Delim { n: on, .. } = toks[o] else {
            unreachable!()
        };
        let used = if ch == '~' || (on >= 2 && cn >= 2) {
            2
        } else {
            1
        };
        for t in &mut toks[o + 1..c] {
            if let Tok::Delim { ch, n, .. } = *t {
                *t = Tok::Text(ch.to_string().repeat(n));
            }
        }
        if let Tok::Delim { n, .. } = &mut toks[o] {
            *n -= used;
        }
        if let Tok::Delim { n, .. } = &mut toks[c] {
            *n -= used;
            // The rest of a long closer may still close an earlier opener.
            if *n == 0 {
                c += 1;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn line_text_matches_the_editor_fixture() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../../contracts/fixtures/line-text.json"
        ))
        .unwrap();
        for c in cases {
            let md = c["md"].as_str().unwrap();
            let line = &body_lines(md)[0];
            assert_eq!(line.text, c["text"].as_str().unwrap_or(""), "{md}");
            let kind = match &line.kind {
                LineKind::Heading => "heading",
                LineKind::Paragraph => "paragraph",
                LineKind::Bullet => "bullet",
                LineKind::Ordered => "ordered",
                LineKind::Task { checked } => {
                    assert_eq!(Some(*checked), c["checked"].as_bool(), "{md}");
                    "task"
                }
                other => panic!("{md}: {other:?}"),
            };
            assert_eq!(kind, c["kind"].as_str().unwrap(), "{md}");
        }
    }

    #[test]
    fn fence_lines_and_their_contents_are_fence() {
        let kinds: Vec<_> = body_lines("Send it\n```\nSend the deck\n```\n- Book a room")
            .into_iter()
            .map(|l| l.kind)
            .collect();
        assert_eq!(
            kinds,
            [
                LineKind::Paragraph,
                LineKind::Fence,
                LineKind::Fence,
                LineKind::Fence,
                LineKind::Bullet
            ]
        );
    }

    #[test]
    fn an_unclosed_fence_is_a_paragraph() {
        assert_eq!(
            body_lines("```\nSend the deck")[1].kind,
            LineKind::Paragraph
        );
    }

    #[test]
    fn crlf_bodies_read_like_lf() {
        assert_eq!(
            body_lines("- Book a room\r\n- Call Yash\r\n"),
            body_lines("- Book a room\n- Call Yash\n")
        );
    }

    #[test]
    fn set_checkbox_flips_only_that_line() {
        let body = "- [ ] Send invoice\r\n- [ ] Book a room\r\n";
        let ticked = set_checkbox(body, "Send invoice", true).unwrap();
        assert_eq!(ticked, "- [x] Send invoice\r\n- [ ] Book a room\r\n");
        let back = set_checkbox(&ticked, "Send invoice", false).unwrap();
        assert_eq!(back, body);
        let styled = "  * [X] **Send** invoice";
        assert_eq!(
            set_checkbox(styled, "Send invoice", false).unwrap(),
            "  * [ ] **Send** invoice"
        );
    }

    #[test]
    fn set_checkbox_returns_none_when_no_task_line_matches() {
        let body = "- [ ] Send invoice\n- Book a room\n```\n- [ ] In a fence\n```\n";
        assert_eq!(set_checkbox(body, "Nothing here", true), None);
        assert_eq!(set_checkbox(body, "Send invoice", false), None);
        assert_eq!(set_checkbox(body, "Book a room", true), None);
        assert_eq!(set_checkbox(body, "In a fence", true), None);
    }
}
