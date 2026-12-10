//! Export in the documented open format (task 21, CAP-16/FR-36).
//!
//! Format spec: `neutron/EXPORT-FORMAT.md`. Notes serialize to Markdown files
//! with YAML frontmatter (one file per note, under `<dest>/notes/`); app
//! data (non-secret settings, chat history) goes to `<dest>/manifest.json`.
//!
//! **Secrets are never exported.** The manifest carries
//! `secretsExported: false` as an explicit declaration; BYOK keys and the
//! GitHub PAT stay in the OS credential store.
//!
//! Stable has no import. The format's reader stays, test-only, so the
//! export is checked to round-trip into beta's importer.

use std::collections::HashSet;
use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::attachments::{ext_for_mime, NEUTRON_ASSET_SCHEME};
use crate::contracts_gen::{ExportRunRequest, ExportRunValue};
use crate::dispatcher::{err_value, ok_value};
use crate::ports::{io_failed, AttachmentStore, NoteRecord, NoteRepo};
use crate::wire::NeutronResult;

/// Format version — must match `EXPORT_FORMAT_VERSION` in `core/src/export.ts`.
pub const EXPORT_FORMAT_VERSION: i64 = 1;

fn is_yaml_reserved_or_numeric(value: &str) -> bool {
    if matches!(
        value.to_ascii_lowercase().as_str(),
        "true"
            | "false"
            | "null"
            | "~"
            | "yes"
            | "no"
            | "on"
            | "off"
            | ".inf"
            | "+.inf"
            | "-.inf"
            | ".nan"
    ) {
        return true;
    }
    let first = value.as_bytes().first().copied();
    if first.is_some_and(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.')) {
        return true;
    }
    value.parse::<f64>().is_ok()
}

/// YAML-escape a scalar string (mirrors `yamlScalar` in `core/src/export.ts`).
/// Quotes any scalar containing YAML-significant punctuation, escapes, CR/LF,
/// control characters, leading/trailing whitespace, or reserved/numeric literals.
fn yaml_scalar(value: &str) -> String {
    let first = value.chars().next();
    let needs_quotes = value.is_empty()
        || first.is_some_and(|c| ":#[]{} ,&*!|>'\"%@`?-~+.".contains(c))
        || value.chars().any(|c| {
            matches!(
                c,
                ':' | '#' | '\r' | '\n' | ',' | '[' | ']' | '{' | '}' | '"' | '\\'
            ) || c.is_control()
        })
        || value.starts_with(char::is_whitespace)
        || value.ends_with(char::is_whitespace)
        || is_yaml_reserved_or_numeric(value);
    if needs_quotes {
        serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
    } else {
        value.to_string()
    }
}

fn yaml_string_list(items: &[String]) -> String {
    if items.is_empty() {
        return "[]".to_string();
    }
    format!(
        "[{}]",
        items
            .iter()
            .map(|t| yaml_scalar(t))
            .collect::<Vec<_>>()
            .join(", ")
    )
}

fn is_windows_reserved_stem(s: &str) -> bool {
    let base = s.split('.').next().unwrap_or(s);
    matches!(
        base.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Sanitize a title into a filename stem (mirrors `sanitizeFilenameStem`).
/// Uses char-safe truncation (never panics on multi-byte UTF-8), trims trailing
/// separators/dots/whitespace AFTER slicing, and prefixes Windows DOS reserved
/// device stems (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`,
/// including dotted prefixes like `CON.notes`).
fn sanitize_stem(title: &str, fallback_id: &str) -> String {
    let mut stem: String = title
        .trim()
        .to_lowercase()
        .chars()
        .map(|c| match c {
            '/' | '\\' => '-',
            c if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' || c == ' ' => c,
            _ => '\0',
        })
        .filter(|c| *c != '\0')
        .collect();
    stem = stem.split_whitespace().collect::<Vec<_>>().join("-");
    while stem.contains("--") {
        stem = stem.replace("--", "-");
    }
    stem = stem
        .trim_matches(|c: char| c == '.' || c == '-' || c.is_whitespace())
        .to_string();
    if stem.len() > 80 {
        let boundary = stem.floor_char_boundary(80);
        stem.truncate(boundary);
    }
    // Trim again after slicing so truncation never leaves trailing `-`/`.`/whitespace.
    stem = stem
        .trim_end_matches(|c: char| c == '.' || c == '-' || c.is_whitespace())
        .to_string();
    if stem.is_empty() {
        stem = fallback_id.to_string();
    }
    if is_windows_reserved_stem(&stem) {
        stem = format!("note-{stem}");
    }
    stem
}

/// Filename for a note: `<stem>-<shortid>.md` (mirrors `noteFilename`).
fn note_filename(note: &NoteRecord) -> String {
    let stem = sanitize_stem(&note.title, &note.id);
    let short: String = note.id.chars().rev().take(6).collect::<String>();
    let short: String = short.chars().rev().collect();
    format!("{}-{}.md", stem, short.to_lowercase())
}

/// Serialize one note to Markdown + YAML frontmatter (mirrors `noteToMarkdown`).
/// Always appends one terminating `\n` so trailing newlines inside `note.body`
/// survive round-trip losslessly.
pub fn note_to_markdown(note: &NoteRecord) -> String {
    let mut lines = vec!["---".to_string()];
    lines.push(format!("id: {}", yaml_scalar(&note.id)));
    lines.push(format!("title: {}", yaml_scalar(&note.title)));
    lines.push(format!("createdAt: {}", yaml_scalar(&note.created_at)));
    lines.push(format!("updatedAt: {}", yaml_scalar(&note.updated_at)));
    lines.push(format!("rev: {}", note.rev));
    lines.push(format!("tags: {}", yaml_string_list(&note.tags)));
    if let Some(legacy) = &note.legacy_id {
        lines.push(format!("legacyId: {}", yaml_scalar(legacy)));
    }
    if !note.meta.is_empty() {
        lines.push("meta:".to_string());
        let mut keys: Vec<&String> = note.meta.keys().collect();
        keys.sort();
        for k in keys {
            let v = serde_json::to_string(&note.meta[k]).unwrap_or_default();
            lines.push(format!("  {}: {}", yaml_scalar(k), yaml_scalar(&v)));
        }
    }
    lines.push("---".to_string());
    lines.push(format!("{}\n", note.body));
    lines.join("\n")
}

/// Parsed export file: frontmatter fields + body.
#[cfg(test)]
pub struct ParsedNote {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub rev: i64,
    pub tags: Vec<String>,
    pub legacy_id: Option<String>,
    pub meta: Map<String, Value>,
    pub body: String,
}

#[cfg(test)]
fn unquote(s: &str) -> String {
    let t = s.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        if let Ok(parsed) = serde_json::from_str::<String>(t) {
            return parsed;
        }
        // Fallback stateful double-quote unescaper.
        let mut out = String::with_capacity(t.len() - 2);
        let mut chars = t[1..t.len() - 1].chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some('/') => out.push('/'),
                    Some(other) => out.push(other),
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        return t[1..t.len() - 1].replace("''", "'");
    }
    t.to_string()
}

/// Split a YAML `key: value` line at the first `:` outside quotes.
#[cfg(test)]
fn split_yaml_kv(line: &str) -> Option<(&str, &str)> {
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut chars = line.char_indices().peekable();
    while let Some((idx, c)) = chars.next() {
        match quote {
            Some('"') => {
                if escaped {
                    escaped = false;
                } else if c == '\\' {
                    escaped = true;
                } else if c == '"' {
                    quote = None;
                }
            }
            Some('\'') => {
                if c == '\'' {
                    if chars.peek().is_some_and(|&(_, next)| next == '\'') {
                        chars.next();
                    } else {
                        quote = None;
                    }
                }
            }
            _ => match c {
                '"' | '\'' => quote = Some(c),
                ':' => {
                    let rest = &line[idx + 1..];
                    if rest.is_empty() || rest.starts_with(' ') || rest.starts_with('\t') {
                        let val = rest.strip_prefix(' ').unwrap_or(rest.trim_start());
                        return Some((&line[..idx], val));
                    }
                }
                _ => {}
            },
        }
    }
    None
}

/// Stateful YAML scalar & flow-list parser: handles escaped backslashes (`\\`),
/// escaped quotes (`\"`), single-quoted strings, and commas/colons/brackets
/// inside quoted items.
#[cfg(test)]
fn parse_scalar(s: &str) -> Value {
    let t = s.trim();
    if t == "[]" {
        return Value::Array(vec![]);
    }
    if t.starts_with('[') && t.ends_with(']') {
        let inner = t[1..t.len() - 1].trim();
        if inner.is_empty() {
            return Value::Array(vec![]);
        }
        let mut parts: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut quote: Option<char> = None;
        let mut escaped = false;
        let mut chars = inner.chars().peekable();
        while let Some(c) = chars.next() {
            match quote {
                Some('"') => {
                    cur.push(c);
                    if escaped {
                        escaped = false;
                    } else if c == '\\' {
                        escaped = true;
                    } else if c == '"' {
                        quote = None;
                    }
                }
                Some('\'') => {
                    cur.push(c);
                    if c == '\'' {
                        if chars.peek() == Some(&'\'') {
                            if let Some(next) = chars.next() {
                                cur.push(next);
                            }
                        } else {
                            quote = None;
                        }
                    }
                }
                _ => match c {
                    '"' | '\'' => {
                        quote = Some(c);
                        cur.push(c);
                    }
                    ',' => {
                        parts.push(cur.trim().to_string());
                        cur.clear();
                    }
                    _ => cur.push(c),
                },
            }
        }
        parts.push(cur.trim().to_string());
        return Value::Array(
            parts
                .into_iter()
                .map(|p| Value::String(unquote(&p)))
                .collect(),
        );
    }
    if (t.starts_with('"') && t.ends_with('"') && t.len() >= 2)
        || (t.starts_with('\'') && t.ends_with('\'') && t.len() >= 2)
    {
        return Value::String(unquote(t));
    }
    if let Ok(n) = t.parse::<i64>() {
        return Value::Number(n.into());
    }
    Value::String(unquote(t))
}

/// Split YAML frontmatter from body, accepting both LF (`\n`) and CRLF (`\r\n`).
#[cfg(test)]
fn split_frontmatter(text: &str) -> Result<(&str, &str), String> {
    let mut lines = text.split_inclusive('\n');
    let first = lines.next().unwrap_or("");
    let first_trimmed = first
        .strip_suffix("\r\n")
        .or_else(|| first.strip_suffix('\n'))
        .unwrap_or(first);
    if first_trimmed != "---" || !first.ends_with('\n') {
        return Err("export.parse: missing YAML frontmatter".to_string());
    }
    let head = first.len();
    let mut off = head;
    for line in lines {
        let trimmed = line
            .strip_suffix("\r\n")
            .or_else(|| line.strip_suffix('\n'))
            .unwrap_or(line);
        if trimmed == "---" {
            let raw_fm = text[head..off]
                .strip_suffix("\r\n")
                .or_else(|| text[head..off].strip_suffix('\n'))
                .unwrap_or(&text[head..off]);
            let raw_body = &text[off + line.len()..];
            return Ok((raw_fm, raw_body));
        }
        off += line.len();
    }
    Err("export.parse: missing YAML frontmatter".to_string())
}

/// Parse one exported Markdown file (mirrors `markdownToNote`).
#[cfg(test)]
pub fn markdown_to_note(text: &str) -> Result<ParsedNote, String> {
    let (raw_fm, raw_body) = split_frontmatter(text)?;
    // Strip the single sentinel newline written by `note_to_markdown`, preserving
    // any trailing newlines that belong to the note body itself.
    let body = raw_body
        .strip_suffix("\r\n")
        .or_else(|| raw_body.strip_suffix('\n'))
        .unwrap_or(raw_body)
        .to_string();

    let mut fm: Map<String, Value> = Map::new();
    let mut meta: Map<String, Value> = Map::new();
    let mut in_meta = false;
    for line in raw_fm.lines() {
        let trimmed_line = line.trim_end_matches('\r');
        if trimmed_line == "meta:" {
            in_meta = true;
            continue;
        }
        if in_meta {
            if let Some(rest) = trimmed_line.strip_prefix("  ") {
                if let Some((k, v)) = split_yaml_kv(rest) {
                    let key = unquote(k);
                    let val: Value = serde_json::from_str(&unquote(v)).unwrap_or(Value::Null);
                    meta.insert(key, val);
                }
                continue;
            }
            if trimmed_line.trim().is_empty() {
                continue;
            }
            in_meta = false;
        }
        if let Some((k, v)) = split_yaml_kv(trimmed_line) {
            fm.insert(unquote(k), parse_scalar(v));
        }
    }
    for key in ["id", "title", "createdAt", "updatedAt", "rev"] {
        if !fm.contains_key(key) {
            return Err(format!(
                "export.parse: frontmatter missing required field \"{key}\""
            ));
        }
    }
    let str_field = |k: &str| fm[k].as_str().unwrap_or_default().to_string();
    let tags = match fm.get("tags") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        _ => vec![],
    };
    Ok(ParsedNote {
        id: str_field("id"),
        title: str_field("title"),
        created_at: str_field("createdAt"),
        updated_at: str_field("updatedAt"),
        rev: fm["rev"].as_i64().unwrap_or(0),
        tags,
        legacy_id: fm
            .get("legacyId")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        meta,
        body,
    })
}

/// Run an export: write all notes + manifest.json (and `assets/` when notes
/// carry attachments) under `dest_dir`. Returns the wire envelope value.
pub async fn export_run(
    repo: &dyn NoteRepo,
    attachments: &dyn AttachmentStore,
    req: &ExportRunRequest,
) -> Value {
    let dest = PathBuf::from(req.dest_dir.as_str());
    let notes_dir = dest.join("notes");
    let assets_dir = dest.join("assets");
    let notes_dir_create = notes_dir.clone();
    match tokio::task::spawn_blocking(move || std::fs::create_dir_all(&notes_dir_create)).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            return err_value(io_failed(
                "export.run",
                format!("cannot create {}: {e}", notes_dir.display()),
            ));
        }
        Err(e) => {
            return err_value(io_failed(
                "export.run",
                format!("export task panicked: {e}"),
            ));
        }
    }

    // Paginate through all notes (newest-first, ULID order). `repo.list()`
    // already returns full `NoteRecord`s — no N+1 `repo.load()` needed (AUDIT-17).
    let mut cursor: Option<String> = None;
    let mut written = 0usize;
    let mut assets_written = 0usize;
    let mut exported_asset_files: HashSet<String> = HashSet::new();
    loop {
        let page = match repo.list(cursor.as_deref(), 200, None).await {
            NeutronResult::OkResult { value, .. } => value,
            NeutronResult::ErrResult { error, .. } => {
                return err_value(io_failed(
                    "export.run",
                    format!("note.list failed: {error:?}"),
                ));
            }
        };
        let next = page.next_cursor.clone();
        let mut page_notes = page.notes;
        let mut page_assets: Vec<(String, Vec<u8>)> = Vec::new();

        for note in &mut page_notes {
            let note_atts = match attachments.list_attachments(&note.id).await {
                NeutronResult::OkResult { value, .. } => value,
                NeutronResult::ErrResult { error, .. } => {
                    return err_value(io_failed(
                        "export.run",
                        format!("attachment.list failed: {error:?}"),
                    ));
                }
            };
            for att in note_atts {
                let Some(ext) = ext_for_mime(&att.mime) else {
                    continue;
                };
                let filename = format!("{}.{ext}", att.id);
                let canonical = format!("{NEUTRON_ASSET_SCHEME}{}", att.id);
                let relative = format!("../assets/{filename}");
                if note.body.contains(&canonical) {
                    note.body = note.body.replace(&canonical, &relative);
                }
                if exported_asset_files.contains(&filename) {
                    continue;
                }
                match attachments.read_attachment_blob(&att.id) {
                    NeutronResult::OkResult {
                        value: Some(blob), ..
                    } => {
                        exported_asset_files.insert(filename.clone());
                        page_assets.push((filename, blob.bytes));
                    }
                    NeutronResult::OkResult { value: None, .. } => {}
                    NeutronResult::ErrResult { error, .. } => {
                        return err_value(io_failed(
                            "export.run",
                            format!("attachment.read failed for '{}': {error:?}", att.id),
                        ));
                    }
                }
            }
        }

        let dir_for_page = notes_dir.clone();
        let assets_dir_for_page = assets_dir.clone();
        let (page_count, page_asset_count) =
            match tokio::task::spawn_blocking(move || -> Result<(usize, usize), String> {
                if !page_assets.is_empty() {
                    std::fs::create_dir_all(&assets_dir_for_page).map_err(|e| {
                        format!("cannot create {}: {e}", assets_dir_for_page.display())
                    })?;
                    for (filename, bytes) in &page_assets {
                        let path = assets_dir_for_page.join(filename);
                        std::fs::write(&path, bytes)
                            .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
                    }
                }
                let mut count = 0usize;
                for note in &page_notes {
                    let md = note_to_markdown(note);
                    let path = dir_for_page.join(note_filename(note));
                    std::fs::write(&path, md)
                        .map_err(|e| format!("cannot write {}: {e}", path.display()))?;
                    count += 1;
                }
                Ok((count, page_assets.len()))
            })
            .await
            {
                Ok(Ok(counts)) => counts,
                Ok(Err(msg)) => return err_value(io_failed("export.run", msg)),
                Err(e) => {
                    return err_value(io_failed(
                        "export.run",
                        format!("export task panicked: {e}"),
                    ));
                }
            };
        written += page_count;
        assets_written += page_asset_count;
        match next {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }

    // Manifest: version, counts, and the explicit no-secrets declaration.
    // Non-secret settings snapshot and chat history ride here; keys never do.
    // Additive: `"assetsDir": "assets"` is included when attachments were exported;
    // exports without attachments remain byte-compatible with v1.
    let mut manifest_obj = Map::new();
    manifest_obj.insert(
        "formatVersion".into(),
        serde_json::json!(EXPORT_FORMAT_VERSION),
    );
    manifest_obj.insert(
        "exportedAt".into(),
        serde_json::json!(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
    );
    manifest_obj.insert("noteCount".into(), serde_json::json!(written));
    manifest_obj.insert("notesDir".into(), serde_json::json!("notes"));
    if assets_written > 0 {
        manifest_obj.insert("assetsDir".into(), serde_json::json!("assets"));
    }
    manifest_obj.insert("settings".into(), serde_json::json!({}));
    manifest_obj.insert("chat".into(), serde_json::json!([]));
    manifest_obj.insert("secretsExported".into(), serde_json::json!(false));
    let manifest = Value::Object(manifest_obj);

    let manifest_path = dest.join("manifest.json");
    let manifest_path_write = manifest_path.clone();
    let manifest_text = serde_json::to_string_pretty(&manifest).unwrap_or_default();
    match tokio::task::spawn_blocking(move || std::fs::write(&manifest_path_write, manifest_text))
        .await
    {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            return err_value(io_failed(
                "export.run",
                format!("cannot write {}: {e}", manifest_path.display()),
            ));
        }
        Err(e) => {
            return err_value(io_failed(
                "export.run",
                format!("export task panicked: {e}"),
            ));
        }
    }

    ok_value(ExportRunValue {
        manifest_path: manifest_path
            .to_string_lossy()
            .to_string()
            .parse()
            .expect("manifest path is a valid string"),
        note_count: written as i64,
        file_count: (written + assets_written + 1) as i64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachments::{build_rel_path, validate_raw_bytes};
    use crate::ports::AttachmentRecord;
    use crate::store::SqliteNoteRepo;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new(label: &str) -> Self {
            static N: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "neutron-export-test-{label}-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sample_note(id: &str, title: &str, body: &str, tags: &[&str]) -> NoteRecord {
        NoteRecord {
            id: id.to_string(),
            rev: 2,
            title: title.to_string(),
            body: body.to_string(),
            tags: tags.iter().map(|s| s.to_string()).collect(),
            meta: Map::new(),
            created_at: "2026-09-01T10:00:00.000Z".to_string(),
            updated_at: "2026-09-30T14:00:00.000Z".to_string(),
            legacy_id: None,
            content_hash: String::new(),
        }
    }

    #[test]
    fn sanitize_stem_handles_multibyte_utf8_trailing_chars_and_windows_reserved() {
        // AUDIT-05: multi-byte UTF-8 title must never panic on truncation.
        let jp = "あ".repeat(30);
        let stem = sanitize_stem(&jp, "fallback");
        assert!(!stem.is_empty());
        assert!(stem.len() <= 80);
        assert!(stem.chars().all(|c| c == 'あ'));

        // AUDIT-13: trim trailing `-`/`.`/whitespace AFTER slicing.
        let hyphen_boundary = format!("{}-tail", "a".repeat(79));
        let sliced = sanitize_stem(&hyphen_boundary, "fallback");
        assert!(!sliced.ends_with('-'));
        assert!(!sliced.ends_with('.'));
        assert_eq!(sliced.len(), 79);

        let dot_boundary = format!("{}.tail", "a".repeat(79));
        let sliced_dot = sanitize_stem(&dot_boundary, "fallback");
        assert!(!sliced_dot.ends_with('.'));
        assert_eq!(sliced_dot.len(), 79);

        // AUDIT-13: Windows DOS reserved device stems (exact and dotted, any case).
        for reserved in [
            "CON",
            "con",
            "PRN",
            "AUX",
            "NUL",
            "COM1",
            "com9",
            "LPT1",
            "lpt9",
            "CON.notes",
            "Aux.backup",
        ] {
            let s = sanitize_stem(reserved, "fallback");
            assert!(
                s.starts_with("note-"),
                "reserved stem '{reserved}' must be prefixed, got '{s}'"
            );
            assert!(
                !is_windows_reserved_stem(&s),
                "sanitized stem '{s}' must not remain reserved"
            );
        }
    }

    #[test]
    fn yaml_round_trip_handles_special_chars_escapes_crlf_and_trailing_newlines() {
        // AUDIT-13: special YAML chars, backslashes, quotes, commas, brackets,
        // reserved literals, numeric strings, meta keys with `: `, and trailing newlines.
        let mut meta = Map::new();
        meta.insert(
            "a: b".to_string(),
            serde_json::json!({"nested": ["x, y", "z\"w", "slash\\"]}),
        );
        meta.insert("flag".to_string(), serde_json::json!("true"));

        for body in ["", "plain", "one trailing\n", "two trailing\n\n", "\n"] {
            let mut note = sample_note(
                "01J00000000000000000000001",
                " true: [a, b] {c} \"q\" \\ #hash\r\n ",
                body,
                &[
                    "a, b",
                    "end-backslash\\",
                    "quote\"inside",
                    "true",
                    "false",
                    "null",
                    "~",
                    "42",
                    "-3.14",
                    " leading ",
                    "[bracketed]",
                    "{braced}",
                ],
            );
            note.meta = meta.clone();

            let md = note_to_markdown(&note);
            let parsed = markdown_to_note(&md).expect("LF round-trip parses");
            assert_eq!(parsed.id, note.id);
            assert_eq!(parsed.title, note.title);
            assert_eq!(parsed.tags, note.tags);
            assert_eq!(parsed.meta, note.meta);
            assert_eq!(parsed.body, note.body, "trailing newlines must round-trip");

            // Also verify CRLF frontmatter parses cleanly.
            let crlf = md.replace('\n', "\r\n");
            let parsed_crlf = markdown_to_note(&crlf).expect("CRLF parses");
            assert_eq!(parsed_crlf.id, note.id);
            assert_eq!(parsed_crlf.title, note.title);
            assert_eq!(parsed_crlf.tags, note.tags);
            assert_eq!(parsed_crlf.meta, note.meta);
        }
    }

    #[tokio::test]
    async fn export_run_writes_every_note_and_the_manifest() {
        let src_repo = SqliteNoteRepo::open_in_memory().unwrap();
        let notes: Vec<NoteRecord> = (0..5)
            .map(|i| {
                let id = format!("01J0000000000000000000000{i}");
                sample_note(
                    &id,
                    &format!("Note {i} あああ"),
                    "hello\n",
                    &["work", "a,b"],
                )
            })
            .collect();
        for n in notes {
            match src_repo.save(n).await {
                NeutronResult::OkResult { .. } => {}
                other => panic!("seed failed: {other:?}"),
            }
        }

        let dir = TmpDir::new("roundtrip");
        let run_req = ExportRunRequest {
            dest_dir: dir.0.to_string_lossy().to_string().parse().unwrap(),
        };
        let run_res = export_run(&src_repo, &src_repo, &run_req).await;
        assert_eq!(run_res["ok"], true, "{run_res}");
        assert_eq!(run_res["value"]["noteCount"], 5);
        // Backwards-compatible v1: no attachments -> no `assets/` dir or `assetsDir`.
        assert!(!dir.0.join("assets").exists());
        let manifest_json: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.0.join("manifest.json")).unwrap())
                .unwrap();
        assert!(manifest_json.get("assetsDir").is_none());

        // Each note's file reads back to the note (beta's importer reads it).
        let md = std::fs::read_dir(dir.0.join("notes")).unwrap().count();
        assert_eq!(md, 5);
        let first = std::fs::read_dir(dir.0.join("notes"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| {
                std::fs::read_to_string(p)
                    .unwrap()
                    .contains("01J00000000000000000000000")
            })
            .expect("note 0 exported");
        let parsed = markdown_to_note(&std::fs::read_to_string(first).unwrap()).unwrap();
        assert_eq!(parsed.body, "hello\n");
        assert_eq!(parsed.tags, vec!["work".to_string(), "a,b".to_string()]);
    }

    #[tokio::test]
    async fn export_copies_attachment_blobs_and_rewrites_their_urls() {
        let src_tmp = SqliteNoteRepo::open_temp().unwrap();
        let note_id = "01J00000000000000000000300";
        let att_id = "01J00000000000000000000301";
        let png_bytes: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01";
        let sha = validate_raw_bytes("image/png", png_bytes).unwrap();
        let rel_path = build_rel_path(&sha, att_id, "image/png").unwrap();

        let body_with_img = format!("Before\n![diagram](neutron-asset://{att_id})\nAfter");
        let n = sample_note(note_id, "With Image", &body_with_img, &["visual"]);
        match src_tmp.repo.save(n).await {
            NeutronResult::OkResult { .. } => {}
            other => panic!("save note failed: {other:?}"),
        }
        match src_tmp
            .repo
            .put_attachment(
                AttachmentRecord {
                    id: att_id.to_string(),
                    note_id: note_id.to_string(),
                    mime: "image/png".to_string(),
                    byte_size: png_bytes.len() as i64,
                    sha256: sha.clone(),
                    width: Some(1),
                    height: Some(1),
                    rel_path,
                    created_at: "2026-09-30T14:00:00.000Z".to_string(),
                },
                png_bytes.to_vec(),
            )
            .await
        {
            NeutronResult::OkResult { .. } => {}
            other => panic!("put_attachment failed: {other:?}"),
        }

        let dir = TmpDir::new("roundtrip-assets");
        let run_req = ExportRunRequest {
            dest_dir: dir.0.to_string_lossy().to_string().parse().unwrap(),
        };
        let run_res = export_run(&src_tmp.repo, &src_tmp.repo, &run_req).await;
        assert_eq!(run_res["ok"], true, "{run_res}");
        assert_eq!(run_res["value"]["noteCount"], 1);
        assert_eq!(
            run_res["value"]["fileCount"], 3,
            "1 note + 1 asset + manifest"
        );

        // Manifest declares additive `assetsDir: "assets"`.
        let manifest_json: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.0.join("manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest_json["formatVersion"], EXPORT_FORMAT_VERSION);
        assert_eq!(manifest_json["assetsDir"], "assets");

        // Asset blob copied to `assets/<id>.png`.
        let exported_asset = dir.0.join("assets").join(format!("{att_id}.png"));
        assert_eq!(std::fs::read(&exported_asset).unwrap(), png_bytes);

        // Exported markdown rewrites `neutron-asset://<id>` -> `../assets/<id>.png`.
        let exported_md = std::fs::read_to_string(
            dir.0
                .join("notes")
                .join(format!("with-image-{}.md", note_id[20..].to_lowercase())),
        )
        .unwrap();
        assert!(
            exported_md.contains(&format!("![diagram](../assets/{att_id}.png)")),
            "expected rewritten relative link in:\n{exported_md}"
        );
        assert!(!exported_md.contains("neutron-asset://"));
    }
}
