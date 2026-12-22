//! Neutron host library root (Task 5, AD-4; Task 7 host foundation).
//!
//! Exposes the generated IPC contract types plus the single-writer host
//! foundation (ports, fakes, contract suites, dispatcher, platform object,
//! logging) so integration tests and the Tauri binary share them.

pub mod actions;
pub mod attachments;
pub mod bench;
pub mod body_lines;
// Generated: each response enum carries its whole value inline (Settings
// outgrew its error arm when it gained the color names), and that shape is
// typify's, not ours to box.
#[allow(clippy::large_enum_variant)]
pub mod contracts_gen;
pub mod dates;
pub mod detect;
pub mod dispatcher;
pub mod export;
pub mod fakes;
pub mod focus;
pub mod gif_clipboard;
pub mod hotkeys;
pub mod http;
pub mod logging;
pub mod platform;
pub mod ports;
pub mod relations;
pub mod settings;
pub mod state;
pub mod store;
pub mod suites;
pub mod system;
pub mod updater;
pub mod wire;
