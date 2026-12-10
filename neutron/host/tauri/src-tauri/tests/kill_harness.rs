//! SIGKILL durability test (task 8.3).
//!
//! Runs 100 kill cycles against a file-backed store: each cycle spawns the
//! `kill_writer` example (acknowledged saves, fsync'd journal), SIGKILLs it
//! at a random point mid-write, and starts the next cycle, which recovers
//! via WAL replay + journal resume. Afterwards `kill_verify` asserts:
//! - **no acknowledged loss** — every journaled op's effects are durable
//!   (store-ahead-of-journal from an ack-then-kill is checked against the
//!   writer's deterministic op content, not counted as loss);
//! - `PRAGMA integrity_check` is `ok`.
//!
//! The kill timings use a fixed-seed xorshift so runs are reproducible.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

const CYCLES: usize = 100;
/// ~180 ms of acknowledged saves per cycle on tmpfs (longer on real disk):
/// the 10–160 ms kill delay lands mid-write in nearly every cycle.
const OPS_PER_RUN: u64 = 400;

/// Deterministic xorshift64 (fixed seed: reproducible kill schedule).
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

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn example_bin(name: &str) -> PathBuf {
    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    // Workspace root is three levels up from this crate's manifest dir
    // (neutron/host/tauri/src-tauri -> neutron/).
    manifest_dir()
        .join("..")
        .join("..")
        .join("..")
        .join("target")
        .join(profile)
        .join("examples")
        .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
}

/// `cargo test` compiles examples, but be explicit so this test also works
/// when run standalone.
fn ensure_examples_built() {
    let status = Command::new("cargo")
        .args([
            "build",
            "--example",
            "kill_writer",
            "--example",
            "kill_verify",
        ])
        .current_dir(manifest_dir())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .expect("cargo build --example");
    assert!(status.success(), "example helpers must build");
    assert!(example_bin("kill_writer").exists());
    assert!(example_bin("kill_verify").exists());
}

fn sigkill(child: &mut std::process::Child) {
    let pid = child.id();
    #[cfg(unix)]
    {
        let _ = Command::new("kill").arg("-9").arg(pid.to_string()).status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .status();
    }
    let _ = child.wait();
}

#[test]
fn sigkill_100_cycles_no_acknowledged_loss() {
    ensure_examples_built();
    let work = std::env::temp_dir().join(format!("neutron-kill-{}", std::process::id()));
    if work.exists() {
        std::fs::remove_dir_all(&work).unwrap();
    }
    std::fs::create_dir_all(&work).unwrap();
    let db = work.join("neutron.db");
    let journal = work.join("journal.tsv");

    let mut rng = Rng(0x9E3779B97F4A7C15);
    let writer = example_bin("kill_writer");
    for cycle in 0..CYCLES {
        let mut child = Command::new(&writer)
            .arg(&db)
            .arg(&journal)
            .arg(OPS_PER_RUN.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn kill_writer");
        // Kill 10–160 ms in: almost always mid-write, sometimes after a
        // clean exit (kill then fails harmlessly).
        std::thread::sleep(Duration::from_millis(10 + rng.below(151)));
        sigkill(&mut child);
        if cycle % 25 == 0 {
            eprintln!("kill cycle {cycle}/{CYCLES}");
        }
    }

    let verify = example_bin("kill_verify");
    let out = Command::new(&verify)
        .arg(&db)
        .arg(&journal)
        .output()
        .expect("spawn kill_verify");
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "kill_verify failed:\nstdout: {stdout}\nstderr: {stderr}"
    );
    eprintln!("{stdout}");

    // The journal must be non-trivial: every cycle acked at least one op.
    let acked_ops = std::fs::read_to_string(&journal)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .count();
    assert!(
        acked_ops >= CYCLES,
        "expected >= {CYCLES} acked ops, journal has {acked_ops}"
    );

    std::fs::remove_dir_all(&work).ok();
}
