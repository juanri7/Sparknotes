//! Signed-feed updater with busy-lease gating (task 17, CAP-18).
//!
//! Tauri-free by design: the whole update *policy* lives here — 6 h check
//! cadence, feed-origin allowlist, minisign verify-before-stage, busy-lease
//! plus consent gated restart, and rollback on failed health. The harness
//! exercises it via `suite_updater`.
//!
//! OS-specific mechanics (bundle replace, restart, uninstall) sit behind
//! [`PlatformInstaller`]. The real implementation is the binary-only
//! `OsPlatformInstaller` in `update_install.rs` (declared in `main.rs`,
//! never compiled into the lib or the harness).
//!
//! Wire shape (contracts `update.*` / `system.uninstall`, events
//! `update.available|progress|ready|applied`):
//!
//! ```text
//! check (6 h cadence) → download_and_stage (verify BEFORE any disk write)
//!   → staged → apply_staged (consent command; leases idle +
//!     autosave/settings flushed by the caller) → pending.json written →
//!     installer restarts → new version note_healthy()s on launch →
//!     pending cleared, backup pruned. No health → auto-rollback on next
//!     launch via check_rollback_on_launch().
//! ```

use std::collections::HashMap;
use std::io::{BufReader, Cursor, Read, Seek};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::contracts_gen::{
    NeutronError, UpdateBusyError, UpdateLeaseKind, UpdateState, UpdateStatus,
    UpdateStatusCurrentVersion,
};
use crate::http::Origin;
use crate::ports::{err_result, io_failed, ok_result, EventSink, HttpClient, Updater};
use crate::wire::{envelope, NeutronResult};

/// Maximum update artifact size accepted during streaming download (256 MiB).
const MAX_UPDATE_ARTIFACT_BYTES: u64 = 256 * 1024 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
static TEMP_DOWNLOAD_COUNTER: AtomicU64 = AtomicU64::new(0);

// ---------------------------------------------------------------------------
// Feed configuration
// ---------------------------------------------------------------------------

/// Feed origin. **MUST-CONFIGURE**: set `NEUTRON_UPDATE_FEED_ORIGIN` at
/// build time to the real updates host before release (task 17.2 runbook).
/// The compiled default is a reserved `.invalid` name so a misconfigured
/// build fails loudly instead of phoning home somewhere unintended.
/// The driver refuses to fetch from anywhere else — defense in depth on
/// top of the HTTP client's allowlist, which is this origin alone (see
/// `http.rs` `for_update_feed`).
pub const UPDATE_FEED_ORIGIN: &str = match option_env!("NEUTRON_UPDATE_FEED_ORIGIN") {
    Some(origin) if !origin.is_empty() => origin,
    _ => "https://updates.example.invalid",
};

/// Release channel, baked in at build time via `NEUTRON_UPDATE_CHANNEL`.
/// Manifests live at `{origin}/stable.json` and `{origin}/spike.json`.
pub const UPDATE_CHANNEL: &str = match option_env!("NEUTRON_UPDATE_CHANNEL") {
    Some(channel) => channel,
    None => "stable",
};

/// Automatic check cadence: every six hours (task 17.3).
pub const UPDATE_CHECK_INTERVAL_SECS: u64 = 6 * 3600;

/// Snooze applied by `update.defer`: skip automatic checks for 24 h.
pub const UPDATE_DEFER_SECS: u64 = 24 * 3600;

/// Platform key for the current build, matching the manifest's
/// per-platform map (`darwin-aarch64`, `windows-x86_64`).
pub fn current_platform_key() -> String {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-aarch64".to_string(),
        ("windows", "x86_64") => "windows-x86_64".to_string(),
        (os, arch) => format!("unsupported-{os}-{arch}"),
    }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

/// One platform entry in the update manifest. `signature` is the full raw
/// `.minisig` text produced at release time with a trusted comment binding
/// `version=<v>` and `platform=<p>`. `sha256` is an optional lowercase hex
/// digest checked alongside the minisign signature when present.
#[derive(Debug, Clone, Deserialize)]
pub struct PlatformArtifact {
    pub url: String,
    pub signature: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

/// Static per-channel manifest at `{origin}/{channel}.json`.
#[derive(Debug, Clone, Deserialize)]
pub struct UpdateManifest {
    pub version: String,
    pub notes: String,
    #[serde(default)]
    pub platforms: HashMap<String, PlatformArtifact>,
}

impl UpdateManifest {
    pub fn artifact_for_current_platform(&self) -> Option<&PlatformArtifact> {
        self.platforms.get(&current_platform_key())
    }
}

// ---------------------------------------------------------------------------
// Strict version validation & minisign verification (AUDIT-06)
// ---------------------------------------------------------------------------

/// Validate `version` as strict `X.Y.Z` semver (ASCII digits only, no leading
/// zeros on multi-digit segments, no path separators, no `..`, no prerelease
/// or build metadata). Blocks path traversal when `version` is joined under
/// `staging_dir`.
pub fn validate_semver_strict(version: &str) -> Result<(), NeutronError> {
    let mut parts = version.split('.');
    let Some(major) = parts.next() else {
        return Err(io_failed(
            "update.version",
            format!("invalid version: {version}"),
        ));
    };
    let Some(minor) = parts.next() else {
        return Err(io_failed(
            "update.version",
            format!("invalid version: {version}"),
        ));
    };
    let Some(patch) = parts.next() else {
        return Err(io_failed(
            "update.version",
            format!("invalid version: {version}"),
        ));
    };
    if parts.next().is_some() {
        return Err(io_failed(
            "update.version",
            format!("invalid version: {version}"),
        ));
    }
    for segment in [major, minor, patch] {
        if segment.is_empty()
            || !segment.bytes().all(|b| b.is_ascii_digit())
            || (segment.len() > 1 && segment.starts_with('0'))
            || segment.parse::<u64>().is_err()
        {
            return Err(io_failed(
                "update.version",
                format!("invalid strict X.Y.Z semver: {version}"),
            ));
        }
    }
    Ok(())
}

/// Format the canonical minisign trusted comment that binds an artifact
/// signature to a release `version` and `platform` key:
/// `version=<version>\tplatform=<platform>`.
pub fn format_trusted_comment(version: &str, platform: &str) -> String {
    format!("version={version}\tplatform={platform}")
}

/// Verify that a cryptographically authenticated minisign trusted comment
/// binds the artifact to BOTH `expected_version` and `expected_platform`
/// using exact whitespace-delimited `version=<v>` and `platform=<p>` tokens.
/// Rejects missing, mismatched, or duplicate binding tokens.
pub fn verify_trusted_comment(
    trusted_comment: &str,
    expected_version: &str,
    expected_platform: &str,
) -> Result<(), NeutronError> {
    let mut found_version: Option<&str> = None;
    let mut found_platform: Option<&str> = None;

    for token in trusted_comment.split_whitespace() {
        if let Some(v) = token.strip_prefix("version=") {
            if found_version.replace(v).is_some() {
                return Err(io_failed(
                    "update.verify",
                    "signature trusted comment contains duplicate version binding",
                ));
            }
        } else if let Some(p) = token.strip_prefix("platform=") {
            if found_platform.replace(p).is_some() {
                return Err(io_failed(
                    "update.verify",
                    "signature trusted comment contains duplicate platform binding",
                ));
            }
        }
    }

    match found_version {
        Some(v) if v == expected_version => {}
        Some(v) => {
            return Err(io_failed(
                "update.verify",
                format!(
                    "signature version mismatch: trusted comment binds version={v}, expected {expected_version}"
                ),
            ));
        }
        None => {
            return Err(io_failed(
                "update.verify",
                "signature trusted comment missing required version=<X.Y.Z> binding",
            ));
        }
    }

    match found_platform {
        Some(p) if p == expected_platform => {}
        Some(p) => {
            return Err(io_failed(
                "update.verify",
                format!(
                    "signature platform mismatch: trusted comment binds platform={p}, expected {expected_platform}"
                ),
            ));
        }
        None => {
            return Err(io_failed(
                "update.verify",
                "signature trusted comment missing required platform=<key> binding",
            ));
        }
    }

    Ok(())
}

/// Verify `artifact` against the raw `.minisig` text using the base64
/// public-key box. Fails closed: any parse or crypto error refuses the
/// artifact. Legacy (pre-Blake2) signatures are rejected.
pub fn verify_artifact(
    public_key_b64: &str,
    artifact: &[u8],
    signature_text: &str,
) -> Result<(), NeutronError> {
    let pk = minisign::PublicKeyBox::from_string(public_key_b64)
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?
        .into_public_key()
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?;
    let sig = minisign::SignatureBox::from_string(signature_text)
        .map_err(|e| io_failed("update.signature", format!("malformed signature: {e}")))?;
    // quiet=true (no stderr chatter), output=false (no stdout copy),
    // allow_legacy=false (reject legacy signatures).
    minisign::verify(&pk, &sig, Cursor::new(artifact), true, false, false).map_err(|e| {
        io_failed(
            "update.verify",
            format!("signature verification failed: {e}"),
        )
    })?;
    Ok(())
}

/// Verify `artifact` bytes against both the minisign signature AND its
/// authenticated trusted comment binding `version=<v>` and `platform=<p>`.
pub fn verify_artifact_bound(
    public_key_b64: &str,
    artifact: &[u8],
    signature_text: &str,
    expected_version: &str,
    expected_platform: &str,
) -> Result<(), NeutronError> {
    let pk = minisign::PublicKeyBox::from_string(public_key_b64)
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?
        .into_public_key()
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?;
    let sig = minisign::SignatureBox::from_string(signature_text)
        .map_err(|e| io_failed("update.signature", format!("malformed signature: {e}")))?;
    minisign::verify(&pk, &sig, Cursor::new(artifact), true, false, false).map_err(|e| {
        io_failed(
            "update.verify",
            format!("signature verification failed: {e}"),
        )
    })?;
    let trusted_comment = sig
        .trusted_comment()
        .map_err(|e| io_failed("update.verify", format!("missing trusted comment: {e}")))?;
    verify_trusted_comment(&trusted_comment, expected_version, expected_platform)
}

/// Streaming O(1)-RAM verification of a staged artifact file: computes
/// SHA-256 (enforcing `expected_sha256` when supplied), verifies the
/// minisign signature over a `BufReader<File>`, and validates that the
/// authenticated trusted comment binds `expected_version` and
/// `expected_platform`. Returns the lowercase hex SHA-256 digest.
pub fn verify_artifact_file(
    public_key_b64: &str,
    path: &Path,
    signature_text: &str,
    expected_version: &str,
    expected_platform: &str,
    expected_sha256: Option<&str>,
) -> Result<String, NeutronError> {
    let pk = minisign::PublicKeyBox::from_string(public_key_b64)
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?
        .into_public_key()
        .map_err(|e| io_failed("update.key", format!("bad update public key: {e}")))?;
    let sig = minisign::SignatureBox::from_string(signature_text)
        .map_err(|e| io_failed("update.signature", format!("malformed signature: {e}")))?;

    let file = std::fs::File::open(path)
        .map_err(|e| io_failed("update.verify", format!("open staged artifact: {e}")))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);

    // 1. Streaming SHA-256 pass (O(1) RAM).
    let mut hasher = Sha256::new();
    let mut chunk = [0u8; 64 * 1024];
    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|e| io_failed("update.verify", format!("read artifact for sha256: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&chunk[..n]);
    }
    let actual_sha256 = format!("{:x}", hasher.finalize());

    if let Some(expected) = expected_sha256 {
        let expected = expected.trim();
        if expected.len() != 64 || !expected.eq_ignore_ascii_case(&actual_sha256) {
            return Err(io_failed(
                "update.verify",
                "artifact sha256 digest mismatch",
            ));
        }
    }

    // 2. Rewind and verify minisign signature streaming over BufReader.
    reader
        .rewind()
        .map_err(|e| io_failed("update.verify", format!("rewind staged artifact: {e}")))?;
    minisign::verify(&pk, &sig, &mut reader, true, false, false).map_err(|e| {
        io_failed(
            "update.verify",
            format!("signature verification failed: {e}"),
        )
    })?;

    // 3. Enforce trusted-comment binding to version and platform.
    let trusted_comment = sig
        .trusted_comment()
        .map_err(|e| io_failed("update.verify", format!("missing trusted comment: {e}")))?;
    verify_trusted_comment(&trusted_comment, expected_version, expected_platform)?;

    Ok(actual_sha256)
}

// ---------------------------------------------------------------------------
// Busy leases (task 17.4)
// ---------------------------------------------------------------------------

/// UI-reported busy states that gate restart. Capture visibility is
/// host-tracked; the review sheet reports via `update.hold`/`update.unhold`.
/// Enrich runs are derived host-side from in-flight runs (no lease).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum LeaseKind {
    Capture,
    Review,
}

impl From<UpdateLeaseKind> for LeaseKind {
    fn from(kind: UpdateLeaseKind) -> Self {
        match kind {
            UpdateLeaseKind::Capture => LeaseKind::Capture,
            UpdateLeaseKind::Review => LeaseKind::Review,
        }
    }
}

/// Refcounted busy-lease registry. In-memory only and reset on every
/// launch: a crashed session can never leave a stale hold behind.
#[derive(Debug, Default)]
pub struct BusyLeases {
    capture: Mutex<usize>,
    review: Mutex<usize>,
}

impl BusyLeases {
    pub fn acquire(&self, kind: LeaseKind) {
        match kind {
            LeaseKind::Capture => {
                // Capture visibility is boolean/idempotent (AUDIT-14):
                // duplicate acquires clamp at 1 so a missed release can never
                // leak the Capture lease.
                let mut slot = self.capture.lock().expect("busy lease lock");
                *slot = 1;
            }
            LeaseKind::Review => {
                let mut slot = self.review.lock().expect("busy lease lock");
                *slot = slot.saturating_add(1);
            }
        }
    }

    /// Set the Capture busy lease idempotently (AUDIT-14). Calling
    /// `set_capture_held(true)` repeatedly clamps at 1, so a single
    /// `set_capture_held(false)` always clears it.
    pub fn set_capture_held(&self, held: bool) {
        let mut slot = self.capture.lock().expect("busy lease lock");
        *slot = usize::from(held);
    }

    /// Release is idempotent: unbalanced releases saturate at zero rather
    /// than panicking (a double-release must not crash the host).
    pub fn release(&self, kind: LeaseKind) {
        let mut slot = match kind {
            LeaseKind::Capture => self.capture.lock(),
            LeaseKind::Review => self.review.lock(),
        }
        .expect("busy lease lock");
        *slot = slot.saturating_sub(1);
    }

    pub fn busy_count(&self) -> usize {
        let capture = *self.capture.lock().expect("busy lease lock");
        let review = *self.review.lock().expect("busy lease lock");
        capture + review
    }

    pub fn is_busy(&self) -> bool {
        self.busy_count() > 0
    }
}

// ---------------------------------------------------------------------------
// On-disk layout
// ---------------------------------------------------------------------------

/// All update state lives under `<data>/updates/`. The data dir is never
/// touched by uninstall.
#[derive(Debug, Clone)]
pub struct UpdatePaths {
    pub staging_dir: PathBuf,
    pub backup_dir: PathBuf,
    pub staged_file: PathBuf,
    pub pending_file: PathBuf,
    pub health_file: PathBuf,
}

impl UpdatePaths {
    pub fn under(data_dir: &Path) -> Self {
        let root = data_dir.join("updates");
        let staging_dir = root.join("staging");
        UpdatePaths {
            staged_file: staging_dir.join("staged.json"),
            staging_dir,
            backup_dir: root.join("previous"),
            pending_file: root.join("pending.json"),
            health_file: root.join("health.json"),
        }
    }

    /// Mark the pending update's current attempt as cleanly exited.
    /// No-op when no update is pending. Best-effort: callers must not
    /// block shutdown on the result.
    pub fn note_clean_exit(&self) -> Result<(), NeutronError> {
        let Some(mut pending): Option<PendingInfo> = read_json(&self.pending_file) else {
            return Ok(());
        };
        pending.last_attempt_clean_exit = true;
        write_json(&self.pending_file, &pending)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StagedInfo {
    version: String,
    artifact_path: PathBuf,
    staged_at_unix: u64,
    #[serde(default)]
    sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingInfo {
    expected_version: String,
    applied_at_unix: u64,
    /// How many times the new version has launched with this pending
    /// marker. The first launch records the attempt and is given the full
    /// health window to attest — rollback only happens when a *previous*
    /// attempt already ran without attesting health. `#[serde(default)]`
    /// keeps markers written by older versions readable (they count as
    /// zero attempts: first launch).
    #[serde(default)]
    attempts: u32,
    /// Whether the most recent attempt exited cleanly. A clean exit means
    /// the new version ran (the user may simply have quit before the 60 s
    /// health attestation) — that grants another attempt rather than a
    /// rollback. Only an unclean previous attempt with no health marker
    /// means the new version is broken.
    #[serde(default)]
    last_attempt_clean_exit: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HealthInfo {
    version: String,
    healthy_at_unix: u64,
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), NeutronError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| io_failed("update.io", format!("create dir: {e}")))?;
    }
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| io_failed("update.io", format!("encode state: {e}")))?;
    // Atomic: write temp + rename so a crash never leaves a torn file.
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, &bytes)
        .map_err(|e| io_failed("update.io", format!("write state: {e}")))?;
    std::fs::rename(&tmp, path)
        .map_err(|e| io_failed("update.io", format!("commit state: {e}")))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Platform installer (binary-only implementations)
// ---------------------------------------------------------------------------

/// OS-specific install / restart / restore / uninstall mechanics.
///
/// Implementations are **binary-only** (`update_install.rs`, declared in
/// `main.rs`): they touch real bundles and the process table, so they are
/// never compiled into the lib or the harness. `NEEDS-HARDWARE`.
#[async_trait]
pub trait PlatformInstaller: Send + Sync {
    /// Replace the running bundle with `staged_artifact`, moving the
    /// current bundle into `backup_dir` first (rollback source).
    /// macOS: mount .dmg, replace `.app`. Windows: run the NSIS installer
    /// silently (`/S`) — NSIS keeps its own uninstaller for rollback.
    async fn install_staged(&self, staged_artifact: &Path, backup_dir: &Path) -> NeutronResult<()>;

    /// Relaunch the app now. On real platforms this does not return
    /// (the process exits); the fake returns `Ok`.
    async fn restart(&self) -> NeutronResult<()>;

    /// Restore the bundle from `backup_dir` (rollback path).
    async fn restore_backup(&self, backup_dir: &Path) -> NeutronResult<()>;

    /// Uninstall: remove the app bundle / installation. The dispatcher
    /// tears down autostart + hotkeys via ports *before* calling this.
    /// Never touches the data directory.
    async fn uninstall(&self) -> NeutronResult<()>;
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/// Mutable driver state (guarded by one mutex; never held across `.await`).
#[derive(Debug)]
struct DriverInner {
    state: UpdateState,
    latest_version: Option<String>,
    last_check_unix: Option<u64>,
    deferred_until_unix: Option<u64>,
    last_error: Option<String>,
    last_notified_version: Option<String>,
}

impl Default for DriverInner {
    fn default() -> Self {
        DriverInner {
            state: UpdateState::Idle,
            latest_version: None,
            last_check_unix: None,
            deferred_until_unix: None,
            last_error: None,
            last_notified_version: None,
        }
    }
}

/// The production [`Updater`]: owns cadence, allowlist, verify-before-stage,
/// lease-gated apply, and rollback bookkeeping.
pub struct UpdateDriver {
    http: Arc<dyn HttpClient>,
    sink: Arc<dyn EventSink>,
    installer: Arc<dyn PlatformInstaller>,
    leases: Arc<BusyLeases>,
    paths: UpdatePaths,
    public_key_b64: String,
    feed_origin: String,
    channel: String,
    current_version: String,
    now_unix: Arc<dyn Fn() -> u64 + Send + Sync>,
    inner: Mutex<DriverInner>,
}

impl UpdateDriver {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        http: Arc<dyn HttpClient>,
        sink: Arc<dyn EventSink>,
        installer: Arc<dyn PlatformInstaller>,
        leases: Arc<BusyLeases>,
        paths: UpdatePaths,
        public_key_b64: String,
        feed_origin: impl Into<String>,
        channel: impl Into<String>,
        current_version: impl Into<String>,
        now_unix: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        let current_version = current_version.into();
        let mut inner = DriverInner::default();
        // Hydrate Staged state from `staged.json` on startup (AUDIT-06).
        // Verify version validity, upgrade monotonicity, path containment, and
        // on-disk artifact presence; clean up stale/corrupt metadata otherwise.
        if paths.staged_file.exists() {
            let valid_staged = read_json::<StagedInfo>(&paths.staged_file).filter(|staged| {
                validate_semver_strict(&staged.version).is_ok()
                    && is_newer(&staged.version, &current_version)
                    && staged.artifact_path.starts_with(&paths.staging_dir)
                    && staged.artifact_path.is_file()
            });
            if let Some(staged) = valid_staged {
                inner.state = UpdateState::Staged;
                inner.latest_version = Some(staged.version);
            } else {
                let _ = std::fs::remove_file(&paths.staged_file);
            }
        }
        UpdateDriver {
            http,
            sink,
            installer,
            leases,
            paths,
            public_key_b64,
            feed_origin: feed_origin.into(),
            channel: channel.into(),
            current_version,
            now_unix,
            inner: Mutex::new(inner),
        }
    }

    /// Convenience for production wiring.
    pub fn system_now_unix() -> Arc<dyn Fn() -> u64 + Send + Sync> {
        Arc::new(|| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        })
    }

    pub fn leases(&self) -> &Arc<BusyLeases> {
        &self.leases
    }

    fn now(&self) -> u64 {
        (self.now_unix)()
    }

    /// Defense in depth: `url` must share the feed's (scheme, host, port).
    /// The HTTP client's allowlist enforces the same rule independently.
    fn check_url_origin(&self, url: &str) -> Result<(), NeutronError> {
        let feed = Origin::parse(&self.feed_origin)
            .map_err(|e| io_failed("update.origin", format!("bad feed origin: {e:?}")))?;
        let target = Origin::parse(url)
            .map_err(|e| io_failed("update.origin", format!("bad update URL: {e:?}")))?;
        if feed.scheme != target.scheme || feed.host != target.host || feed.port != target.port {
            return Err(io_failed(
                "update.origin",
                format!("update URL outside feed origin: {url}"),
            ));
        }
        Ok(())
    }

    async fn fetch_manifest(&self) -> Result<UpdateManifest, NeutronError> {
        let url = format!("{}/{}.json", self.feed_origin, self.channel);
        self.check_url_origin(&url)?;
        let value = wire(self.http.request("GET".to_string(), url, None).await)?;
        let manifest: UpdateManifest = serde_json::from_value(value)
            .map_err(|e| io_failed("update.manifest", format!("malformed manifest: {e}")))?;
        validate_semver_strict(&manifest.version)?;
        Ok(manifest)
    }

    fn emit_later(
        &self,
        pending: &mut Vec<(&'static str, serde_json::Value)>,
        name: &'static str,
        payload: serde_json::Value,
    ) {
        pending.push((name, payload));
    }

    async fn flush_emits(&self, pending: Vec<(&'static str, serde_json::Value)>) {
        for (name, payload) in pending {
            self.sink.emit(name, envelope(name, payload)).await;
        }
    }

    fn status_from(&self, inner: &DriverInner) -> UpdateStatus {
        UpdateStatus {
            state: inner.state,
            current_version: current_version_newtype(&self.current_version),
            latest_version: inner.latest_version.clone(),
            staged_version: read_json::<StagedInfo>(&self.paths.staged_file).map(|s| s.version),
            busy_lease_count: self.leases.busy_count() as i64,
            // Enrich busy is derived host-side by the dispatcher, which
            // patches this field after calling `status()`.
            enrich_busy: false,
            rollback_available: self.paths.backup_dir.exists(),
            last_check_at: inner
                .last_check_unix
                .map(|t| chrono::DateTime::from_timestamp(t as i64, 0).unwrap_or_default()),
            error: inner.last_error.clone(),
        }
    }

    fn fail_locked(&self, inner: &mut DriverInner, op: &str, message: String) -> NeutronError {
        inner.state = UpdateState::Failed;
        inner.last_error = Some(message.clone());
        io_failed(op, message)
    }
}

#[allow(clippy::too_many_arguments)]
impl UpdateDriver {
    async fn check_inner(&self) -> Result<UpdateStatus, NeutronError> {
        let now = self.now();
        let mut pending = Vec::new();
        let result = {
            // Cadence + snooze: serve the cached status inside the window.
            // Scoped so the (non-Send) guard is dead before any `.await`.
            {
                let mut inner = self.inner.lock().expect("updater lock");
                // Cadence: serve the cached status inside the 6 h window.
                if let Some(last) = inner.last_check_unix {
                    if now.saturating_sub(last) < UPDATE_CHECK_INTERVAL_SECS {
                        return Ok(self.status_from(&inner));
                    }
                }
                // Snooze: `update.defer` suppresses automatic checks for 24 h.
                if let Some(until) = inner.deferred_until_unix {
                    if now < until {
                        return Ok(self.status_from(&inner));
                    }
                    inner.deferred_until_unix = None;
                }
                inner.state = UpdateState::Checking;
                inner.last_error = None;
            }

            let fetched = self.fetch_manifest().await;
            let mut inner = self.inner.lock().expect("updater lock");
            match fetched {
                Ok(manifest) => {
                    inner.last_check_unix = Some(now);
                    match manifest.artifact_for_current_platform() {
                        None => {
                            inner.state = UpdateState::Idle;
                            inner.latest_version = None;
                            inner.last_error = Some(format!(
                                "no artifact for platform {}",
                                current_platform_key()
                            ));
                        }
                        Some(_) => {
                            if is_newer(&manifest.version, &self.current_version) {
                                inner.latest_version = Some(manifest.version.clone());
                                inner.state = UpdateState::Available;
                                if inner.last_notified_version.as_deref()
                                    != Some(manifest.version.as_str())
                                {
                                    inner.last_notified_version = Some(manifest.version.clone());
                                    self.emit_later(
                                        &mut pending,
                                        "update.available",
                                        serde_json::json!({ "version": manifest.version }),
                                    );
                                }
                            } else {
                                inner.state = UpdateState::Idle;
                                inner.latest_version = None;
                            }
                        }
                    }
                    Ok(self.status_from(&inner))
                }
                Err(e) => {
                    let msg = error_message(&e);
                    let _ = self.fail_locked(&mut inner, "update.check", msg);
                    Err(e)
                }
            }
        };
        self.flush_emits(pending).await;
        result
    }

    async fn download_and_stage_inner(&self) -> Result<UpdateStatus, NeutronError> {
        let manifest = match self.fetch_manifest().await {
            Ok(m) => m,
            Err(e) => {
                let mut inner = self.inner.lock().expect("updater lock");
                self.fail_locked(&mut inner, "update.check", error_message(&e));
                return Err(e);
            }
        };
        let version = manifest.version.clone();
        if let Err(e) = validate_semver_strict(&version) {
            let mut inner = self.inner.lock().expect("updater lock");
            self.fail_locked(&mut inner, "update.version", error_message(&e));
            return Err(e);
        }
        // Block downgrade and same-version replay attacks (AUDIT-06).
        if !is_newer(&version, &self.current_version) {
            let mut inner = self.inner.lock().expect("updater lock");
            let err = self.fail_locked(
                &mut inner,
                "update.version",
                format!(
                    "refusing non-newer update version {} (current {})",
                    version, self.current_version
                ),
            );
            return Err(err);
        }
        let platform_key = current_platform_key();
        let artifact = match manifest.platforms.get(&platform_key) {
            Some(a) => a.clone(),
            None => {
                let mut inner = self.inner.lock().expect("updater lock");
                let err = self.fail_locked(
                    &mut inner,
                    "update.artifact",
                    format!("no artifact for platform {platform_key}"),
                );
                return Err(err);
            }
        };
        if let Err(e) = self.check_url_origin(&artifact.url) {
            let mut inner = self.inner.lock().expect("updater lock");
            self.fail_locked(&mut inner, "update.origin", error_message(&e));
            return Err(e);
        }
        {
            let mut inner = self.inner.lock().expect("updater lock");
            inner.state = UpdateState::Downloading;
            inner.last_error = None;
        }
        self.sink
            .emit(
                "update.progress",
                envelope(
                    "update.progress",
                    serde_json::json!({ "version": version, "progress": 0.0 }),
                ),
            )
            .await;

        if let Err(e) = std::fs::create_dir_all(&self.paths.staging_dir) {
            let err = io_failed("update.stage", format!("create staging dir: {e}"));
            let mut inner = self.inner.lock().expect("updater lock");
            self.fail_locked(&mut inner, "update.stage", error_message(&err));
            return Err(err);
        }
        // Keep the unverified download as a dotfile directly in `staging_dir`
        // (same volume as the final path for atomic rename), so
        // `staging_dir/{version}` never exists until verification succeeds.
        let seq = TEMP_DOWNLOAD_COUNTER.fetch_add(1, Ordering::Relaxed);
        let tmp_path = self
            .paths
            .staging_dir
            .join(format!(".download-{}-{seq}.tmp", std::process::id()));

        let (prog_tx, mut prog_rx) = tokio::sync::mpsc::channel::<(u64, Option<u64>)>(32);
        let sink_for_progress = self.sink.clone();
        let version_for_progress = version.clone();
        let progress_task = tokio::spawn(async move {
            let mut last_emit: Option<Instant> = None;
            while let Some((received, total)) = prog_rx.recv().await {
                let frac = match total {
                    Some(t) if t > 0 => ((received as f64) / (t as f64)).clamp(0.0, 1.0) * 0.9,
                    _ => (0.9 * (1.0 - 1.0 / (1.0 + received as f64 / (4.0 * 1024.0 * 1024.0))))
                        .min(0.89),
                };
                let is_final = total.is_some_and(|t| received >= t);
                if is_final || last_emit.is_none_or(|t| t.elapsed() >= PROGRESS_EMIT_INTERVAL) {
                    last_emit = Some(Instant::now());
                    sink_for_progress
                        .emit(
                            "update.progress",
                            envelope(
                                "update.progress",
                                serde_json::json!({
                                    "version": version_for_progress,
                                    "progress": frac,
                                }),
                            ),
                        )
                        .await;
                }
            }
        });

        let on_progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync> =
            Arc::new(move |received, total| {
                let _ = prog_tx.try_send((received, total));
            });

        let download_res = wire(
            self.http
                .download_to_file(
                    artifact.url.clone(),
                    &tmp_path,
                    MAX_UPDATE_ARTIFACT_BYTES,
                    Some(on_progress),
                )
                .await,
        );
        // `on_progress` was moved into `download_to_file`, so `prog_tx` is
        // dropped and `progress_task` finishes flushing any live progress events.
        let _ = progress_task.await;

        if let Err(e) = download_res {
            let _ = std::fs::remove_file(&tmp_path);
            let mut inner = self.inner.lock().expect("updater lock");
            self.fail_locked(&mut inner, "update.download", error_message(&e));
            return Err(e);
        }

        // VERIFY BEFORE STAGE (AUDIT-06): stream SHA-256 + minisign + trusted
        // comment binding (`version` + `platform`) inside `spawn_blocking` so
        // crypto never blocks the async runtime and RAM stays O(1).
        let pk = self.public_key_b64.clone();
        let verify_tmp = tmp_path.clone();
        let sig_text = artifact.signature.clone();
        let expected_version = version.clone();
        let expected_platform = platform_key.clone();
        let expected_sha256 = artifact.sha256.clone();
        let verify_res = tokio::task::spawn_blocking(move || {
            verify_artifact_file(
                &pk,
                &verify_tmp,
                &sig_text,
                &expected_version,
                &expected_platform,
                expected_sha256.as_deref(),
            )
        })
        .await
        .map_err(|e| io_failed("update.verify", format!("verify task failed: {e}")))
        .and_then(|r| r);

        let computed_sha256 = match verify_res {
            Ok(digest) => digest,
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_path);
                let mut inner = self.inner.lock().expect("updater lock");
                self.fail_locked(&mut inner, "update.verify", error_message(&e));
                return Err(e);
            }
        };

        // Atomically promote verified `.tmp` -> `staging_dir/{version}/artifact.bin`
        // and write `staged.json`.
        let paths = self.paths.clone();
        let stage_version = version.clone();
        let stage_tmp = tmp_path.clone();
        let staged_at_unix = self.now();
        let stage_result = tokio::task::spawn_blocking(move || -> Result<PathBuf, NeutronError> {
            validate_semver_strict(&stage_version)?;
            let dir = paths.staging_dir.join(&stage_version);
            std::fs::create_dir_all(&dir)
                .map_err(|e| io_failed("update.stage", format!("create staging dir: {e}")))?;
            let final_path = dir.join("artifact.bin");
            std::fs::rename(&stage_tmp, &final_path)
                .map_err(|e| io_failed("update.stage", format!("commit artifact: {e}")))?;
            write_json(
                &paths.staged_file,
                &StagedInfo {
                    version: stage_version,
                    artifact_path: final_path.clone(),
                    staged_at_unix,
                    sha256: Some(computed_sha256),
                },
            )?;
            Ok(final_path)
        })
        .await
        .map_err(|e| io_failed("update.stage", format!("stage task failed: {e}")))
        .and_then(|r| r);

        match stage_result {
            Ok(_) => {
                let status = {
                    let mut inner = self.inner.lock().expect("updater lock");
                    inner.state = UpdateState::Staged;
                    inner.latest_version = Some(version.clone());
                    inner.last_error = None;
                    self.status_from(&inner)
                };
                self.sink
                    .emit(
                        "update.progress",
                        envelope(
                            "update.progress",
                            serde_json::json!({ "version": version, "progress": 1.0 }),
                        ),
                    )
                    .await;
                self.sink
                    .emit(
                        "update.ready",
                        envelope("update.ready", serde_json::json!({ "version": version })),
                    )
                    .await;
                Ok(status)
            }
            Err(e) => {
                let _ = std::fs::remove_file(&tmp_path);
                let mut inner = self.inner.lock().expect("updater lock");
                self.fail_locked(&mut inner, "update.stage", error_message(&e));
                Err(e)
            }
        }
    }

    async fn defer_inner(&self) -> Result<UpdateStatus, NeutronError> {
        let mut inner = self.inner.lock().expect("updater lock");
        inner.deferred_until_unix = Some(self.now().saturating_add(UPDATE_DEFER_SECS));
        Ok(self.status_from(&inner))
    }

    async fn status_inner(&self) -> Result<UpdateStatus, NeutronError> {
        let inner = self.inner.lock().expect("updater lock");
        Ok(self.status_from(&inner))
    }

    async fn apply_staged_inner(&self) -> Result<(), NeutronError> {
        // Hard gate (the dispatcher also checks first to produce the
        // friendly `deferredReason`): a busy host must never be restarted
        // out from under the user.
        if self.leases.is_busy() {
            return Err(NeutronError::UpdateBusyError(UpdateBusyError {
                class: "update_busy".to_string(),
                message: Some("deferred: capture or review in progress".to_string()),
            }));
        }
        let staged: StagedInfo = read_json(&self.paths.staged_file)
            .ok_or_else(|| io_failed("update.apply", "no staged update to apply".to_string()))?;
        {
            let mut inner = self.inner.lock().expect("updater lock");
            inner.state = UpdateState::Applying;
        }
        if let Err(e) = wire(
            self.installer
                .install_staged(&staged.artifact_path, &self.paths.backup_dir)
                .await,
        ) {
            let mut inner = self.inner.lock().expect("updater lock");
            self.fail_locked(&mut inner, "update.install", error_message(&e));
            return Err(e);
        }
        write_json(
            &self.paths.pending_file,
            &PendingInfo {
                expected_version: staged.version.clone(),
                applied_at_unix: self.now(),
                attempts: 0,
                last_attempt_clean_exit: false,
            },
        )?;
        // Real installers never return (process exits); the fake returns Ok.
        wire(self.installer.restart().await)?;
        Ok(())
    }

    async fn rollback_inner(&self) -> Result<UpdateStatus, NeutronError> {
        if !self.paths.backup_dir.exists() {
            return Err(io_failed(
                "update.rollback",
                "no previous version to roll back to".to_string(),
            ));
        }
        wire(self.installer.restore_backup(&self.paths.backup_dir).await)?;
        // Clear staged + pending markers: we are back on the old version.
        let _ = std::fs::remove_file(&self.paths.staged_file);
        let _ = std::fs::remove_file(&self.paths.pending_file);
        let status = {
            let mut inner = self.inner.lock().expect("updater lock");
            inner.state = UpdateState::Idle;
            inner.latest_version = None;
            inner.last_error = None;
            self.status_from(&inner)
        }; // guard dead before the awaits below
        self.sink
            .emit(
                "update.applied",
                envelope(
                    "update.applied",
                    serde_json::json!({
                        "version": self.current_version,
                        "healthy": true,
                    }),
                ),
            )
            .await;
        // The restored bundle needs a relaunch to take effect.
        wire(self.installer.restart().await)?;
        Ok(status)
    }

    async fn check_rollback_on_launch_inner(&self) -> Result<bool, NeutronError> {
        let Some(mut pending): Option<PendingInfo> = read_json(&self.paths.pending_file) else {
            return Ok(false);
        };
        let healthy: Option<HealthInfo> = read_json(&self.paths.health_file);
        if healthy
            .as_ref()
            .is_some_and(|h| h.version == pending.expected_version)
        {
            // The new version proved itself: clear the pending marker and
            // prune the backup.
            let _ = std::fs::remove_file(&self.paths.pending_file);
            let _ = std::fs::remove_dir_all(&self.paths.backup_dir);
            return Ok(false);
        }
        // No health marker for the new version yet. The 60 s health
        // attestation has not had a chance to run on a first launch, so a
        // first launch must never roll back — record the attempt and let
        // the new version prove itself.
        if pending.attempts == 0 {
            pending.attempts = 1;
            pending.last_attempt_clean_exit = false;
            write_json(&self.paths.pending_file, &pending)?;
            return Ok(false);
        }
        // A previous attempt ran without attesting health. If it exited
        // cleanly the new version worked (the user likely quit before the
        // health window elapsed): grant another attempt, don't roll back.
        if pending.last_attempt_clean_exit {
            pending.attempts += 1;
            pending.last_attempt_clean_exit = false;
            write_json(&self.paths.pending_file, &pending)?;
            return Ok(false);
        }
        // The new version's previous attempt neither attested health nor
        // exited cleanly (crash before the data dir opened, or a failed
        // migration): restore the previous bundle.
        if self.paths.backup_dir.exists() {
            wire(self.installer.restore_backup(&self.paths.backup_dir).await)?;
        }
        let _ = std::fs::remove_file(&self.paths.pending_file);
        Ok(true)
    }

    fn note_healthy_inner(&self) -> Result<(), NeutronError> {
        write_json(
            &self.paths.health_file,
            &HealthInfo {
                version: self.current_version.clone(),
                healthy_at_unix: self.now(),
            },
        )
    }

    /// Mark the pending update's current attempt as cleanly exited. Called
    /// from the `RunEvent::Exit` handler: a no-op when no update is
    /// pending. Best-effort — a failed write must not block shutdown.
    fn note_clean_exit_inner(&self) -> Result<(), NeutronError> {
        self.paths.note_clean_exit()
    }

    async fn uninstall_inner(&self) -> Result<(), NeutronError> {
        wire(self.installer.uninstall().await)
    }
}

/// Unwrap the wire [`NeutronResult`] into a std `Result` for `?`
/// ergonomics inside the driver.
fn wire<T>(r: NeutronResult<T>) -> Result<T, NeutronError> {
    match r {
        NeutronResult::OkResult { value, .. } => Ok(value),
        NeutronResult::ErrResult { error, .. } => Err(error),
    }
}

/// Convert back to the wire shape at the trait boundary.
fn into_wire<T>(r: Result<T, NeutronError>) -> NeutronResult<T> {
    match r {
        Ok(value) => ok_result(value),
        Err(error) => err_result(error),
    }
}

/// Thin [`Updater`] trait adapters: the policy above works in std
/// `Result`; the wire boundary converts back to [`NeutronResult`].
#[async_trait]
impl Updater for UpdateDriver {
    async fn check(&self) -> NeutronResult<UpdateStatus> {
        into_wire(self.check_inner().await)
    }

    async fn download_and_stage(&self) -> NeutronResult<UpdateStatus> {
        into_wire(self.download_and_stage_inner().await)
    }

    async fn defer(&self) -> NeutronResult<UpdateStatus> {
        into_wire(self.defer_inner().await)
    }

    async fn status(&self) -> NeutronResult<UpdateStatus> {
        into_wire(self.status_inner().await)
    }

    async fn apply_staged(&self) -> NeutronResult<()> {
        into_wire(self.apply_staged_inner().await)
    }

    async fn rollback(&self) -> NeutronResult<UpdateStatus> {
        into_wire(self.rollback_inner().await)
    }

    async fn check_rollback_on_launch(&self) -> NeutronResult<bool> {
        into_wire(self.check_rollback_on_launch_inner().await)
    }

    fn note_healthy(&self) -> NeutronResult<()> {
        into_wire(self.note_healthy_inner())
    }

    fn note_clean_exit(&self) -> NeutronResult<()> {
        into_wire(self.note_clean_exit_inner())
    }

    async fn acquire_lease(&self, kind: LeaseKind) -> NeutronResult<()> {
        self.leases.acquire(kind);
        ok_result(())
    }

    async fn release_lease(&self, kind: LeaseKind) -> NeutronResult<()> {
        self.leases.release(kind);
        ok_result(())
    }

    async fn uninstall(&self) -> NeutronResult<()> {
        into_wire(self.uninstall_inner().await)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// `true` iff `latest` is strictly newer than `current` (dotted numerics;
/// anything unparsable is treated as *not* newer — fail closed).
pub fn is_newer(latest: &str, current: &str) -> bool {
    fn parts(v: &str) -> Option<Vec<u64>> {
        // Strip build/pre-release suffixes at the first non-numeric-dot char
        // run; "1.2.3-beta" compares as 1.2.3 (pre-releases never ship on
        // the feed, so this is only defensive).
        let core = v.split(['-', '+']).next().unwrap_or(v);
        if core.is_empty() {
            return None;
        }
        core.split('.')
            .map(|p| p.parse::<u64>().ok())
            .collect::<Option<Vec<_>>>()
    }
    match (parts(latest), parts(current)) {
        (Some(l), Some(c)) => {
            let width = l.len().max(c.len());
            let mut l = l;
            let mut c = c;
            l.resize(width, 0);
            c.resize(width, 0);
            l > c
        }
        _ => false,
    }
}

fn error_message(e: &NeutronError) -> String {
    // Keep the message human-readable; the class is preserved on the
    // propagated error itself.
    format!("{e:?}")
}

/// Build the validated `currentVersion` newtype (typify wraps
/// `z.string().min(1)` in a validated wrapper).
fn current_version_newtype(v: &str) -> UpdateStatusCurrentVersion {
    UpdateStatusCurrentVersion::try_from(v.to_string())
        .unwrap_or_else(|_| "0.0.0".parse().expect("literal version valid"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fakes::{FakePlatformInstaller, InMemoryHttpClient, RecordingSink};

    const TEST_FEED: &str = "https://updates.test.invalid";

    fn sign_for_release(
        sk: &minisign::SecretKey,
        data: &[u8],
        version: &str,
        platform: &str,
    ) -> String {
        let tc = format_trusted_comment(version, platform);
        minisign::sign(None, sk, Cursor::new(data), Some(&tc), None)
            .expect("sign")
            .into_string()
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        format!("{:x}", h.finalize())
    }

    fn make_driver(
        dir: &Path,
        pk_b64: &str,
        current_version: &str,
        http: Arc<dyn HttpClient>,
        sink: Arc<RecordingSink>,
    ) -> UpdateDriver {
        UpdateDriver::new(
            http,
            sink,
            Arc::new(FakePlatformInstaller::default()),
            Arc::new(BusyLeases::default()),
            UpdatePaths::under(dir),
            pk_b64.to_string(),
            TEST_FEED,
            "stable",
            current_version,
            Arc::new(|| 1_700_000_000),
        )
    }

    #[test]
    fn semver_compare() {
        assert!(is_newer("1.2.3", "1.2.2"));
        assert!(is_newer("1.3.0", "1.2.9"));
        assert!(is_newer("2.0.0", "1.99.99"));
        assert!(!is_newer("1.2", "1.2.0")); // equal after padding
        assert!(!is_newer("1.2.2", "1.2.2"));
        assert!(!is_newer("1.2.1", "1.2.2"));
        assert!(!is_newer("garbage", "1.2.2")); // fail closed
        assert!(!is_newer("1.2.3", "garbage"));
    }

    #[test]
    fn validate_semver_strict_blocks_traversal_and_malformed_versions() {
        assert!(validate_semver_strict("0.0.0").is_ok());
        assert!(validate_semver_strict("1.2.3").is_ok());
        assert!(validate_semver_strict("10.20.30").is_ok());

        for bad in [
            "",
            "..",
            "../../evil",
            "1.2.3/../../evil",
            "1.2.3\\evil",
            "1.2.3-beta.1",
            "1.2.3+build",
            "v1.2.3",
            "1.2",
            "1.2.3.4",
            "01.2.3",
            "1.02.3",
            "1.2.03",
            " 1.2.3",
            "1.2.3 ",
            "+1.2.3",
        ] {
            assert!(
                validate_semver_strict(bad).is_err(),
                "expected strict semver rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn leases_saturate() {
        let leases = BusyLeases::default();
        assert!(!leases.is_busy());
        leases.acquire(LeaseKind::Capture);
        leases.acquire(LeaseKind::Review);
        assert_eq!(leases.busy_count(), 2);
        leases.release(LeaseKind::Capture);
        leases.release(LeaseKind::Capture); // unbalanced: saturates
        assert_eq!(leases.busy_count(), 1);
        leases.release(LeaseKind::Review);
        assert!(!leases.is_busy());
    }

    #[test]
    fn capture_lease_is_idempotent_via_set_and_acquire() {
        let leases = BusyLeases::default();
        // Repeated set_capture_held(true) clamps at 1.
        leases.set_capture_held(true);
        leases.set_capture_held(true);
        assert_eq!(leases.busy_count(), 1);
        assert!(leases.is_busy());
        // Single set_capture_held(false) clears it.
        leases.set_capture_held(false);
        assert_eq!(leases.busy_count(), 0);
        assert!(!leases.is_busy());

        // acquire(LeaseKind::Capture) is also idempotent at 1.
        leases.acquire(LeaseKind::Capture);
        leases.acquire(LeaseKind::Capture);
        assert_eq!(leases.busy_count(), 1);
        leases.release(LeaseKind::Capture);
        assert_eq!(leases.busy_count(), 0);

        // Review remains refcounted.
        leases.acquire(LeaseKind::Review);
        leases.acquire(LeaseKind::Review);
        assert_eq!(leases.busy_count(), 2);
        leases.release(LeaseKind::Review);
        assert_eq!(leases.busy_count(), 1);
        leases.release(LeaseKind::Review);
        assert_eq!(leases.busy_count(), 0);
    }

    #[test]
    fn minisign_round_trip() {
        // Sign with the real crate including trusted-comment version+platform
        // binding, and verify end-to-end.
        let kp = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let pk_box = kp.pk.to_box().unwrap().to_string();
        let data = b"fake neutron bundle bytes";
        let platform = current_platform_key();
        let sig_text = sign_for_release(&kp.sk, data, "1.2.3", &platform);

        verify_artifact(&pk_box, data, &sig_text).unwrap();
        verify_artifact_bound(&pk_box, data, &sig_text, "1.2.3", &platform).unwrap();

        // Wrong version or wrong platform in trusted comment is refused.
        assert!(verify_artifact_bound(&pk_box, data, &sig_text, "1.2.4", &platform).is_err());
        assert!(verify_artifact_bound(&pk_box, data, &sig_text, "1.2.3", "other-arch").is_err());

        // Signature omitting version/platform in trusted comment is refused.
        let unbound_sig = minisign::sign(None, &kp.sk, Cursor::new(data), None, None)
            .unwrap()
            .into_string();
        assert!(verify_artifact_bound(&pk_box, data, &unbound_sig, "1.2.3", &platform).is_err());

        // Duplicate version token in trusted comment is refused.
        assert!(verify_trusted_comment(
            "version=1.2.3\tversion=9.9.9\tplatform=darwin-aarch64",
            "1.2.3",
            "darwin-aarch64"
        )
        .is_err());

        // Tampered bytes are refused.
        let mut tampered = data.to_vec();
        tampered[0] ^= 0xff;
        assert!(verify_artifact(&pk_box, &tampered, &sig_text).is_err());
        assert!(verify_artifact_bound(&pk_box, &tampered, &sig_text, "1.2.3", &platform).is_err());

        // A signature from a different key is refused.
        let other = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let other_sig = sign_for_release(&other.sk, data, "1.2.3", &platform);
        assert!(verify_artifact(&pk_box, data, &other_sig).is_err());

        // Streaming file verification checks sha256 + minisign + trusted comment.
        let tmp =
            std::env::temp_dir().join(format!("neutron-verify-file-{}.bin", ulid::Ulid::new()));
        std::fs::write(&tmp, data).unwrap();
        let digest = sha256_hex(data);
        let got = verify_artifact_file(&pk_box, &tmp, &sig_text, "1.2.3", &platform, Some(&digest))
            .unwrap();
        assert_eq!(got, digest);
        // Wrong sha256 fails closed.
        let bad_digest = "0".repeat(64);
        assert!(verify_artifact_file(
            &pk_box,
            &tmp,
            &sig_text,
            "1.2.3",
            &platform,
            Some(&bad_digest)
        )
        .is_err());
        let _ = std::fs::remove_file(&tmp);
    }

    #[tokio::test]
    async fn download_and_stage_blocks_traversal_downgrade_and_comment_mismatch() {
        let dir = std::env::temp_dir().join(format!("neutron-upd-sec-{}", ulid::Ulid::new()));
        let kp = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let pk_box = kp.pk.to_box().unwrap().to_string();
        let http = Arc::new(InMemoryHttpClient::default());
        let sink = Arc::new(RecordingSink::default());
        let driver = make_driver(&dir, &pk_box, "2.0.0", http.clone(), sink.clone());
        let platform = current_platform_key();
        let artifact = b"bundle payload";

        // 1. Path traversal version is rejected before any staging write.
        let traversal_manifest = serde_json::json!({
            "version": "../../evil",
            "notes": "bad",
            "platforms": {
                &platform: {
                    "url": format!("{TEST_FEED}/evil.bin"),
                    "signature": sign_for_release(&kp.sk, artifact, "../../evil", &platform),
                }
            }
        });
        http.script_request(vec![ok_result(traversal_manifest)]);
        assert!(matches!(
            driver.download_and_stage().await,
            NeutronResult::ErrResult { .. }
        ));
        assert!(!dir.join("updates/staging").exists());

        // 2. Downgrade replay (1.9.0 < current 2.0.0) is rejected before download.
        let downgrade_manifest = serde_json::json!({
            "version": "1.9.0",
            "notes": "old",
            "platforms": {
                &platform: {
                    "url": format!("{TEST_FEED}/old.bin"),
                    "signature": sign_for_release(&kp.sk, artifact, "1.9.0", &platform),
                }
            }
        });
        http.script_request(vec![ok_result(downgrade_manifest)]);
        http.script_download_bytes(vec![ok_result(artifact.to_vec())]);
        assert!(matches!(
            driver.download_and_stage().await,
            NeutronResult::ErrResult { .. }
        ));
        assert!(!dir.join("updates/staging/1.9.0").exists());

        // 3. Same version (2.0.0 == current 2.0.0) is rejected before download.
        let same_manifest = serde_json::json!({
            "version": "2.0.0",
            "notes": "same",
            "platforms": {
                &platform: {
                    "url": format!("{TEST_FEED}/same.bin"),
                    "signature": sign_for_release(&kp.sk, artifact, "2.0.0", &platform),
                }
            }
        });
        http.script_request(vec![ok_result(same_manifest)]);
        assert!(matches!(
            driver.download_and_stage().await,
            NeutronResult::ErrResult { .. }
        ));

        // 4. Valid newer manifest (2.1.0) with signature bound to 2.0.0 is rejected
        //    and leaves no `.tmp` or `staging/2.1.0` behind.
        let mismatched_sig = sign_for_release(&kp.sk, artifact, "2.0.0", &platform);
        let mismatched_manifest = serde_json::json!({
            "version": "2.1.0",
            "notes": "replayed sig",
            "platforms": {
                &platform: {
                    "url": format!("{TEST_FEED}/v2.1.0.bin"),
                    "signature": mismatched_sig,
                }
            }
        });
        http.script_request(vec![ok_result(mismatched_manifest)]);
        http.script_download_bytes(vec![ok_result(artifact.to_vec())]);
        assert!(matches!(
            driver.download_and_stage().await,
            NeutronResult::ErrResult { .. }
        ));
        assert!(!dir.join("updates/staging/2.1.0").exists());
        let leftover_tmp = std::fs::read_dir(dir.join("updates/staging"))
            .map(|rd| rd.count())
            .unwrap_or(0);
        assert_eq!(leftover_tmp, 0, "failed verify must clean up .tmp file");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn download_and_stage_streams_progress_and_hydrates_on_restart() {
        let dir = std::env::temp_dir().join(format!("neutron-upd-stream-{}", ulid::Ulid::new()));
        let kp = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let pk_box = kp.pk.to_box().unwrap().to_string();
        let http = Arc::new(InMemoryHttpClient::default());
        let sink = Arc::new(RecordingSink::default());
        let driver = make_driver(&dir, &pk_box, "1.0.0", http.clone(), sink.clone());
        let platform = current_platform_key();
        let artifact = b"genuine streaming neutron bundle v1.2.0";
        let manifest = serde_json::json!({
            "version": "1.2.0",
            "notes": "release",
            "platforms": {
                &platform: {
                    "url": format!("{TEST_FEED}/neutron-1.2.0.bin"),
                    "signature": sign_for_release(&kp.sk, artifact, "1.2.0", &platform),
                    "sha256": sha256_hex(artifact),
                }
            }
        });
        http.script_request(vec![ok_result(manifest)]);
        http.script_download_bytes(vec![ok_result(artifact.to_vec())]);

        let status = match driver.download_and_stage().await {
            NeutronResult::OkResult { value, .. } => value,
            other => panic!("expected staged ok, got {other:?}"),
        };
        assert_eq!(status.state, UpdateState::Staged);
        assert_eq!(status.staged_version.as_deref(), Some("1.2.0"));
        assert_eq!(
            std::fs::read(dir.join("updates/staging/1.2.0/artifact.bin")).unwrap(),
            artifact
        );
        let events = sink.event_names();
        assert!(
            events.iter().filter(|e| *e == "update.progress").count() >= 2,
            "expected live update.progress events, got {events:?}"
        );
        assert!(events.contains(&"update.ready".to_string()));

        // Restart still on 1.0.0 -> hydrates directly into Staged!
        let driver_restarted = make_driver(&dir, &pk_box, "1.0.0", http.clone(), sink.clone());
        let hydrated = match driver_restarted.status().await {
            NeutronResult::OkResult { value, .. } => value,
            other => panic!("status failed: {other:?}"),
        };
        assert_eq!(hydrated.state, UpdateState::Staged);
        assert_eq!(hydrated.latest_version.as_deref(), Some("1.2.0"));
        assert_eq!(hydrated.staged_version.as_deref(), Some("1.2.0"));

        // Restart AFTER upgrading to 1.2.0 -> cleans stale staged.json and stays Idle.
        let driver_upgraded = make_driver(&dir, &pk_box, "1.2.0", http.clone(), sink.clone());
        let post_upgrade = match driver_upgraded.status().await {
            NeutronResult::OkResult { value, .. } => value,
            other => panic!("status failed: {other:?}"),
        };
        assert_eq!(post_upgrade.state, UpdateState::Idle);
        assert!(post_upgrade.staged_version.is_none());
        assert!(!dir.join("updates/staging/staged.json").exists());

        // Missing artifact referenced by staged.json -> cleaned up and stays Idle.
        write_json(
            &UpdatePaths::under(&dir).staged_file,
            &StagedInfo {
                version: "1.3.0".to_string(),
                artifact_path: dir.join("updates/staging/1.3.0/missing.bin"),
                staged_at_unix: 1_700_000_000,
                sha256: None,
            },
        )
        .unwrap();
        let driver_missing = make_driver(&dir, &pk_box, "1.0.0", http.clone(), sink.clone());
        let st_missing = match driver_missing.status().await {
            NeutronResult::OkResult { value, .. } => value,
            other => panic!("status failed: {other:?}"),
        };
        assert_eq!(st_missing.state, UpdateState::Idle);
        assert!(!dir.join("updates/staging/staged.json").exists());

        // Corrupt staged.json -> cleaned up and stays Idle.
        std::fs::write(dir.join("updates/staging/staged.json"), b"{not json").unwrap();
        let driver_corrupt = make_driver(&dir, &pk_box, "1.0.0", http, sink);
        let st_corrupt = match driver_corrupt.status().await {
            NeutronResult::OkResult { value, .. } => value,
            other => panic!("status failed: {other:?}"),
        };
        assert_eq!(st_corrupt.state, UpdateState::Idle);
        assert!(!dir.join("updates/staging/staged.json").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
