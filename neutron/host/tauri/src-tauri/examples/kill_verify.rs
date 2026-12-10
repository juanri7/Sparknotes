//! Kill-harness verifier (`tests/kill_harness.rs` companion).
//!
//! Replays the fsync'd journal against the store and asserts the kill-test
//! contract:
//! 1. **No acknowledged loss**: for every note id, the stored `(rev,
//!    content_hash)` equals the journal's last acknowledged op for that id.
//! 2. `PRAGMA integrity_check` returns `ok`.
//!
//! A torn trailing journal line (SIGKILL during `sync_all`) is skipped — it
//! was never acknowledged, so it must not be expected in the store.
//!
//! Usage: `kill_verify <db_path> <journal_path>` — exits 0 on success,
//! non-zero with a diagnostic on failure.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

use neutron::ports::{content_hash_for, NoteRepo};
use neutron::store::SqliteNoteRepo;
use neutron::wire::NeutronResult;

/// Must stay identical to `op_content` in `kill_writer.rs`: the writer's
/// op content is a pure function of (id, rev).
fn op_content(id: &str, rev: i64) -> (String, String, Vec<String>) {
    let title = format!("note {id} edit {rev}");
    let body = format!("{id} revision {rev}: the quick brown fox jumps over the lazy dogs");
    let tags = vec![format!("edit-{rev}")];
    (title, body, tags)
}

fn expected_hash(id: &str, rev: i64) -> String {
    let (title, body, tags) = op_content(id, rev);
    content_hash_for(&title, &body, &tags)
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 {
        eprintln!("usage: kill_verify <db_path> <journal_path>");
        std::process::exit(2);
    }
    let db_path = Path::new(&args[1]);
    let journal_path = Path::new(&args[2]);

    let text = fs::read_to_string(journal_path).expect("read journal");
    // Drop a torn tail: only newline-terminated lines were acknowledged.
    let complete = match text.rfind('\n') {
        Some(i) => &text[..=i],
        None => "",
    };
    let mut last_op: HashMap<String, (u64, i64, String)> = HashMap::new();
    let mut acked = 0u64;
    for (n, line) in complete.lines().enumerate() {
        let mut parts = line.split('\t');
        let (seq, id, rev, hash) = match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some(s), Some(id), Some(r), Some(h)) => (
                s.parse::<u64>(),
                id.to_string(),
                r.parse::<i64>(),
                h.to_string(),
            ),
            _ => {
                eprintln!("malformed journal line {}: {line:?}", n + 1);
                std::process::exit(1);
            }
        };
        let (seq, rev) = match (seq, rev) {
            (Ok(s), Ok(r)) => (s, r),
            _ => {
                eprintln!("malformed journal line {}: {line:?}", n + 1);
                std::process::exit(1);
            }
        };
        if parts.next().is_some() {
            eprintln!("malformed journal line {}: {line:?}", n + 1);
            std::process::exit(1);
        }
        last_op.insert(id, (seq, rev, hash));
        acked += 1;
    }

    let repo = SqliteNoteRepo::open(db_path).expect("open store");
    let mut checked = 0u64;
    for (id, (seq, rev, hash)) in &last_op {
        // The journal itself must be self-consistent: every journaled op's
        // hash equals the deterministic content hash for (id, rev).
        if *hash != expected_hash(id, *rev) {
            eprintln!("journal corrupt: {id} seq {seq} hash mismatch");
            std::process::exit(1);
        }
        let stored = match repo.load(id).await {
            NeutronResult::OkResult { value, .. } => value,
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("load failed for {id}: {error:?}");
                std::process::exit(1);
            }
        };
        match stored {
            Some(note) => {
                // No acknowledged loss, in either kill interleaving:
                // - store == journal: the op is exactly present;
                // - store ahead: the op was acked but SIGKILL landed before
                //   its journal fsync; the retry never ran, but the acked
                //   content is deterministic, so it is still checkable.
                // Store behind the journal is impossible (journal follows
                // the ack) and means real loss.
                if note.rev < *rev {
                    eprintln!(
                        "ACKNOWLEDGED LOSS: {id}: journal seq {seq} acked rev {rev}, \
                         store only has rev {}",
                        note.rev
                    );
                    std::process::exit(1);
                }
                if note.content_hash != expected_hash(id, note.rev) {
                    eprintln!(
                        "CORRUPTION: {id}: stored (rev {}, hash {}) != deterministic content",
                        note.rev, note.content_hash
                    );
                    std::process::exit(1);
                }
                checked += 1;
            }
            None => {
                eprintln!("ACKNOWLEDGED LOSS: {id} (journal seq {seq}) missing from store");
                std::process::exit(1);
            }
        }
    }

    match repo.integrity_check() {
        Ok(status) if status == "ok" => {}
        Ok(status) => {
            eprintln!("integrity_check FAILED: {status}");
            std::process::exit(1);
        }
        Err(e) => {
            eprintln!("integrity_check error: {e}");
            std::process::exit(1);
        }
    }

    println!("kill_verify: {acked} acknowledged ops, {checked} notes checked, integrity ok");
}
