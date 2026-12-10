//! Bench markers (task 18, slice acceptance).
//!
//! When `--bench-markers=<path>` is passed (or the `NEUTRON_BENCH_MARKERS`
//! env var is set), the host appends `BENCH <event> <unix_ms>` lines to the
//! file (or `BENCH <event> <unix_ms> <json>` via `mark_data`). The `bench/`
//! CLI drives the cold/F2/idle/frames/load probes and parses this file —
//! it is the single source of truth for host-side timing.
//!
//! Design notes:
//! - Zero overhead when disabled: every `mark` is one `Option` check.
//! - Markers are process-local appends (`O_APPEND`); each line is written
//!   with a single `write_all`, which is atomic for this size on both
//!   macOS and Windows.
//! - UI-side markers arrive via the `bench_marker` Tauri command (raw,
//!   outside the typed Neutron IPC contract — bench is not product
//!   surface). The UI calls it unconditionally at instrumentation points;
//!   the host no-ops when markers are disabled.
//! - Marker names are namespaced by origin: `host_*` for host events,
//!   `ui_*` for webview events (prefixed by the command handler).
//! - NEVER log note content, paths, or secrets here — event names and
//!   timestamps only.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

/// Writer for bench marker lines. Managed as Tauri state (`AppHandle::state`)
/// so hotkey/capture code can reach it without threading new parameters.
pub struct BenchMarkers {
    path: Option<PathBuf>,
}

impl BenchMarkers {
    /// Build from CLI args / env. Call once at startup, before anything
    /// else, so `process_start` is the true t0.
    pub fn from_startup() -> Self {
        let path = std::env::args()
            .find_map(|a| a.strip_prefix("--bench-markers=").map(PathBuf::from))
            .or_else(|| {
                std::env::var("NEUTRON_BENCH_MARKERS")
                    .ok()
                    .map(PathBuf::from)
            });
        Self { path }
    }

    /// True when a markers file was configured.
    pub fn enabled(&self) -> bool {
        self.path.is_some()
    }

    /// Append one marker line. Best-effort: a failed write must never break
    /// the app (bench is observability, not function).
    pub fn mark(&self, event: &str) {
        self.mark_inner(event, None);
    }

    /// Append one marker line with a JSON payload (no newlines).
    /// The line is `BENCH <event> <unix_ms> <data>`.
    pub fn mark_data(&self, event: &str, data: &str) {
        let clean_data: String = data.chars().filter(|&c| c != '\n' && c != '\r').collect();
        self.mark_inner(event, Some(&clean_data));
    }

    fn mark_inner(&self, event: &str, data: Option<&str>) {
        let Some(path) = self.path.as_ref() else {
            return;
        };
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        // Sanitize the event name: single token, no whitespace/newlines, so
        // the markers file stays line-oriented and parseable.
        let clean: String = event
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let line = match data {
            Some(d) => format!("BENCH {clean} {ms} {d}\n"),
            None => format!("BENCH {clean} {ms}\n"),
        };
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
        {
            use std::io::Write;
            let _ = f.write_all(line.as_bytes());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_by_default() {
        // No env/args in the test harness → disabled, mark is a no-op.
        let m = BenchMarkers { path: None };
        assert!(!m.enabled());
        m.mark("anything"); // must not panic
    }

    #[test]
    fn writes_parseable_lines() {
        let dir = std::env::temp_dir().join("neutron-bench-test");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("markers.log");
        let _ = std::fs::remove_file(&path);
        let m = BenchMarkers {
            path: Some(path.clone()),
        };
        assert!(m.enabled());
        m.mark("process_start");
        m.mark("evil event\ninjection");
        m.mark_data("sa_run", r#"{"p95":12.5,"dropped":0}"#);
        let content = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].starts_with("BENCH process_start "));
        // Newlines in event names are sanitized — the file stays line-oriented.
        assert!(lines[1].starts_with("BENCH evil_event_injection "));
        assert!(lines[2].starts_with("BENCH sa_run "));
        assert!(lines[2].ends_with(r#"{"p95":12.5,"dropped":0}"#));
        let _ = std::fs::remove_file(&path);
    }
}
