//! `companion.copy_gif`: put Mur's GIF on the clipboard.
//!
//! Two formats go on together: `CF_HDROP` (a file, so chat apps and Explorer
//! paste the animation) and `PNG` (a still, for apps that only take images).
//! The GIF is written to `<temp>/Spark/Mur.gif`; one stable name, overwritten
//! each time. Windows only for now.

use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::contracts_gen::NeutronError;
use crate::ports::io_failed;

const OP: &str = "companion.copy_gif";

/// A `DROPFILES` block naming one file: the 20-byte header, then the path as
/// UTF-16LE with its own NUL, then one more NUL ending the list.
pub fn drop_files_bytes(path: &Path) -> Vec<u8> {
    // pFiles (offset of the list) = 20, pt = (0, 0), fNC = 0, fWide = 1.
    let mut out: Vec<u8> = [20u32, 0, 0, 0, 1]
        .iter()
        .flat_map(|v| v.to_le_bytes())
        .collect();
    for unit in path.to_string_lossy().encode_utf16().chain([0, 0]) {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out
}

/// Write the GIF to `<dir>/Spark/Mur.gif` and return that path.
pub fn write_gif(dir: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let folder = dir.join("Spark");
    std::fs::create_dir_all(&folder)?;
    let path = folder.join("Mur.gif");
    std::fs::write(&path, bytes)?;
    Ok(path)
}

/// Decode both fields and write the GIF; returns its path, its byte count and
/// the PNG bytes. Nothing is written unless both fields decode.
fn prepare(
    dir: &Path,
    gif_base64: &str,
    png_base64: &str,
) -> Result<(PathBuf, usize, Vec<u8>), NeutronError> {
    let decode = |what: &str, s: &str| {
        STANDARD
            .decode(s)
            .map_err(|_| io_failed(OP, format!("The {what} was not valid base64.")))
    };
    let gif = decode("GIF", gif_base64)?;
    let png = decode("PNG", png_base64)?;
    let path = write_gif(dir, &gif)
        .map_err(|e| io_failed(OP, format!("Could not save the GIF to copy it: {e}")))?;
    Ok((path, gif.len(), png))
}

/// Copy the GIF (as a file) and the PNG (as an image) to the clipboard.
/// `owner` is the invoking window's HWND: `SetClipboardData` fails when the
/// clipboard has no owner window.
pub fn copy_gif(owner: isize, gif_base64: &str, png_base64: &str) -> Result<(), NeutronError> {
    let (path, gif_bytes, png) = prepare(&std::env::temp_dir(), gif_base64, png_base64)
        .inspect_err(|e| tracing::warn!(event = "companion.gif_copy_failed", error = ?e))?;
    match set_clipboard(owner, &drop_files_bytes(&path), &png) {
        Ok(()) => {
            tracing::info!(
                event = "companion.gif_copied",
                gif_bytes,
                png_bytes = png.len(),
                path = %path.display(),
            );
            Ok(())
        }
        Err(message) => {
            tracing::warn!(
                event = "companion.gif_copy_failed",
                error = %message,
                gif_bytes,
                png_bytes = png.len(),
                path = %path.display(),
            );
            Err(io_failed(OP, message))
        }
    }
}

#[cfg(not(windows))]
fn set_clipboard(_owner: isize, _drop: &[u8], _png: &[u8]) -> Result<(), String> {
    Err("Copy GIF works on Windows for now.".to_string())
}

#[cfg(windows)]
fn set_clipboard(owner: isize, drop: &[u8], png: &[u8]) -> Result<(), String> {
    use std::time::Duration;
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW,
    };
    use windows_sys::Win32::System::Ole::CF_HDROP;

    let png_format = unsafe { RegisterClipboardFormatW(windows_sys::w!("PNG")) };
    if png_format == 0 {
        return Err("Could not prepare the clipboard.".to_string());
    }
    // Another app may hold the clipboard for a moment: try a few times.
    let mut opened = false;
    for attempt in 0..5 {
        // SAFETY: `owner` is the invoking window's live HWND.
        if unsafe { OpenClipboard(owner as _) } != 0 {
            opened = true;
            break;
        }
        if attempt < 4 {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    if !opened {
        return Err("Another app is using the clipboard. Try again.".to_string());
    }
    // SAFETY: the clipboard is open here; it is closed on every path below.
    let result = unsafe {
        if EmptyClipboard() == 0 {
            Err("Could not clear the clipboard.".to_string())
        } else {
            put(u32::from(CF_HDROP), drop).and_then(|()| put(png_format, png))
        }
    };
    unsafe { CloseClipboard() };
    result
}

/// Put `bytes` on the open clipboard as `format`.
///
/// # Safety
/// The clipboard must be open on this thread.
#[cfg(windows)]
unsafe fn put(format: u32, bytes: &[u8]) -> Result<(), String> {
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::DataExchange::SetClipboardData;
    use windows_sys::Win32::System::Memory::{
        GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE,
    };
    const FAILED: &str = "Could not put the GIF on the clipboard.";

    let block = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
    if block.is_null() {
        return Err(FAILED.to_string());
    }
    let dest = GlobalLock(block);
    if dest.is_null() {
        GlobalFree(block);
        return Err(FAILED.to_string());
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), dest.cast::<u8>(), bytes.len());
    GlobalUnlock(block);
    if SetClipboardData(format, block).is_null() {
        // The clipboard did not take it, so the block is still ours to free.
        GlobalFree(block);
        return Err(FAILED.to_string());
    }
    // On success the system owns `block`.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("neutron-gif-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[test]
    fn drop_files_is_a_header_then_the_wide_path_and_two_nuls() {
        let bytes = drop_files_bytes(Path::new(r"C:\t\Mur.gif"));
        // pFiles = 20, pt = (0, 0), fNC = 0, fWide = 1.
        let mut want: Vec<u8> = Vec::new();
        for v in [20u32, 0, 0, 0, 1] {
            want.extend_from_slice(&v.to_le_bytes());
        }
        for u in r"C:\t\Mur.gif".encode_utf16().chain([0u16, 0u16]) {
            want.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(bytes, want);
        assert_eq!(bytes.len(), 20 + (12 + 2) * 2);
    }

    #[test]
    fn write_gif_creates_spark_and_overwrites() {
        let dir = unique_dir("write");
        std::fs::create_dir_all(&dir).unwrap();
        let path = write_gif(&dir, b"GIF89a-one").unwrap();
        assert_eq!(path, dir.join("Spark").join("Mur.gif"));
        assert_eq!(std::fs::read(&path).unwrap(), b"GIF89a-one");
        let again = write_gif(&dir, b"two").unwrap();
        assert_eq!(again, path);
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_base64_is_io_failed_and_writes_nothing() {
        for (gif, png) in [
            ("***", b64(b"png")),
            (b64(b"gif").as_str(), "***".to_string()),
        ] {
            let dir = unique_dir("bad");
            std::fs::create_dir_all(&dir).unwrap();
            let err = prepare(&dir, gif, &png).unwrap_err();
            assert!(matches!(err, NeutronError::IoFailedError(_)), "{err:?}");
            assert!(!dir.join("Spark").exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn prepare_returns_the_path_and_png_bytes() {
        let dir = unique_dir("ok");
        std::fs::create_dir_all(&dir).unwrap();
        let (path, gif_bytes, png) = prepare(&dir, &b64(b"GIF89a"), &b64(b"\x89PNG")).unwrap();
        assert_eq!(gif_bytes, 6);
        assert_eq!(std::fs::read(path).unwrap(), b"GIF89a");
        assert_eq!(png, b"\x89PNG");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
