//! SIGKILL victim for the task-8 kill harness (`tests/kill_harness.rs`).
//!
//! Opens the durable store, resumes from the fsync'd journal, and performs
//! `ops_per_run` acknowledged saves — rotating overwrites of 50 notes,
//! simulating editor typing (`rev` bumps) and capture saves (new ids wrap
//! around as the seq grows). Every save is journaled **after** the store
//! acknowledges it: `seq\tid\trev\thash\n` + `sync_all`. A SIGKILL at any
//! point is therefore recoverable: the next run resumes at the first
//! unjournaled seq and re-applies it idempotently (same id/rev/content),
//! so the journal stays an exact record of acknowledged operations.
//!
//! Usage: `kill_writer <db_path> <journal_path> <ops_per_run>`

use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;

use neutron::ports::{content_hash_for, NoteRecord, NoteRepo};
use neutron::store::SqliteNoteRepo;
use neutron::wire::NeutronResult;

/// Deterministic op content: a pure function of (id, rev). The verifier
/// replays this to check store-ahead-of-journal revs (an op acked but
/// SIGKILLed before its journal fsync is durable yet unjournaled; the next
/// cycle re-applies it idempotently, so its content is always this).
fn op_content(id: &str, rev: i64) -> (String, String, Vec<String>) {
    let title = format!("note {id} edit {rev}");
    let body = format!("{id} revision {rev}: the quick brown fox jumps over the lazy dogs");
    let tags = vec![format!("edit-{rev}")];
    (title, body, tags)
}

/// One journal line: `seq\tid\trev\thash`.
fn parse_line(line: &str) -> Option<(u64, String, i64, String)> {
    let mut parts = line.split('\t');
    let seq: u64 = parts.next()?.parse().ok()?;
    let id = parts.next()?.to_string();
    let rev: i64 = parts.next()?.parse().ok()?;
    let hash = parts.next()?.to_string();
    if parts.next().is_some() {
        return None;
    }
    Some((seq, id, rev, hash))
}

/// Scan the journal: per-note op counts (for deterministic revs) and the
/// last acknowledged seq. A torn tail (no trailing newline — SIGKILL hit
/// mid-`sync_all`) is truncated so later appends stay clean.
fn scan_journal(path: &Path) -> (HashMap<String, u64>, u64) {
    let mut counts: HashMap<String, u64> = HashMap::new();
    let mut last_seq = 0u64;
    let file = match OpenOptions::new().read(true).write(true).open(path) {
        Ok(f) => f,
        Err(_) => return (counts, last_seq), // fresh journal
    };
    // Truncate a torn tail: the journal must always end with '\n'.
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len > 0 {
        let mut file = file;
        let mut tail = [0u8; 1];
        let mut pos = len;
        let mut found_nl = false;
        while pos > 0 {
            pos -= 1;
            file.seek(SeekFrom::Start(pos)).ok();
            if file.read_exact(&mut tail).is_err() {
                break;
            }
            if tail[0] == b'\n' {
                found_nl = true;
                break;
            }
        }
        if !found_nl {
            // No newline at all: the whole file is one torn line.
            file.set_len(0).ok();
            return (counts, last_seq);
        }
        file.set_len(pos + 1).ok();
        file.seek(SeekFrom::Start(0)).ok();
        let reader = BufReader::new(file);
        for line in reader.lines() {
            let line = match line {
                Ok(l) => l,
                Err(_) => break,
            };
            if let Some((seq, id, _rev, _hash)) = parse_line(&line) {
                *counts.entry(id).or_insert(0) += 1;
                last_seq = last_seq.max(seq);
            }
        }
    }
    (counts, last_seq)
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 4 {
        eprintln!("usage: kill_writer <db_path> <journal_path> <ops_per_run>");
        std::process::exit(2);
    }
    let db_path = Path::new(&args[1]);
    let journal_path = Path::new(&args[2]);
    let ops_per_run: u64 = args[3].parse().expect("ops_per_run is a number");

    let repo = SqliteNoteRepo::open(db_path).expect("open store");
    let (mut counts, last_seq) = scan_journal(journal_path);
    let mut journal = OpenOptions::new()
        .create(true)
        .append(true)
        .open(journal_path)
        .expect("open journal");

    // 50 rotating ids: every note is created once, then overwritten —
    // editor typing (rev bumps) plus capture saves (new content). Content
    // is a pure function of (id, rev) so a SIGKILLed-then-retried op is
    // bit-identical.
    for seq in (last_seq + 1)..=(last_seq + ops_per_run) {
        let id = format!("kill-note-{:02}", seq % 50);
        let rev = (*counts.get(&id).unwrap_or(&0) as i64) + 1;
        let (title, body, tags) = op_content(&id, rev);
        let now = "2026-09-30T00:00:00.000Z".to_string();
        let note = NoteRecord {
            id: id.clone(),
            rev,
            title,
            body,
            tags,
            meta: serde_json::Map::new(),
            created_at: now.clone(),
            updated_at: now,
            legacy_id: None,
            content_hash: String::new(), // the store computes it
        };
        let saved = match repo.save(note).await {
            NeutronResult::OkResult { value, .. } => value,
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("save failed at seq {seq}: {error:?}");
                std::process::exit(1);
            }
        };
        // Sanity: the store's hash must match the canonical computation.
        debug_assert_eq!(
            saved.content_hash,
            content_hash_for(&saved.title, &saved.body, &saved.tags)
        );
        // Journal AFTER the ack, then fsync: this line existing means the
        // op is durable.
        writeln!(journal, "{seq}\t{id}\t{rev}\t{}", saved.content_hash).expect("journal write");
        journal.sync_all().expect("journal fsync");
        *counts.entry(id).or_insert(0) += 1;
    }
}
