//! Structured logging with secret redaction (AD-15, task 7.4).
//!
//! Rules:
//! - Structured JSON to local rolling log files only — **no network egress**
//!   (the file appender never opens a socket).
//! - `Secret` values and note bodies must never reach a log line. Use
//!   [`redact`] on any string that might carry them, and prefer the
//!   `Secret` type (which `Debug`-redacts) over raw strings.
//! - Span/event fields are NOT automatically sanitized: sanitize at the
//!   call site with [`redact_field`] before attaching sensitive values.
//!   This module provides the helpers; callers own the discipline.
//!
//! Retention: daily-rotated files in the app log dir, kept for 7 days.
//! `tracing-appender`'s daily rotation never deletes old files on its own,
//! so [`init_logging`] enforces the window with a startup sweep
//! ([`enforce_retention`]).

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

/// Field names whose values are always redacted, case-insensitive.
const SENSITIVE_FIELDS: &[&str] = &[
    "secret",
    "password",
    "token",
    "api_key",
    "apikey",
    "api-key",
    "x-api-key",
    "x_api_key",
    "authorization",
    "proxy-authorization",
    "proxy_authorization",
    "body",
    "note_body",
    "content",
];

/// Known key prefixes (e.g. `sk-...`, `sk-ant-...`, `github_pat_...`). Any
/// free-text token starting with one of these is redacted by [`redact`].
const KEY_PREFIXES: &[&str] = &[
    "github_pat_",
    "sk-ant-",
    "sk-",
    "xoxb-",
    "xoxp-",
    "ghp_",
    "gho_",
];

/// Redact `value` if `field` names sensitive data, else return it unchanged.
/// Comparison is case-insensitive; matches on exact name or common
/// `*_secret` / `secret_*` affixes.
pub fn redact_field(field: &str, value: &str) -> String {
    let lower = field.to_ascii_lowercase();
    let sensitive = SENSITIVE_FIELDS.iter().any(|s| {
        lower == *s || lower.ends_with(&format!("_{s}")) || lower.starts_with(&format!("{s}_"))
    });
    if sensitive {
        "[REDACTED]".to_string()
    } else {
        value.to_string()
    }
}

/// Redact free text that may contain secret material. Scans every
/// `key=val` / `key: val` segment on each line as well as bare secret token
/// prefixes (`github_pat_`, `ghp_`, `gho_`, `sk-`, `sk-ant-`, `xoxb-`,
/// `xoxp-`) and `Bearer <token>` values (AUDIT-34).
pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for (i, line) in text.lines().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(&redact_line(line));
    }
    out
}

fn is_sensitive_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_FIELDS.iter().any(|s| {
        lower == *s
            || lower.ends_with(&format!("_{s}"))
            || lower.starts_with(&format!("{s}_"))
            || lower.ends_with(&format!("-{s}"))
            || lower.starts_with(&format!("{s}-"))
    })
}

fn is_key_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn is_value_stop_byte(b: u8) -> bool {
    matches!(
        b,
        b' ' | b'\t' | b',' | b';' | b'&' | b')' | b']' | b'}' | b'"' | b'\'' | b'<' | b'>'
    )
}

fn is_token_boundary_before(bytes: &[u8], idx: usize) -> bool {
    idx == 0 || !is_key_char(bytes[idx - 1])
}

fn extract_key_before(line: &str, sep_idx: usize) -> &str {
    let bytes = line.as_bytes();
    let mut end = sep_idx;
    while end > 0 && matches!(bytes[end - 1], b' ' | b'\t') {
        end -= 1;
    }
    if end == 0 {
        return "";
    }
    // Support JSON-style quoted keys such as `"api_key": "..."`.
    if matches!(bytes[end - 1], b'"' | b'\'') {
        let quote = bytes[end - 1];
        let mut start = end - 1;
        while start > 0 && bytes[start - 1] != quote {
            start -= 1;
        }
        if start > 0 && bytes[start - 1] == quote {
            return &line[start..end - 1];
        }
    }
    let mut start = end;
    while start > 0 && is_key_char(bytes[start - 1]) {
        start -= 1;
    }
    &line[start..end]
}

fn scan_quoted_end(bytes: &[u8], start: usize) -> usize {
    let quote = bytes[start];
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' && quote == b'"' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn token_looks_like_assignment(tok: &str) -> bool {
    if let Some((k, _)) = tok.split_once('=') {
        return !k.is_empty() && k.bytes().all(is_key_char);
    }
    if let Some(k) = tok.strip_suffix(':') {
        return !k.is_empty() && k.bytes().all(is_key_char);
    }
    false
}

fn match_auth_scheme(rest: &str) -> Option<usize> {
    for scheme in ["bearer", "basic", "token"] {
        if rest.len() > scheme.len()
            && rest.as_bytes()[..scheme.len()].eq_ignore_ascii_case(scheme.as_bytes())
            && matches!(rest.as_bytes()[scheme.len()], b' ' | b'\t')
        {
            let mut i = scheme.len();
            while i < rest.len() && matches!(rest.as_bytes()[i], b' ' | b'\t') {
                i += 1;
            }
            if i < rest.len() && !is_value_stop_byte(rest.as_bytes()[i]) {
                return Some(i);
            }
        }
    }
    None
}

fn scan_value_end(line: &str, sep_byte: u8, after_ws: usize, key_sensitive: bool) -> usize {
    let bytes = line.as_bytes();
    if after_ws >= bytes.len() {
        return bytes.len();
    }
    if matches!(bytes[after_ws], b'"' | b'\'') {
        return scan_quoted_end(bytes, after_ws);
    }
    if let Some(scheme_offset) = match_auth_scheme(&line[after_ws..]) {
        let mut end = after_ws + scheme_offset;
        while end < bytes.len() && !is_value_stop_byte(bytes[end]) {
            end += 1;
        }
        return end;
    }
    let mut end = after_ws;
    while end < bytes.len() && !is_value_stop_byte(bytes[end]) {
        end += 1;
    }
    if sep_byte == b':' && key_sensitive {
        while end < bytes.len() && matches!(bytes[end], b' ' | b'\t') {
            let mut next_start = end;
            while next_start < bytes.len() && matches!(bytes[next_start], b' ' | b'\t') {
                next_start += 1;
            }
            if next_start >= bytes.len() || is_value_stop_byte(bytes[next_start]) {
                break;
            }
            let mut next_end = next_start;
            while next_end < bytes.len() && !is_value_stop_byte(bytes[next_end]) {
                next_end += 1;
            }
            if token_looks_like_assignment(&line[next_start..next_end]) {
                break;
            }
            end = next_end;
        }
    }
    end
}

fn has_key_prefix(value: &str) -> bool {
    let trimmed = value.trim_matches(|c| c == '"' || c == '\'');
    KEY_PREFIXES.iter().any(|p| {
        trimmed.len() > p.len() && trimmed.as_bytes()[..p.len()].eq_ignore_ascii_case(p.as_bytes())
    })
}

fn redact_assignments(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut copy_from = 0usize;
    let mut pos = 0usize;

    while pos < bytes.len() {
        let Some(rel) = bytes[pos..].iter().position(|&b| b == b'=' || b == b':') else {
            break;
        };
        let sep_idx = pos + rel;
        let sep_byte = bytes[sep_idx];
        let key = extract_key_before(line, sep_idx);
        let key_sensitive = !key.is_empty() && is_sensitive_key(key);

        let mut after_ws = sep_idx + 1;
        while after_ws < bytes.len() && matches!(bytes[after_ws], b' ' | b'\t') {
            after_ws += 1;
        }
        let val_end = scan_value_end(line, sep_byte, after_ws, key_sensitive);
        let value_slice = &line[after_ws..val_end];

        if !value_slice.is_empty() && (key_sensitive || has_key_prefix(value_slice)) {
            out.push_str(&line[copy_from..=sep_idx]);
            out.push_str("[REDACTED]");
            copy_from = val_end;
            pos = val_end;
        } else {
            pos = sep_idx + 1;
        }
    }
    out.push_str(&line[copy_from..]);
    out
}

fn is_bare_secret_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')
}

fn is_bearer_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'+' | b'/' | b'=')
}

fn redact_bare_tokens(line: &str) -> String {
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut copy_from = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if is_token_boundary_before(bytes, i) {
            // Bare `Bearer <token>` anywhere on the line.
            if i + 6 < bytes.len()
                && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
                && matches!(bytes[i + 6], b' ' | b'\t')
            {
                let mut tok_start = i + 6;
                while tok_start < bytes.len() && matches!(bytes[tok_start], b' ' | b'\t') {
                    tok_start += 1;
                }
                let mut tok_end = tok_start;
                while tok_end < bytes.len() && is_bearer_token_char(bytes[tok_end]) {
                    tok_end += 1;
                }
                while tok_end > tok_start && bytes[tok_end - 1] == b'.' {
                    tok_end -= 1;
                }
                if tok_end > tok_start
                    && !line[tok_start..tok_end].eq_ignore_ascii_case("[REDACTED]")
                {
                    out.push_str(&line[copy_from..tok_start]);
                    out.push_str("[REDACTED]");
                    copy_from = tok_end;
                    i = tok_end;
                    continue;
                }
            }

            // Bare secret token prefixes (`github_pat_`, `ghp_`, `gho_`, `sk-`, etc.).
            if let Some(prefix) = KEY_PREFIXES.iter().find(|p| {
                i + p.len() < bytes.len()
                    && bytes[i..i + p.len()].eq_ignore_ascii_case(p.as_bytes())
                    && is_bare_secret_char(bytes[i + p.len()])
            }) {
                let mut tok_end = i + prefix.len();
                while tok_end < bytes.len() && is_bare_secret_char(bytes[tok_end]) {
                    tok_end += 1;
                }
                out.push_str(&line[copy_from..i]);
                out.push_str("[REDACTED]");
                copy_from = tok_end;
                i = tok_end;
                continue;
            }
        }
        i += 1;
    }

    out.push_str(&line[copy_from..]);
    out
}

fn redact_line(line: &str) -> String {
    let after_assignments = redact_assignments(line);
    redact_bare_tokens(&after_assignments)
}
/// Delete rotated log files older than 7 days.
///
/// `tracing-appender`'s daily rotation never deletes old files on its own;
/// the host enforces the retention window at startup (never on hot paths).
/// Only rotated files (`{app_name}.log.<date>`) are candidates — the live
/// `{app_name}.log` is never touched. Failures are swallowed: logging must
/// never crash the app.
fn enforce_retention(log_dir: &Path, app_name: &str) {
    const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
    let prefix = format!("{app_name}.log.");
    let cutoff = SystemTime::now().checked_sub(RETENTION);
    let entries = match std::fs::read_dir(log_dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(&prefix) {
            continue;
        }
        let too_old = entry
            .metadata()
            .and_then(|m| m.modified())
            .map(|mtime| cutoff.is_some_and(|c| mtime < c))
            .unwrap_or(false);
        if too_old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Initialize structured JSON logging.
///
/// - stdout layer: human-readable in debug builds, JSON in release.
/// - file layer: always JSON, daily rotation, 7-day retention, local only.
/// - default level `info`, overridable with `NEUTRON_LOG` (e.g. `debug`).
///
/// Safe to call once at startup; subsequent calls are no-ops.
pub fn init_logging(app_name: &str, log_dir: PathBuf) {
    enforce_retention(&log_dir, app_name);
    let filter =
        EnvFilter::try_new(std::env::var("NEUTRON_LOG").unwrap_or_else(|_| "info".to_string()))
            .unwrap_or_else(|_| EnvFilter::new("info"));

    let file_appender = tracing_appender::rolling::daily(log_dir, format!("{app_name}.log"));
    let (file_writer, _guard) = tracing_appender::non_blocking(file_appender);
    // Leak the guard for the process lifetime: dropping it would lose
    // buffered log lines. This is the documented pattern for apps that
    // never shut the logger down.
    std::mem::forget(_guard);

    let file_layer = tracing_subscriber::fmt::layer()
        .json()
        .with_writer(file_writer)
        .with_span_list(false)
        .with_filter(filter.clone());

    let stdout_layer = {
        #[cfg(debug_assertions)]
        let layer = tracing_subscriber::fmt::layer()
            .with_span_events(tracing_subscriber::fmt::format::FmtSpan::CLOSE)
            .with_filter(filter);
        #[cfg(not(debug_assertions))]
        let layer = tracing_subscriber::fmt::layer().json().with_filter(filter);
        layer
    };

    let _ = tracing_subscriber::registry()
        .with(stdout_layer)
        .with(file_layer)
        .try_init();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sensitive_fields_are_redacted() {
        assert_eq!(redact_field("secret", "hunter2"), "[REDACTED]");
        assert_eq!(redact_field("API_KEY", "abc"), "[REDACTED]");
        assert_eq!(redact_field("body", "note text"), "[REDACTED]");
        assert_eq!(redact_field("old_secret", "x"), "[REDACTED]");
    }
    #[test]
    fn auth_headers_and_key_prefixes_are_redacted() {
        assert_eq!(redact("x-api-key: hunter2"), "x-api-key:[REDACTED]");
        assert_eq!(redact("X-Api-Key: hunter2"), "X-Api-Key:[REDACTED]");
        assert_eq!(
            redact("Authorization: Bearer abc"),
            "Authorization:[REDACTED]"
        );
        assert_eq!(redact("key=sk-ant-xyz"), "key=[REDACTED]");
        assert_eq!(redact("token: sk-12345"), "token:[REDACTED]");
        // Non-sensitive fields are untouched.
        assert_eq!(redact("model: deepseek-chat"), "model: deepseek-chat");
        assert_eq!(redact_field("providerId", "deepseek"), "deepseek");
    }

    #[test]
    fn innocuous_fields_pass_through() {
        assert_eq!(redact_field("note_id", "abc"), "abc");
        assert_eq!(redact_field("rev", "3"), "3");
        assert_eq!(redact_field("title", "Groceries"), "Groceries");
    }

    #[test]
    fn assignment_lines_are_redacted() {
        let redacted = redact("api_key=super-secret-value");
        assert!(!redacted.contains("super-secret-value"));
        assert!(redacted.contains("[REDACTED]"));
    }

    #[test]
    fn plain_lines_pass_through() {
        assert_eq!(redact("note created id=abc"), "note created id=abc");
    }

    #[test]
    fn multi_field_and_bare_tokens_are_redacted() {
        // Sensitive field appearing after non-sensitive fields must still be redacted.
        assert_eq!(
            redact("status=401 api_key=sk-abc"),
            "status=401 api_key=[REDACTED]"
        );
        // Bare secret prefixes anywhere on the line (including github_pat_, ghp_, gho_, sk-).
        assert_eq!(redact("github_pat_12345"), "[REDACTED]");
        assert_eq!(
            redact("leaked github_pat_12345 and ghp_abc999 and gho_xyz111 and sk-secret99."),
            "leaked [REDACTED] and [REDACTED] and [REDACTED] and [REDACTED]."
        );
        // Authorization header with Bearer token.
        assert_eq!(
            redact("Authorization: Bearer secret_tok"),
            "Authorization:[REDACTED]"
        );
        // Bare Bearer token without an Authorization key.
        assert_eq!(
            redact("upstream rejected Bearer secret_tok.abc.def on retry"),
            "upstream rejected Bearer [REDACTED] on retry"
        );
        // Multiple sensitive and non-sensitive fields on a single line (with timestamp colons).
        assert_eq!(
            redact(
                "2026-12-06T06:00:00Z status=401 api_key=sk-abc user=alice token=tok_xyz host=api.example.com"
            ),
            "2026-12-06T06:00:00Z status=401 api_key=[REDACTED] user=alice token=[REDACTED] host=api.example.com"
        );
        // Non-ASCII UTF-8 plus URL query params.
        assert_eq!(
            redact("title=日本語 url=https://api.example.com?api_key=пароль&model=deepseek"),
            "title=日本語 url=https://api.example.com?api_key=[REDACTED]&model=deepseek"
        );
        // Ordinary words containing `sk-` mid-word are not false positives.
        assert_eq!(
            redact("task-123 desk-456 model=deepseek-chat"),
            "task-123 desk-456 model=deepseek-chat"
        );
    }

    #[test]
    fn retention_sweep_removes_only_old_rotated_files() {
        let dir = std::env::temp_dir().join(format!("neutron-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let old = dir.join("neutron.log.2020-01-01");
        std::fs::write(&old, "x").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(8 * 24 * 60 * 60))
            .unwrap();

        // The live log and a recent rotation must survive.
        let live = dir.join("neutron.log");
        std::fs::write(&live, "x").unwrap();
        let recent = dir.join("neutron.log.2999-01-01");
        std::fs::write(&recent, "x").unwrap();
        // Unrelated files are never touched.
        let other = dir.join("other.txt");
        std::fs::write(&other, "x").unwrap();

        enforce_retention(&dir, "neutron");

        assert!(!old.exists(), "old rotated file removed");
        assert!(live.exists(), "live log kept");
        assert!(recent.exists(), "recent rotation kept");
        assert!(other.exists(), "unrelated file kept");
        std::fs::remove_dir_all(&dir).ok();
    }
}
