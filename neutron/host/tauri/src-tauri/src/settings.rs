//! Versioned settings document (task 8.4, EP-3).
//!
//! - The settings doc is versioned **independently** of the note-store
//!   `schemaVersion`: `{ "doc_version": 1, "settings": { …contract Settings… } }`.
//! - Writes are atomic: temp file in the same directory, `fsync` the file,
//!   `rename` over the target, `fsync` the directory (Unix). A crash can
//!   never leave a torn `settings.json`.
//! - [`migrate_settings_doc`] moves older docs forward. New keys are
//!   additive (no migration needed); renames go through a migration step.
//! - The data directory is derived from the bundle id — never the legacy
//!   path: macOS `~/Library/Application Support/<bundle id>/`,
//!   Windows `%APPDATA%\<bundle id>\`, other OSes the XDG data dir.

use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::contracts_gen::{
    Appearance, AppearanceDensity, AppearanceSkin, AppearanceTheme, HotkeyBinding,
    HotkeyBindingAction, MotionPreference, Settings,
};
use crate::ports::io_failed;

/// Bundle id (must match `tauri.conf.json` `identifier`; a test enforces it).
pub const BUNDLE_ID: &str = "com.spark.neutron";

/// Current settings-doc version (independent of the store schemaVersion).
pub const SETTINGS_DOC_VERSION: u32 = 1;

/// Settings file name inside the data dir.
pub const SETTINGS_FILE_NAME: &str = "settings.json";

#[derive(Debug)]
pub struct SettingsError {
    pub message: String,
}

impl SettingsError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn neutron_error(&self) -> crate::contracts_gen::NeutronError {
        io_failed("settings.io", self.message.clone())
    }
}

impl std::fmt::Display for SettingsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "settings.io: {}", self.message)
    }
}

impl std::error::Error for SettingsError {}

impl From<io::Error> for SettingsError {
    fn from(e: io::Error) -> Self {
        SettingsError::new(e.to_string())
    }
}

impl From<serde_json::Error> for SettingsError {
    fn from(e: serde_json::Error) -> Self {
        SettingsError::new(e.to_string())
    }
}

/// Application data directory for this bundle id. Never the legacy path:
/// the leaf is always the bundle id, never a human product name.
pub fn data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(home)
            .join("Library/Application Support")
            .join(BUNDLE_ID)
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = std::env::var("APPDATA").unwrap_or_else(|_| ".".to_string());
        PathBuf::from(appdata).join(BUNDLE_ID)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let base = std::env::var("XDG_DATA_HOME").unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
            format!("{home}/.local/share")
        });
        PathBuf::from(base).join(BUNDLE_ID)
    }
}

/// Durable store paths inside the data dir.
pub fn db_path(dir: &Path) -> PathBuf {
    dir.join("neutron.db")
}

/// Settings file path inside the data dir.
pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join(SETTINGS_FILE_NAME)
}

/// The factory New capture key: F2, except on macOS, where F2 alone is the
/// brightness key on most keyboards, so it is Cmd+F2 there.
pub const DEFAULT_CAPTURE_KEYS: &str = if cfg!(target_os = "macos") {
    "Cmd+F2"
} else {
    "F2"
};

/// Default settings for a fresh install: contract v1 with the factory
/// capture binding ([`DEFAULT_CAPTURE_KEYS`]).
pub fn default_settings() -> Settings {
    Settings {
        version: 1.0,
        rev: 0,
        hotkeys: vec![HotkeyBinding {
            action: HotkeyBindingAction::CaptureQuick,
            id: "capture".parse().expect("literal parses"),
            keys: DEFAULT_CAPTURE_KEYS.parse().expect("literal parses"),
        }],
        timezone: None,
        // Task 12: provider metadata lives here (never key material —
        // enforced by [`reject_secret_like_fields`]).
        providers: vec![],
        // Task 15: set once a verified carry-over completes.
        carryover_completed_at: None,
        // Task 16: set once the first-run onboarding flow completes.
        onboarding_completed_at: None,
        github_repo: None,
        // H7/H11: appearance and motion start at the design defaults; no
        // default provider until the user picks one.
        appearance: Some(default_appearance()),
        motion: Some(MotionPreference::System),
        default_provider_id: None,
        // Wave 3A: no companion picked yet means Mur (and the Gallery skin).
        companion: None,
        // Wave 2: every color keeps its own name until the user renames it.
        color_names: None,
        // Companion progression: no prestige yet, Mur's default look.
        prestige: None,
        mur_look: None,
        // Actions' click and chime: absent means on.
        sounds: None,
    }
}

/// Design defaults for [`Appearance`]: text step 3 (M), comfortable, light
/// (the open OQ-19 default; DESIGN.md says light), the Gallery skin.
pub fn default_appearance() -> Appearance {
    Appearance {
        text_step: std::num::NonZeroU64::new(3),
        density: Some(AppearanceDensity::Comfortable),
        theme: Some(AppearanceTheme::Light),
        skin: Some(AppearanceSkin::Gallery),
    }
}

/// AD-18: the `data-*` attributes on `<html>` that carry appearance, as
/// `(name, value)` pairs. They are the names `ui/tokens/gallery.css` keys off
/// (`data-text-step` xs|s|m|l|xl, `data-density`, `data-theme`, `data-skin`)
/// and the one `ui/motion` reads (`data-motion`). A missing field means the
/// design default, so an older settings file still paints correctly. The UI
/// applies the same mapping from `settings.get` (`ui/main/src/appearance.ts`).
pub fn appearance_attrs(settings: &Settings) -> [(&'static str, &'static str); 5] {
    let a = settings.appearance.clone().unwrap_or_default();
    let step = match a.text_step.map_or(3, |n| n.get().clamp(1, 5)) {
        1 => "xs",
        2 => "s",
        4 => "l",
        5 => "xl",
        _ => "m",
    };
    let density = match a.density {
        Some(AppearanceDensity::Compact) => "compact",
        _ => "comfortable",
    };
    let theme = match a.theme {
        Some(AppearanceTheme::Dark) => "dark",
        Some(AppearanceTheme::System) => "system",
        _ => "light",
    };
    let motion = match settings.motion {
        Some(MotionPreference::Reduced) => "reduced",
        _ => "system",
    };
    [
        ("data-text-step", step),
        ("data-density", density),
        ("data-theme", theme),
        // Stable draws Mur only, and Mur wears Gallery: a stored Instrument
        // skin (beta's Tally) stays in settings.json but is not painted.
        ("data-skin", "gallery"),
        ("data-motion", motion),
    ]
}

/// The wall (`surface-1`) behind the page, light and dark, so the still-empty
/// document paints in the chosen theme before the UI's own CSS has loaded.
/// Keyed on the same attributes, so it follows a live theme change. Keep in
/// step with `--surface-1` in `ui/tokens/gallery.css`.
const WALL_CSS: &str = ":root{background:#fff}\
    :root[data-theme='dark']{background:#0a0a0a}\
    @media(prefers-color-scheme:dark){:root[data-theme='system']{background:#0a0a0a}}";

/// AD-18: JavaScript for `WebviewWindowBuilder::initialization_script` that
/// sets the appearance attributes on `<html>` before the first frame, plus the
/// wall colour so that frame is not white in dark mode.
///
/// An initialization script can run before the parser has created
/// `<html>`, so it waits for the element with a `MutationObserver` on the
/// document (its callback is a microtask, ahead of the first paint).
pub fn appearance_init_script(settings: &Settings) -> String {
    let sets: String = appearance_attrs(settings)
        .iter()
        .map(|(name, value)| format!("e.setAttribute(\"{name}\",\"{value}\");"))
        .collect();
    format!(
        "(function(){{var a=function(e){{{sets}\
         var s=document.createElement(\"style\");s.textContent=\"{WALL_CSS}\";e.appendChild(s);}};\
         if(document.documentElement){{a(document.documentElement);return;}}\
         var o=new MutationObserver(function(){{if(document.documentElement){{\
         a(document.documentElement);o.disconnect();}}}});\
         o.observe(document,{{childList:true}});}})();"
    )
}

/// The init script for a main window built now. The webview is created once
/// per run, before any appearance change can be made from it, so the file
/// the host last wrote is current. An unreadable file gives the defaults.
pub fn main_window_init_script() -> String {
    let settings = load_settings(&settings_path(&data_dir())).unwrap_or_else(|e| {
        tracing::warn!(event = "settings.init_script.defaults", error = %e);
        default_settings()
    });
    appearance_init_script(&settings)
}

fn normalize_field_name(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::with_capacity(name.len() + 4);
    for (i, &c) in chars.iter().enumerate() {
        if c == '_' || c == '-' {
            if !out.ends_with('_') {
                out.push('_');
            }
            continue;
        }
        if c.is_ascii_uppercase() {
            let prev = i.checked_sub(1).map(|j| chars[j]);
            let next = chars.get(i + 1).copied();
            let boundary = match prev {
                Some(p) if p.is_ascii_lowercase() || p.is_ascii_digit() => true,
                Some(p) if p.is_ascii_uppercase() => next.is_some_and(|n| n.is_ascii_lowercase()),
                _ => false,
            };
            if boundary && !out.ends_with('_') {
                out.push('_');
            }
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c.to_ascii_lowercase());
        }
    }
    out
}

/// Property names that look like key material. Mirrors the `SECRET_LIKE`
/// pattern in `contracts/src/no-secrets.test.ts`.
fn is_secret_like(name: &str) -> bool {
    const MARKERS: &[&str] = &[
        "secret",
        "secrets",
        "apikey",
        "apikeys",
        "api_key",
        "api_keys",
        "token",
        "tokens",
        "passwd",
        "password",
        "passwords",
    ];
    let normalized = normalize_field_name(name);
    MARKERS.iter().any(|m| {
        normalized == **m
            || normalized.starts_with(&format!("{m}_"))
            || normalized.ends_with(&format!("_{m}"))
            || normalized.contains(&format!("_{m}_"))
    })
}

/// Task 12 (CAP-17): reject any settings document that carries a
/// secret-like field (e.g. `apiKey`, `secret`, `token`). Provider metadata
/// in settings must never contain key material — keys live only in the OS
/// credential store.
///
/// Walks objects and arrays recursively; the error names the offending
/// field path, never any value.
pub fn reject_secret_like_fields(value: &Value) -> Result<(), SettingsError> {
    fn walk(value: &Value, path: &str, hits: &mut Vec<String>) {
        match value {
            Value::Object(map) => {
                for (k, v) in map {
                    if is_secret_like(k) {
                        hits.push(if path.is_empty() {
                            k.clone()
                        } else {
                            format!("{path}.{k}")
                        });
                    }
                    let child = if path.is_empty() {
                        k.clone()
                    } else {
                        format!("{path}.{k}")
                    };
                    walk(v, &child, hits);
                }
            }
            Value::Array(items) => {
                for (i, v) in items.iter().enumerate() {
                    walk(v, &format!("{path}[{i}]"), hits);
                }
            }
            _ => {}
        }
    }
    let mut hits = Vec::new();
    walk(value, "", &mut hits);
    if hits.is_empty() {
        Ok(())
    } else {
        Err(SettingsError::new(format!(
            "settings document contains secret-like field(s): {} — key material must live in the OS credential store, not settings",
            hits.join(", ")
        )))
    }
}

/// Migrate a raw settings doc forward to the current version.
/// Accepts both the wrapped form (`{ doc_version, settings }`) and a bare
/// v0 settings object (no wrapper); rejects docs newer than this host.
pub fn migrate_settings_doc(doc: Value) -> Result<Value, SettingsError> {
    let (version, settings) = match &doc {
        Value::Object(map) if map.contains_key("doc_version") => {
            let v = map
                .get("doc_version")
                .and_then(Value::as_u64)
                .ok_or_else(|| SettingsError::new("settings doc has a non-numeric doc_version"))?;
            let s = map
                .get("settings")
                .cloned()
                .ok_or_else(|| SettingsError::new("settings doc is missing 'settings'"))?;
            (v as u32, s)
        }
        // Bare object: pre-wrapper v0 doc.
        Value::Object(_) => (0, doc.clone()),
        _ => return Err(SettingsError::new("settings doc is not a JSON object")),
    };
    if version > SETTINGS_DOC_VERSION {
        return Err(SettingsError::new(format!(
            "settings doc_version {version} is newer than this host understands ({SETTINGS_DOC_VERSION})"
        )));
    }
    let mut settings = settings;
    if version < 1 {
        migrate_v0_to_v1(&mut settings);
    }
    // Task 12: the `providers` array postdates v1 docs; backfill it so
    // deserialization into `Settings` succeeds for older documents.
    if let Some(obj) = settings.as_object_mut() {
        if !obj.contains_key("providers") {
            obj.insert("providers".to_string(), json!([]));
        }
    }
    // `appearance.textStep` is 1..=5 but the generated type keeps only
    // `>= 1`. Normalize before deserialization so a hand-edited or newer
    // file never hands the UI a step it has no scale for, and never fails
    // the whole document (0, negatives and fractions would): clamp numbers
    // into range, drop anything else (the default applies).
    if let Some(appearance) = settings
        .get_mut("appearance")
        .and_then(Value::as_object_mut)
    {
        match appearance.get("textStep").map(Value::as_f64) {
            Some(Some(step)) => {
                appearance.insert(
                    "textStep".to_string(),
                    json!(step.round().clamp(1.0, 5.0) as u64),
                );
            }
            Some(None) => {
                appearance.remove("textStep");
            }
            None => {}
        }
    }
    // Task 12 (CAP-17): never load a settings doc that smuggles key
    // material — fail closed before deserialization.
    let migrated_doc = json!({ "doc_version": SETTINGS_DOC_VERSION, "settings": settings });
    reject_secret_like_fields(migrated_doc.get("settings").expect("settings present"))?;
    Ok(migrated_doc)
}

/// v0 → v1: the singular `hotkey` string became the `hotkeys` array of
/// `HotkeyBinding` objects (PF-2 two-chord remap reserves room for N
/// bindings). The existing single binding is preserved as the
/// `capture.quick` binding, not dropped.
fn migrate_v0_to_v1(settings: &mut Value) {
    let Some(obj) = settings.as_object_mut() else {
        return;
    };
    if !obj.contains_key("hotkeys") {
        if let Some(Value::String(single)) = obj.remove("hotkey") {
            obj.insert(
                "hotkeys".to_string(),
                json!([{
                    "action": "capture.quick",
                    "id": "capture",
                    "keys": single,
                }]),
            );
        }
    }
    // v0 docs predate the contract `version` field: stamp the version this
    // migration produces so deserialization into `Settings` succeeds.
    // (The doc-level `doc_version` wrapper is handled by the caller.)
    if !obj.contains_key("version") {
        obj.insert("version".to_string(), json!(1.0));
    }
}

/// A beta build's GitHub integration (Connect) stores its token and
/// attributes requests under this id. It is not an AI provider and must never
/// appear in `settings.providers`; stable has no Connect, so it only filters
/// it out.
pub const GITHUB_PROVIDER_ID: &str = "github";

/// Test helper: builds a legacy synthetic `"github"` provider entry to verify
/// isolation guards reject or ignore it everywhere.
#[cfg(test)]
pub fn github_provider(repo: &str) -> crate::contracts_gen::ProviderInfo {
    crate::contracts_gen::ProviderInfo {
        id: GITHUB_PROVIDER_ID.parse().expect("literal parses"),
        kind: crate::contracts_gen::ProviderKind::Byok,
        name: format!("GitHub ({repo})").parse().expect("non-empty name"),
        base_url: Some("https://api.github.com".to_string()),
        model: None,
        auth_scheme: Some(crate::contracts_gen::ProviderAuthScheme::Bearer),
        command: None,
        has_key: false,
    }
}

/// Test helper: the `settings` object a beta build writes, with every field
/// stable never reads (AI providers and the default one, Connect's repo,
/// Tally and its skin, the carry-over stamp).
#[cfg(test)]
pub fn beta_settings_fixture() -> Value {
    json!({
        "version": 1.0,
        "rev": 41,
        "hotkeys": [
            { "id": "capture", "action": "capture.quick", "keys": "F2" },
            { "id": "open", "action": "app.toggle", "keys": "Ctrl+Shift+Space" }
        ],
        "timezone": "Europe/Madrid",
        "providers": [
            {
                "id": "deepseek",
                "kind": "byok",
                "name": "DeepSeek",
                "baseUrl": "https://api.deepseek.com",
                "model": "deepseek-chat",
                "authScheme": "bearer",
                "hasKey": true
            },
            {
                "id": "claude-acp",
                "kind": "acp",
                "name": "Claude",
                "command": "claude-agent-acp",
                "hasKey": false
            }
        ],
        "defaultProviderId": "deepseek",
        "carryoverCompletedAt": "2026-10-01T09:00:00.000Z",
        "onboardingCompletedAt": "2026-10-01T09:05:00.000Z",
        "githubRepo": "octocat/notes",
        "appearance": { "textStep": 4, "density": "compact", "theme": "dark", "skin": "instrument" },
        "motion": "reduced",
        "companion": "tally",
        "colorNames": { "orange": "Urgent", "teal": "Ideas" },
        "prestige": 3,
        "murLook": { "color": "bubblegum", "head": "appleStem", "edge": "gold", "backing": "kraft" }
    })
}

/// Strip any legacy synthetic `"github"` provider entry from `settings.providers`
/// and clear `default_provider_id` if it points at `"github"`. GitHub is an
/// integration (keyed by `settings.github_repo`), never an AI enrichment
/// provider (`AUDIT-02`).
pub fn sanitize_settings(settings: &mut Settings) {
    settings
        .providers
        .retain(|p| p.id.as_str() != GITHUB_PROVIDER_ID);
    if settings
        .default_provider_id
        .as_deref()
        .is_some_and(|d| d.as_str() == GITHUB_PROVIDER_ID)
    {
        settings.default_provider_id = None;
    }
}

/// Top-level `settings` keys this build does not know: a newer build wrote
/// them. They are set aside on load and written back unchanged on every
/// save, so a build that predates a key never costs the user it (or the
/// rest of their settings).
pub type UnknownSettingsKeys = serde_json::Map<String, Value>;

/// The keys `Settings` deserializes, read from its own serde impl so they
/// can never drift from the generated code: serde hands a struct's field
/// names to `deserialize_struct`, and this probe records them and stops.
fn settings_field_names() -> &'static [&'static str] {
    use serde::de::{self, Visitor};
    struct Probe<'a>(&'a mut &'static [&'static str]);
    impl<'de> serde::Deserializer<'de> for Probe<'_> {
        type Error = de::value::Error;
        fn deserialize_any<V: Visitor<'de>>(self, _: V) -> Result<V::Value, Self::Error> {
            Err(de::Error::custom("field-name probe"))
        }
        fn deserialize_struct<V: Visitor<'de>>(
            self,
            _: &'static str,
            fields: &'static [&'static str],
            _: V,
        ) -> Result<V::Value, Self::Error> {
            *self.0 = fields;
            Err(de::Error::custom("field-name probe"))
        }
        serde::forward_to_deserialize_any! {
            bool i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char str string
            bytes byte_buf option unit unit_struct newtype_struct seq tuple
            tuple_struct map enum identifier ignored_any
        }
    }
    let mut fields: &'static [&'static str] = &[];
    let _ = <Settings as serde::Deserialize>::deserialize(Probe(&mut fields));
    fields
}

/// Load the settings doc, migrating older versions forward. A missing file
/// is a fresh install: returns defaults.
pub fn load_settings(path: &Path) -> Result<Settings, SettingsError> {
    load_settings_and_unknown_keys(path).map(|(settings, _)| settings)
}

/// [`load_settings`], plus the top-level keys this build does not know,
/// for the caller to hand back to [`save_settings_atomic`].
///
/// ponytail: top-level keys only. A new key inside a nested object
/// (`appearance`, `colorNames`, a provider) still fails the load; split
/// those objects the same way when a build adds one.
pub fn load_settings_and_unknown_keys(
    path: &Path,
) -> Result<(Settings, UnknownSettingsKeys), SettingsError> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Ok((default_settings(), UnknownSettingsKeys::new()))
        }
        Err(e) => return Err(SettingsError::from(e)),
    };
    let doc: Value = serde_json::from_slice(&bytes)?;
    // Migration also rejects secret-like fields, unknown keys included.
    let migrated = migrate_settings_doc(doc)?;
    let Some(Value::Object(fields)) = migrated.get("settings").cloned() else {
        return Err(SettingsError::new("settings is not a JSON object"));
    };
    // `Settings` denies unknown fields: set them aside before deserializing.
    let known = settings_field_names();
    let (fields, unknown): (UnknownSettingsKeys, UnknownSettingsKeys) = fields
        .into_iter()
        .partition(|(key, _)| known.contains(&key.as_str()));
    let mut settings: Settings = serde_json::from_value(Value::Object(fields))?;
    sanitize_settings(&mut settings);
    Ok((settings, unknown))
}

/// Set aside a settings file this build cannot read, byte for byte, as
/// `settings.json.unreadable-<UTC timestamp>`. Falling back to defaults
/// would otherwise let the next save overwrite it: a corrupt or tampered
/// file is evidence worth keeping, and a newer build's doc (a newer
/// `doc_version`, or a key this build does not know inside a nested
/// object) is the user's real settings.
/// Best effort: returns the new path, or `None` if the rename failed.
pub fn quarantine_unreadable(path: &Path) -> Option<PathBuf> {
    let mut name = path.file_name()?.to_os_string();
    // No colons: this is a Windows file name too.
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%3fZ");
    name.push(format!(".unreadable-{stamp}"));
    let kept = path.with_file_name(name);
    fs::rename(path, &kept).ok().map(|()| kept)
}

/// Atomically persist settings: write temp + fsync + rename + dir fsync.
/// The temp file is unique per process so concurrent hosts can't collide
/// (single-writer in practice, but cheap to be safe). `unknown` (from
/// [`load_settings_and_unknown_keys`]) is written back unchanged; a key
/// `Settings` knows always wins over it.
pub fn save_settings_atomic(
    path: &Path,
    settings: &Settings,
    unknown: &UnknownSettingsKeys,
) -> Result<(), SettingsError> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut fields = serde_json::to_value(settings)?;
    if let Value::Object(map) = &mut fields {
        for (key, value) in unknown {
            map.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    let doc = json!({ "doc_version": SETTINGS_DOC_VERSION, "settings": fields });
    // Task 12 (CAP-17): fail closed — never persist a doc with secret-like
    // fields, even if a bug constructed one in memory.
    reject_secret_like_fields(doc.get("settings").expect("settings present"))?;
    let bytes = serde_json::to_vec_pretty(&doc)?;
    let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    // fsync through the writing handle: Windows refuses FlushFileBuffers on
    // a read-only handle ("Access is denied").
    let mut file = File::create(&tmp)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&tmp, path)?;
    #[cfg(unix)]
    if let Some(dir) = path.parent() {
        File::open(dir)?.sync_all()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[test]
    fn default_capture_key_is_cmd_f2_on_macos_and_f2_elsewhere() {
        let expected = if cfg!(target_os = "macos") {
            "Cmd+F2"
        } else {
            "F2"
        };
        assert_eq!(default_settings().hotkeys[0].keys.as_str(), expected);
    }

    fn temp_path(name: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "neutron-settings-test-{}-{}-{name}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ))
    }

    #[test]
    fn roundtrip_preserves_settings() {
        let path = temp_path("roundtrip.json");
        let mut s = default_settings();
        s.rev = 7;
        s.timezone = Some("America/Chicago".to_string());
        save_settings_atomic(&path, &s, &UnknownSettingsKeys::new()).unwrap();
        let loaded = load_settings(&path).unwrap();
        assert_eq!(loaded.rev, 7);
        assert_eq!(loaded.timezone.as_deref(), Some("America/Chicago"));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn fresh_install_gets_the_design_defaults() {
        let s = default_settings();
        assert_eq!(
            serde_json::to_value(&s).unwrap()["appearance"],
            json!({ "textStep": 3, "density": "comfortable", "theme": "light", "skin": "gallery" })
        );
        assert_eq!(serde_json::to_value(&s).unwrap()["motion"], json!("system"));
        assert!(s.default_provider_id.is_none(), "no default provider yet");
    }

    fn settings_with(appearance: Value, motion: Option<MotionPreference>) -> Settings {
        let mut s = default_settings();
        s.appearance = serde_json::from_value(appearance).unwrap();
        s.motion = motion;
        s
    }

    #[test]
    fn init_script_sets_every_attribute_for_the_saved_appearance() {
        let s = settings_with(
            json!({ "textStep": 5, "density": "compact", "theme": "dark", "skin": "gallery" }),
            Some(MotionPreference::Reduced),
        );
        let js = appearance_init_script(&s);
        for want in [
            r#"e.setAttribute("data-text-step","xl");"#,
            r#"e.setAttribute("data-density","compact");"#,
            r#"e.setAttribute("data-theme","dark");"#,
            r#"e.setAttribute("data-skin","gallery");"#,
            r#"e.setAttribute("data-motion","reduced");"#,
        ] {
            assert!(js.contains(want), "missing {want} in {js}");
        }
    }

    #[test]
    fn a_stored_tally_and_instrument_skin_paint_gallery_in_stable() {
        let mut s = default_settings();
        s.companion = Some(crate::contracts_gen::Companion::Tally);
        s.appearance = Some(Appearance {
            skin: Some(AppearanceSkin::Instrument),
            ..default_appearance()
        });
        let js = appearance_init_script(&s);
        assert!(js.contains(r#"e.setAttribute("data-skin","gallery");"#));
        assert!(!js.contains("instrument"), "{js}");
    }

    #[test]
    fn init_script_waits_for_html_when_it_runs_before_the_parser() {
        let js = appearance_init_script(&default_settings());
        // Applies at once when <html> exists, else on the document's first
        // child insertion (a microtask, ahead of the first paint).
        assert!(js.contains("if(document.documentElement){a(document.documentElement);return;}"));
        assert!(js.contains("new MutationObserver"));
        assert!(js.contains("o.observe(document,{childList:true})"));
        assert!(js.starts_with("(function(){") && js.ends_with("})();"));
    }

    #[test]
    fn init_script_paints_the_wall_so_the_first_frame_is_not_white_in_dark() {
        let js = appearance_init_script(&default_settings());
        // A style element keyed on the attributes: it follows a live theme
        // change and needs no cleanup once the UI's own CSS takes over.
        assert!(js.contains("document.createElement(\"style\")"));
        assert!(js.contains(":root[data-theme='dark']{background:#0a0a0a}"));
        assert!(js.contains(
            "@media(prefers-color-scheme:dark){:root[data-theme='system']{background:#0a0a0a}}"
        ));
        // No unescaped double quote can end the JS string early.
        let css = js.split("s.textContent=\"").nth(1).unwrap();
        assert!(!css.split("\";").next().unwrap().contains('"'));
    }

    #[test]
    fn the_wall_matches_the_surface_token() {
        // The two values are --surface-1 and its dark twin in gallery.css.
        let tokens = include_str!("../../../../ui/tokens/src/gallery.css");
        assert!(tokens.contains("--surface-1: #ffffff;"));
        assert!(tokens.contains("--surface-1: #0a0a0a;"));
        assert!(WALL_CSS.starts_with(":root{background:#fff}"));
        assert_eq!(WALL_CSS.matches("background:#0a0a0a").count(), 2);
    }

    #[test]
    fn missing_appearance_paints_the_design_defaults() {
        let mut s = default_settings();
        s.appearance = None;
        s.motion = None;
        let attrs = appearance_attrs(&s);
        assert_eq!(
            attrs,
            [
                ("data-text-step", "m"),
                ("data-density", "comfortable"),
                ("data-theme", "light"),
                ("data-skin", "gallery"),
                ("data-motion", "system"),
            ]
        );
    }

    #[test]
    fn every_text_step_maps_to_its_name_and_theme_system_is_kept() {
        let name = |step: u64| {
            let s = settings_with(json!({ "textStep": step }), None);
            appearance_attrs(&s)[0].1
        };
        assert_eq!(
            [name(1), name(2), name(3), name(4), name(5)],
            ["xs", "s", "m", "l", "xl"]
        );
        assert_eq!(name(9), "xl", "out of range clamps instead of failing");
        let s = settings_with(json!({ "theme": "system" }), None);
        assert_eq!(appearance_attrs(&s)[2], ("data-theme", "system"));
    }

    #[test]
    fn appearance_motion_and_default_provider_round_trip_through_the_file() {
        let path = temp_path("appearance.json");
        let mut s = default_settings();
        s.appearance = serde_json::from_value(
            json!({ "textStep": 5, "density": "compact", "theme": "dark", "skin": "gallery" }),
        )
        .unwrap();
        s.motion = Some(MotionPreference::Reduced);
        s.default_provider_id = Some("deepseek".parse().unwrap());
        save_settings_atomic(&path, &s, &UnknownSettingsKeys::new()).unwrap();
        let loaded = load_settings(&path).unwrap();
        assert_eq!(
            serde_json::to_value(&loaded).unwrap(),
            serde_json::to_value(&s).unwrap()
        );
        // Additive: no doc_version bump rides with the new keys.
        let doc: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(doc["doc_version"], json!(SETTINGS_DOC_VERSION));
        assert_eq!(SETTINGS_DOC_VERSION, 1);
        let _ = fs::remove_file(&path);
    }

    /// A beta build writes fields stable never reads (AI providers and the
    /// default one, Connect's repo, Tally and its skin, the carry-over stamp).
    /// Stable still knows every one as a typed field: the file loads, and a
    /// stable save keeps them all.
    #[test]
    fn a_beta_settings_file_loads_in_stable_and_keeps_every_field() {
        let path = temp_path("beta.json");
        let beta = beta_settings_fixture();
        fs::write(
            &path,
            serde_json::to_vec(&json!({ "doc_version": 1, "settings": beta })).unwrap(),
        )
        .unwrap();
        let loaded = load_settings(&path).expect("a beta settings.json loads in stable");
        let normalize = |v: Value| -> Value {
            serde_json::to_value(serde_json::from_value::<Settings>(v).unwrap()).unwrap()
        };
        assert_eq!(
            serde_json::to_value(&loaded).unwrap(),
            normalize(beta.clone())
        );
        save_settings_atomic(&path, &loaded, &UnknownSettingsKeys::new()).unwrap();
        let again = load_settings(&path).unwrap();
        assert_eq!(serde_json::to_value(&again).unwrap(), normalize(beta));
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn a_doc_written_before_the_new_keys_still_loads() {
        let path = temp_path("pre-appearance.json");
        fs::write(
            &path,
            r#"{"doc_version": 1, "settings": {"version": 1.0, "rev": 4, "hotkeys": [], "providers": []}}"#,
        )
        .unwrap();
        let loaded = load_settings(&path).unwrap();
        assert_eq!(loaded.rev, 4);
        assert!(loaded.appearance.is_none() && loaded.motion.is_none());
        assert!(loaded.default_provider_id.is_none());
        let _ = fs::remove_file(&path);
    }

    /// `textStep` is 1..=5, but the generated type only keeps `>= 1`. A
    /// hand-edited or newer file must load with a usable value instead of
    /// handing the UI a step it has no scale for (or, for 0 and non-integers,
    /// failing the whole document and resetting every setting).
    #[test]
    fn out_of_range_text_step_is_clamped_on_load() {
        let load_step = |raw: &str| {
            let path = temp_path("text-step.json");
            let doc = format!(
                r#"{{"doc_version": 1, "settings": {{"version": 1.0, "rev": 9, "hotkeys": [], "providers": [], "appearance": {{"theme": "dark", "textStep": {raw}}}}}}}"#
            );
            fs::write(&path, doc).unwrap();
            let loaded = load_settings(&path).expect("loads, never rejected for textStep");
            let _ = fs::remove_file(&path);
            assert_eq!(loaded.rev, 9, "the rest of the document survives");
            let appearance = loaded.appearance.expect("appearance kept");
            assert_eq!(appearance.theme, Some(AppearanceTheme::Dark));
            appearance.text_step.map(|n| n.get())
        };
        assert_eq!(load_step("4"), Some(4), "in range is untouched");
        assert_eq!(load_step("99"), Some(5));
        assert_eq!(load_step("6"), Some(5));
        assert_eq!(load_step("0"), Some(1));
        assert_eq!(load_step("-3"), Some(1));
        assert_eq!(load_step("2.6"), Some(3));
        assert_eq!(
            load_step("\"large\""),
            None,
            "junk falls back to the default"
        );
    }

    #[test]
    fn missing_file_is_fresh_install() {
        let loaded = load_settings(&temp_path("does-not-exist.json")).unwrap();
        assert_eq!(loaded.rev, 0);
    }

    #[test]
    fn v0_doc_migrates_singular_hotkey_to_array() {
        let path = temp_path("v0.json");
        // Pre-wrapper v0 doc with the old singular key.
        fs::write(&path, r#"{"hotkey": "F2", "rev": 3}"#).unwrap();
        let loaded = load_settings(&path).unwrap();
        assert_eq!(loaded.rev, 3);
        assert_eq!(loaded.hotkeys.len(), 1, "v0 hotkey preserved as hotkeys[0]");
        assert_eq!(loaded.hotkeys[0].keys.as_str(), "F2");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn future_doc_version_is_rejected_loudly() {
        let path = temp_path("future.json");
        fs::write(&path, r#"{"doc_version": 99, "settings": {}}"#).unwrap();
        let err = load_settings(&path).expect_err("future version must fail");
        assert!(err.to_string().contains("newer than this host"), "{err}");
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn data_dir_leaf_is_bundle_id_never_legacy() {
        let dir = data_dir();
        assert_eq!(
            dir.file_name().and_then(|n| n.to_str()),
            Some(BUNDLE_ID),
            "data dir leaf must be the bundle id"
        );
        // The bundle id is reverse-DNS; it can never equal a legacy
        // human-name dir like "Neutron".
        assert!(BUNDLE_ID.contains('.'));
    }

    #[test]
    fn bundle_id_matches_tauri_conf() {
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let conf_path = manifest.join("tauri.conf.json");
        let text = fs::read_to_string(&conf_path).expect("tauri.conf.json readable");
        let conf: Value = serde_json::from_str(&text).expect("tauri.conf.json parses");
        assert_eq!(
            conf.get("identifier").and_then(Value::as_str),
            Some(BUNDLE_ID),
            "BUNDLE_ID must track tauri.conf.json identifier"
        );
    }

    // Task 12 (CAP-17): the secret-like field validator.
    #[test]
    fn secret_like_fields_are_rejected() {
        for name in [
            "apiKey",
            "api_key",
            "secret",
            "SECRET",
            "token",
            "password",
            "passwd",
            "accessToken",
            "clientSecret",
            "githubToken",
            "myApiKey",
            "myAPIKey",
            "APIKey",
            "userPassword",
            "oauth2Token",
            "authTokens",
            "clientSecrets",
        ] {
            let mut obj = serde_json::Map::new();
            obj.insert(name.to_string(), json!("s3cr3t"));
            assert!(
                reject_secret_like_fields(&Value::Object(obj)).is_err(),
                "{name} should be rejected"
            );
        }
        // Benign fields pass, including nested provider metadata.
        let ok = json!({
            "providers": [{
                "id": "deepseek",
                "name": "DeepSeek",
                "baseUrl": "https://api.deepseek.com",
                "authScheme": "bearer",
                "hasKey": true
            }],
            "defaultProviderId": "deepseek",
            "hotkeys": [{ "id": "capture", "action": "capture.quick", "keys": "F2" }],
            "timezone": "America/Chicago",
        });
        assert!(reject_secret_like_fields(&ok).is_ok());
        // Nested secret-like fields are caught too.
        let nested =
            json!({ "providers": [{ "id": "x", "credentials": { "accessToken": "abc" } }] });
        assert!(reject_secret_like_fields(&nested).is_err());
    }

    #[test]
    fn migration_backfills_providers() {
        // A v1 doc without `providers` migrates forward cleanly.
        let doc = json!({
            "doc_version": 1,
            "settings": { "version": 1.0, "rev": 3, "hotkeys": [] },
        });
        let migrated = migrate_settings_doc(doc).unwrap();
        let settings: Settings =
            serde_json::from_value(migrated.get("settings").cloned().unwrap()).unwrap();
        assert!(settings.providers.is_empty());
    }

    #[test]
    fn save_rejects_secret_like_fields() {
        // Even a hand-built Settings can't be persisted with key material:
        // the validator runs on the serialized doc. (Settings has no
        // secret-like fields by construction, so this exercises the
        // validator through a raw doc instead.)
        let doc = json!({ "version": 1.0, "rev": 0, "hotkeys": [], "apiKey": "s3cr3t" });
        assert!(reject_secret_like_fields(&doc).is_err());
    }

    #[test]
    fn load_settings_strips_legacy_github_provider_and_default() {
        let dir = std::env::temp_dir().join(format!(
            "neutron-settings-github-strip-{}",
            ulid::Ulid::new()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let raw = json!({
            "doc_version": 1,
            "settings": {
                "version": 1.0,
                "rev": 5,
                "hotkeys": [],
                "githubRepo": "octocat/notes",
                "defaultProviderId": "github",
                "providers": [
                    {
                        "id": "github",
                        "kind": "byok",
                        "name": "GitHub (octocat/notes)",
                        "baseUrl": "https://api.github.com",
                        "authScheme": "bearer",
                        "hasKey": false
                    },
                    {
                        "id": "deepseek",
                        "kind": "byok",
                        "name": "DeepSeek",
                        "baseUrl": "https://api.deepseek.com",
                        "authScheme": "bearer",
                        "hasKey": false
                    }
                ]
            }
        });
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let loaded = load_settings(&path).unwrap();
        assert_eq!(loaded.github_repo.as_deref(), Some("octocat/notes"));
        assert!(loaded.default_provider_id.is_none());
        assert_eq!(loaded.providers.len(), 1);
        assert_eq!(loaded.providers[0].id.as_str(), "deepseek");
        let _ = fs::remove_dir_all(&dir);
    }
}
