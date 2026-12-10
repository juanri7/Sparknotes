//! AD-13: host-provided platform capability object (task 7.3).
//!
//! The UI may branch on OS **only** through `app.platform`. Nothing else in
//! the frontend sniffs the platform. This module is the single place where
//! host code is allowed to ask which OS it runs on.
//!
//! The returned [`PlatformInfo`] matches the TS `PlatformInfoSchema` exactly:
//! `os`, `arch`, `appVersion`, `modGlyphs`, `trayName`, `credentialStoreName`,
//! `windowControlsSide`, `hasMacHotkeyOnboarding`.

use crate::contracts_gen::{
    ModGlyphs, PlatformInfo, PlatformInfoArch, PlatformInfoOs, PlatformInfoWindowControlsSide,
};

/// Build a validated contract newtype from a known-good literal.
/// The literals below are all non-empty, so `try_from` cannot fail; a
/// failure would be a programming error, not a runtime condition.
fn lit<T>(value: &str) -> T
where
    T: TryFrom<String>,
    T::Error: std::fmt::Debug,
{
    T::try_from(value.to_string()).expect("contract literal is valid")
}

/// Build the platform capability object for the current OS.
///
/// `app_version` comes from the Tauri package info at runtime.
pub fn platform_info(app_version: &str) -> PlatformInfo {
    let os = current_os();
    let mac = matches!(os, PlatformInfoOs::Macos);
    PlatformInfo {
        os,
        arch: current_arch(),
        app_version: lit(app_version),
        mod_glyphs: ModGlyphs {
            mod_: lit(if mac { "⌘" } else { "Ctrl" }),
            alt: lit(if mac { "⌥" } else { "Alt" }),
            shift: lit(if mac { "⇧" } else { "Shift" }),
        },
        tray_name: lit(if mac { "Menu Bar Extra" } else { "System Tray" }),
        credential_store_name: lit(if mac {
            "Keychain"
        } else {
            // Windows: Credential Manager. Linux is dropped (steering);
            // the contract enum only admits macos/windows.
            "Credential Manager"
        }),
        window_controls_side: if mac {
            PlatformInfoWindowControlsSide::Left
        } else {
            PlatformInfoWindowControlsSide::Right
        },
        has_mac_hotkey_onboarding: mac,
    }
}

/// The OS token. Linux is dropped (steering decision); the contract
/// `PlatformInfoOs` enum only admits `macos`/`windows`, so anything that is
/// not macOS reports as Windows.
fn current_os() -> PlatformInfoOs {
    if cfg!(target_os = "macos") {
        PlatformInfoOs::Macos
    } else {
        PlatformInfoOs::Windows
    }
}

/// The CPU architecture token (`aarch64` | `x86_64` on the wire).
fn current_arch() -> PlatformInfoArch {
    if cfg!(target_arch = "aarch64") {
        PlatformInfoArch::Aarch64
    } else {
        PlatformInfoArch::X8664
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_info_has_all_required_fields() {
        let info = platform_info("1.0.0-test");
        let v = serde_json::to_value(&info).expect("serializes");
        for field in [
            "os",
            "arch",
            "appVersion",
            "modGlyphs",
            "trayName",
            "credentialStoreName",
            "windowControlsSide",
            "hasMacHotkeyOnboarding",
        ] {
            assert!(v.get(field).is_some(), "missing field {field}");
        }
        // AD-10 is retired (no glass in v1): the capability is gone for good.
        assert!(v.get("nativeGlassAvailable").is_none());
        // camelCase, not snake_case (matches the TS schema).
        assert!(v.get("app_version").is_none());
        assert_eq!(info.app_version.as_str(), "1.0.0-test");
    }

    #[test]
    fn platform_info_wire_tokens_match_contract() {
        let info = platform_info("0.0.0");
        let v = serde_json::to_value(&info).expect("serializes");
        assert!(matches!(v["os"].as_str(), Some("macos") | Some("windows")));
        assert!(matches!(
            v["arch"].as_str(),
            Some("aarch64") | Some("x86_64")
        ));
        assert!(matches!(
            v["windowControlsSide"].as_str(),
            Some("left") | Some("right")
        ));
        assert!(!v["modGlyphs"]["mod"].as_str().unwrap().is_empty());
    }

    #[test]
    fn platform_info_is_internally_consistent() {
        let info = platform_info("0.0.0");
        match info.os {
            PlatformInfoOs::Macos => {
                assert_eq!(info.mod_glyphs.mod_.as_str(), "⌘");
                assert_eq!(
                    info.window_controls_side,
                    PlatformInfoWindowControlsSide::Left
                );
                assert!(info.has_mac_hotkey_onboarding);
            }
            PlatformInfoOs::Windows => {
                assert_eq!(info.mod_glyphs.mod_.as_str(), "Ctrl");
                assert_eq!(
                    info.window_controls_side,
                    PlatformInfoWindowControlsSide::Right
                );
                assert!(!info.has_mac_hotkey_onboarding);
            }
        }
    }
}
