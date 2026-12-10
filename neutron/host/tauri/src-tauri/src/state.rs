//! Host state owned exclusively by the single-writer dispatcher task
//! (AD-3, task 7.2).
//!
//! Only the dispatcher mutates this. Views never mutate state; they send
//! commands through the mpsc channel and receive `NeutronResult` values
//! plus `*.changed` events.
//!
//! Task 8: the in-memory note map is replaced by the durable [`NoteRepo`]
//! (SQLite/WAL, [`crate::store`]). `HostState::default()` still builds an
//! in-memory repo so dispatcher unit tests stay hermetic; production
//! builds the state with [`HostState::durable`].

use std::path::Path;
use std::sync::Arc;

use arc_swap::ArcSwap;

use crate::contracts_gen::Settings;
use crate::fakes::{
    InMemoryAppRestarter, InMemoryAutostartService, InMemoryHotkeyService, InMemoryHttpClient,
    InMemoryNoteRepo, InMemoryPermissionService, InMemorySystemOpener, InMemoryUpdater,
};
use crate::http::AllowlistedHttpClient;
use crate::ports::{
    AppRestarter, AttachmentStore, AutostartService, HotkeyService, HttpClient, NoteRepo,
    PermissionService, RelationStore, SystemOpener, Updater,
};
use crate::settings::{
    default_settings, sanitize_settings, save_settings_atomic, UnknownSettingsKeys,
};
use crate::store::migrate::StoreError;
use crate::store::SqliteNoteRepo;
use crate::updater::BusyLeases;

/// All mutable host state. Single owner: the dispatcher task.
pub struct HostState {
    /// Durable note store. `Arc`: off-writer reads share it; the SQLite
    /// mutex serializes access. In-memory fake by default (tests); the real
    /// SQLite repo in production via [`HostState::durable`].
    pub repo: Arc<dyn NoteRepo>,
    /// Binary attachments + local blobs. Shares the same repo as `repo`.
    pub attachments: Arc<dyn AttachmentStore>,
    /// Wave 4A: the body-derived tag / mention index (read side). Shares the
    /// same repo as `repo`, which keeps it current on every save.
    pub relations: Arc<dyn RelationStore>,
    /// Versioned settings document (forward-only migrations, EP-3).
    pub settings: Settings,
    /// Top-level settings keys a newer build wrote and this one does not
    /// know. Never read here; every save writes them back unchanged.
    pub settings_unknown_keys: UnknownSettingsKeys,
    /// Lock-free snapshot of `settings` kept in sync on every writer commit
    /// so read-only/off-writer commands (the tray appearance cache) never
    /// queue behind writes
    /// (`AUDIT-04`, `AUDIT-29`).
    pub settings_snapshot: Arc<ArcSwap<Settings>>,
    /// Where settings persist. `None` (unit tests) disables persistence;
    /// production always sets it. When set and dirty, the dispatcher
    /// flushes atomically after settings mutations and on
    /// hide/quit/update-restart.
    pub settings_path: Option<std::path::PathBuf>,
    /// Set by settings mutations; cleared by [`HostState::flush_settings`].
    pub settings_dirty: bool,
    /// Egress-allowlisted HTTP client (the updater's). In-memory fake by
    /// default (tests); the real [`AllowlistedHttpClient`] in production
    /// via [`HostState::durable`].
    pub http: Arc<dyn HttpClient>,
    /// Monotonic revision for change events.
    pub change_seq: u64,
    /// Global hotkey registration (task 16, CAP-13). In-memory fake by
    /// default (tests); the real [`TauriHotkeyService`] in production via
    /// the binary's setup. The dispatcher performs atomic rebinds against
    /// this — see [`crate::hotkeys::atomic_swap`].
    pub hotkeys: Arc<dyn HotkeyService>,
    /// Launch-at-login (task 16, CAP-13 / FR-30). In-memory fake by
    /// default (tests); the real autostart manager in production.
    pub autostart: Arc<dyn AutostartService>,
    /// OS settings-pane deep links (task 16, S17). [`OsSystemOpener`] in
    /// production; in-memory fake in tests.
    pub system: Arc<dyn SystemOpener>,
    /// Live Accessibility permission status (N4 / H20, S17).
    /// [`OsPermissionService`] in production; in-memory fake in tests.
    pub permissions: Arc<dyn PermissionService>,
    /// Clean app restart (N4 / H20, S17). [`TauriAppRestarter`] in production;
    /// in-memory fake in tests so tests never terminate the test process.
    pub restarter: Arc<dyn AppRestarter>,
    /// Signed-feed updater (task 17, CAP-18). In-memory fake in tests;
    /// the real [`UpdateDriver`] in production via the binary's setup.
    pub updater: Arc<dyn Updater>,
    /// Shared busy-lease counters (`AUDIT-04`, `AUDIT-14`). Production shares
    /// the same `Arc<BusyLeases>` instance with [`crate::updater::UpdateDriver`]
    /// so `capture.rs` toggles the capture lease directly without `block_on`.
    pub leases: Arc<BusyLeases>,
}

impl std::fmt::Debug for HostState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HostState")
            .field("settings", &self.settings)
            .field("settings_path", &self.settings_path)
            .field("settings_dirty", &self.settings_dirty)
            .field("change_seq", &self.change_seq)
            .finish_non_exhaustive()
    }
}

impl Default for HostState {
    fn default() -> Self {
        let settings = default_settings();
        let repo = Arc::new(InMemoryNoteRepo::default());
        Self {
            repo: repo.clone(),
            attachments: repo.clone(),
            relations: repo,
            settings_snapshot: Arc::new(ArcSwap::from_pointee(settings.clone())),
            settings,
            settings_unknown_keys: UnknownSettingsKeys::new(),
            settings_path: None,
            settings_dirty: false,
            http: Arc::new(InMemoryHttpClient::default()),
            change_seq: 0,
            hotkeys: Arc::new(InMemoryHotkeyService::default()),
            autostart: Arc::new(InMemoryAutostartService::default()),
            system: Arc::new(InMemorySystemOpener::default()),
            permissions: Arc::new(InMemoryPermissionService::default()),
            restarter: Arc::new(InMemoryAppRestarter::default()),
            updater: Arc::new(InMemoryUpdater::default()),
            leases: Arc::new(BusyLeases::default()),
        }
    }
}

impl HostState {
    /// Production state: durable SQLite note store at `db_path`, settings
    /// loaded (migrating forward) from `settings_path`.
    pub fn durable(
        db_path: &Path,
        settings_path: &Path,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let repo = Arc::new(SqliteNoteRepo::open(db_path)?);
        // A corrupt/unreadable settings file must not brick startup: fall
        // back to defaults loudly. The file is set aside first, so the next
        // save cannot overwrite it (H8). A newer build's top-level keys do
        // not land here: they load aside and ride along on every save.
        let (mut settings, settings_unknown_keys) =
            match crate::settings::load_settings_and_unknown_keys(settings_path) {
                Ok(loaded) => loaded,
                Err(e) => {
                    let kept = crate::settings::quarantine_unreadable(settings_path);
                    tracing::error!(event = "settings.load_failed", error = %e, kept = ?kept, "using default settings");
                    (default_settings(), UnknownSettingsKeys::new())
                }
            };
        sanitize_settings(&mut settings);
        let settings_snapshot = Arc::new(ArcSwap::from_pointee(settings.clone()));
        Ok(Self {
            repo: repo.clone(),
            attachments: repo.clone(),
            relations: repo,
            settings,
            settings_unknown_keys,
            settings_snapshot,
            settings_path: Some(settings_path.to_path_buf()),
            settings_dirty: false,
            http: Arc::new(AllowlistedHttpClient::for_update_feed()),
            change_seq: 0,
            // The binary's setup swaps in the real hotkey, autostart,
            // system-opener, permission, and restarter services.
            hotkeys: Arc::new(InMemoryHotkeyService::default()),
            autostart: Arc::new(InMemoryAutostartService::default()),
            system: Arc::new(InMemorySystemOpener::default()),
            permissions: Arc::new(InMemoryPermissionService::default()),
            restarter: Arc::new(InMemoryAppRestarter::default()),
            // Task 17: the binary replaces this with the real UpdateDriver
            // (and its shared BusyLeases) after `durable` returns.
            updater: Arc::new(InMemoryUpdater::default()),
            leases: Arc::new(BusyLeases::default()),
        })
    }

    /// Publish the current `settings` to the lock-free snapshot shared with
    /// off-writer command handlers (`AUDIT-04`).
    pub fn sync_snapshots(&self) {
        self.settings_snapshot
            .store(Arc::new(self.settings.clone()));
    }

    /// Next change-sequence number for `*.changed` event payloads.
    pub fn next_seq(&mut self) -> u64 {
        self.change_seq += 1;
        self.change_seq
    }

    /// Mark settings dirty after a mutation.
    pub fn touch_settings(&mut self) {
        self.settings_dirty = true;
    }

    /// Atomically persist settings when dirty and a path is configured.
    /// Returns `Ok(true)` when a write happened.
    pub fn flush_settings(&mut self) -> Result<bool, StoreError> {
        if !self.settings_dirty {
            return Ok(false);
        }
        let Some(path) = self.settings_path.clone() else {
            self.settings_dirty = false;
            return Ok(false);
        };
        save_settings_atomic(&path, &self.settings, &self.settings_unknown_keys)
            .map_err(|e| StoreError::new("settings.io", e.to_string()))?;
        self.settings_dirty = false;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("neutron-state-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Files named `settings.json.unreadable-*` next to `settings.json`.
    fn quarantined(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("settings.json.unreadable-"))
            })
            .collect()
    }

    /// H8: a settings file this build cannot read (corrupt, or written by a
    /// newer build that a rollback just replaced) must not be silently
    /// replaced by defaults on the next save. It is kept aside, untouched.
    #[test]
    fn unreadable_settings_are_preserved_before_defaults_take_over() {
        let dir = temp_dir("unreadable");
        let settings_path = dir.join("settings.json");
        // A "future" doc: valid JSON, but newer than this host understands.
        let future =
            r#"{"doc_version": 99, "settings": {"rev": 41, "appearance": {"textStep": 4}}}"#;
        std::fs::write(&settings_path, future).unwrap();

        let mut state = HostState::durable(&dir.join("neutron.db"), &settings_path).unwrap();
        assert_eq!(state.settings.rev, 0, "falls back to defaults");

        // The next save writes defaults over settings.json...
        state.touch_settings();
        assert!(state.flush_settings().unwrap());
        assert_ne!(std::fs::read_to_string(&settings_path).unwrap(), future);

        // ...but the unreadable original survived, byte for byte.
        let kept = quarantined(&dir);
        assert_eq!(kept.len(), 1, "one preserved copy, got {kept:?}");
        assert_eq!(std::fs::read_to_string(&kept[0]).unwrap(), future);
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn readable_or_missing_settings_are_not_quarantined() {
        let dir = temp_dir("readable");
        let settings_path = dir.join("settings.json");
        // Missing file: fresh install.
        drop(HostState::durable(&dir.join("neutron.db"), &settings_path).unwrap());
        assert!(quarantined(&dir).is_empty());
        // Valid file: loaded as-is.
        let mut s = default_settings();
        s.rev = 5;
        save_settings_atomic(&settings_path, &s, &UnknownSettingsKeys::new()).unwrap();
        let state = HostState::durable(&dir.join("neutron.db"), &settings_path).unwrap();
        assert_eq!(state.settings.rev, 5);
        assert!(quarantined(&dir).is_empty());
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A settings key from a newer build is not a reason to lose the file:
    /// it loads as-is, nothing is quarantined, every known field is intact.
    #[test]
    fn a_settings_key_this_build_does_not_know_loads_without_quarantine() {
        let dir = temp_dir("unknown-key");
        let settings_path = dir.join("settings.json");
        let doc = serde_json::json!({
            "doc_version": 1,
            "settings": {
                "version": 1.0,
                "rev": 12,
                "hotkeys": [{ "id": "capture", "action": "capture.quick", "keys": "Ctrl+F9" }],
                "providers": [],
                "timezone": "Europe/Madrid",
                "onboardingCompletedAt": "2026-10-01T09:05:00.000Z",
                "motion": "reduced",
                "futureThing": { "a": 1 }
            }
        });
        std::fs::write(&settings_path, serde_json::to_vec(&doc).unwrap()).unwrap();

        let state = HostState::durable(&dir.join("neutron.db"), &settings_path).unwrap();
        assert!(
            quarantined(&dir).is_empty(),
            "an unknown key must not quarantine settings.json"
        );
        assert_eq!(state.settings.rev, 12);
        assert_eq!(state.settings.hotkeys[0].keys.as_str(), "Ctrl+F9");
        assert_eq!(state.settings.timezone.as_deref(), Some("Europe/Madrid"));
        assert!(state.settings.onboarding_completed_at.is_some());
        assert_eq!(
            state.settings.motion,
            Some(crate::contracts_gen::MotionPreference::Reduced)
        );
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn durable_startup_keeps_a_beta_github_repo() {
        let dir = temp_dir("github-startup");
        let settings_path = dir.join("settings.json");
        let mut s = default_settings();
        s.github_repo = Some("octocat/notes".to_string());
        save_settings_atomic(&settings_path, &s, &UnknownSettingsKeys::new()).unwrap();

        let state = HostState::durable(&dir.join("neutron.db"), &settings_path).unwrap();
        assert_eq!(state.settings.github_repo.as_deref(), Some("octocat/notes"));
        drop(state);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
