//! Store read-latency bench (task 8.3): seed N notes through the port, then
//! measure `list` and `search` p50/p95/p99 over 300 iterations each.
//!
//! Budgets: search p95 < 50 ms, list p95 < 50 ms — at both 10k and 100k
//! seeded notes.
//!
//! Usage: `store_bench <db_path> <n_notes>`

use std::time::Instant;

use neutron::ports::{NoteRecord, NoteRepo};
use neutron::store::SqliteNoteRepo;
use neutron::wire::NeutronResult;

/// Deterministic xorshift64 (fixed seed: reproducible corpus).
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
}

/// A small pool of "common" words (high document frequency, modeling the
/// head of a Zipfian vocabulary) plus a large generated tail. A real 100k-note
/// corpus has thousands of unique terms; a 50-word vocabulary would make
/// every query match ~30% of the corpus, which is pathological, not
/// representative.
const COMMON_WORDS: &[&str] = &[
    "capture",
    "inbox",
    "project",
    "meeting",
    "design",
    "review",
    "draft",
    "idea",
    "todo",
    "research",
    "paperclip",
    "neutron",
    "spark",
    "rust",
    "tauri",
    "search",
    "index",
    "query",
    "planner",
    "sprint",
    "launch",
    "notes",
    "archive",
    "followup",
    "email",
    "call",
    "doc",
    "spec",
    "prototype",
    "metric",
    "signal",
    "latency",
    "durability",
    "wal",
    "sqlite",
    "fts",
    "cursor",
    "page",
    "limit",
    "offset",
    "keyset",
    "migration",
    "schema",
    "version",
    "journal",
    "fsync",
    "atomic",
    "rename",
    "preimage",
    "undo",
    "rev",
];

const SYL_A: &[&str] = &[
    "bel", "cor", "del", "fen", "gar", "hel", "jor", "kel", "lor", "mar", "nel", "por", "quel",
    "ror", "sel", "tor", "vel", "wen", "xor", "yel", "bren", "cris", "dror", "flin", "gral",
    "prin", "slen", "trun", "blen", "shor",
];

const SYL_B: &[&str] = &[
    "an", "esh", "or", "in", "ar", "el", "un", "ol", "ir", "en", "is", "on", "er", "al", "il",
    "am", "em", "om", "ash", "osh", "ank", "ink", "ost", "est", "and", "end", "ond", "art", "ert",
    "ort", "ava", "evo", "iva", "ova", "ada", "edo", "ido", "odo", "aka", "eko",
];

/// Deterministic vocabulary: common head + 30*40 generated tail terms.
fn build_words() -> Vec<String> {
    let mut words: Vec<String> = COMMON_WORDS.iter().map(|s| s.to_string()).collect();
    for a in SYL_A {
        for b in SYL_B {
            words.push(format!("{a}{b}"));
        }
    }
    words
}

fn percentile(sorted: &mut [u128], pct: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    sorted.sort_unstable();
    let idx = ((pct / 100.0) * (sorted.len() as f64 - 1.0)).round() as usize;
    sorted[idx] as f64 / 1000.0
}

fn report(name: &str, mut micros: Vec<u128>) {
    let p50 = percentile(&mut micros, 50.0);
    let p95 = percentile(&mut micros, 95.0);
    let p99 = percentile(&mut micros, 99.0);
    println!(
        "{name}: n={} p50={p50:.2}ms p95={p95:.2}ms p99={p99:.2}ms",
        micros.len()
    );
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 3 {
        eprintln!("usage: store_bench <db_path> <n_notes>");
        std::process::exit(2);
    }
    let db_path = std::path::Path::new(&args[1]);
    let n: usize = args[2].parse().expect("n_notes is a number");
    if db_path.exists() {
        std::fs::remove_file(db_path).expect("remove stale bench db");
    }
    // WAL sidecars from a previous run would also skew results.
    for ext in ["-wal", "-shm", "-journal"] {
        let mut sidecar = db_path.as_os_str().to_owned();
        sidecar.push(ext);
        let _ = std::fs::remove_file(std::path::Path::new(&sidecar));
    }

    let repo = SqliteNoteRepo::open(db_path).expect("open store");
    let mut rng = Rng(0x12345678ABCDEF01);
    let words = build_words();
    eprintln!("vocabulary: {} terms", words.len());
    let seed_start = Instant::now();
    for i in 0..n {
        let mut w = |k: usize| words[(rng.next() as usize + k) % words.len()].clone();
        let title = format!("{} {} {}", w(i), w(i + 1), w(i + 2));
        let body = format!(
            "{} {} {} {} {} {} {} {} {} {}",
            w(i + 3),
            w(i + 5),
            w(i + 7),
            w(i + 11),
            w(i + 13),
            w(i + 17),
            w(i + 19),
            w(i + 23),
            w(i + 29),
            w(i + 31)
        );
        let tags = vec![w(i + 37).to_string(), w(i + 41).to_string()];
        // ULID-like sortable ids: zero-padded so id DESC == newest first.
        let id = format!("bench-{i:08}");
        let note = NoteRecord {
            id,
            rev: 1,
            title,
            body,
            tags,
            meta: serde_json::Map::new(),
            created_at: "2026-09-30T00:00:00.000Z".to_string(),
            updated_at: "2026-09-30T00:00:00.000Z".to_string(),
            legacy_id: None,
            content_hash: String::new(),
        };
        match repo.save(note).await {
            NeutronResult::OkResult { .. } => {}
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("seed save failed at {i}: {error:?}");
                std::process::exit(1);
            }
        }
        if (i + 1) % 10_000 == 0 {
            eprintln!("seeded {}/{n}", i + 1);
        }
    }
    eprintln!(
        "seeded {n} notes in {:.1}s",
        seed_start.elapsed().as_secs_f64()
    );

    // Warmup (page cache, FTS).
    for _ in 0..20 {
        let _ = repo.list(None, 50, None).await;
        let _ = repo.search("capture", None, 50).await;
    }

    let mut list_micros = Vec::with_capacity(300);
    for _ in 0..300 {
        let t = Instant::now();
        match repo.list(None, 50, None).await {
            NeutronResult::OkResult { .. } => {}
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("list failed: {error:?}");
                std::process::exit(1);
            }
        }
        list_micros.push(t.elapsed().as_micros());
    }
    report(&format!("list  n={n}"), list_micros);

    let mut search_micros = Vec::with_capacity(300);
    for i in 0..300 {
        let q = if i % 3 == 0 {
            format!(
                "{} {}",
                words[i % words.len()].clone(),
                words[(i + 7) % words.len()].clone()
            )
        } else {
            words[i % words.len()].clone()
        };
        let t = Instant::now();
        match repo.search(&q, None, 50).await {
            NeutronResult::OkResult { .. } => {}
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("search failed: {error:?}");
                std::process::exit(1);
            }
        }
        search_micros.push(t.elapsed().as_micros());
    }
    report(&format!("search n={n}"), search_micros);

    // Worst case: a single head-of-vocabulary term matching a large slice of
    // the corpus. Reported separately — the p95 above is over mixed queries.
    let mut worst_micros = Vec::with_capacity(50);
    for _ in 0..50 {
        let t = Instant::now();
        match repo.search("capture", None, 50).await {
            NeutronResult::OkResult { .. } => {}
            NeutronResult::ErrResult { error, .. } => {
                eprintln!("search failed: {error:?}");
                std::process::exit(1);
            }
        }
        worst_micros.push(t.elapsed().as_micros());
    }
    report(&format!("search-worst n={n}"), worst_micros);
    println!(
        "integrity: {}",
        repo.integrity_check().unwrap_or_else(|e| e.to_string())
    );
}
