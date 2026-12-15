//! `companion.copy_gif`: put Mur's GIF on the clipboard.
//!
//! The GIF goes on as a file, so chat apps, Explorer and Finder paste the
//! animation, with a PNG still beside it for apps that only take images.
//! Windows uses `CF_HDROP` and `PNG`; macOS puts one pasteboard item with the
//! file URL, the GIF's bytes and the PNG. The GIF is written to
//! `<temp>/Spark/Mur.gif`; one stable name, overwritten each time.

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

/// Decode both fields and write the GIF; returns its path, the GIF bytes and
/// the PNG bytes. Nothing is written unless both fields decode.
fn prepare(
    dir: &Path,
    gif_base64: &str,
    png_base64: &str,
) -> Result<(PathBuf, Vec<u8>, Vec<u8>), NeutronError> {
    let decode = |what: &str, s: &str| {
        STANDARD
            .decode(s)
            .map_err(|_| io_failed(OP, format!("The {what} was not valid base64.")))
    };
    let gif = decode("GIF", gif_base64)?;
    let png = decode("PNG", png_base64)?;
    let path = write_gif(dir, &gif)
        .map_err(|e| io_failed(OP, format!("Could not save the GIF to copy it: {e}")))?;
    Ok((path, gif, png))
}

/// Copy the GIF (as a file) and the PNG (as an image) to the clipboard.
/// `owner` is the invoking window's HWND on Windows, where `SetClipboardData`
/// fails when the clipboard has no owner window; macOS ignores it.
pub fn copy_gif(owner: isize, gif_base64: &str, png_base64: &str) -> Result<(), NeutronError> {
    let (path, gif, png) = prepare(&std::env::temp_dir(), gif_base64, png_base64)
        .inspect_err(|e| tracing::warn!(event = "companion.gif_copy_failed", error = ?e))?;
    let gif_bytes = gif.len();
    match set_clipboard(owner, &path, &gif, &png) {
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

#[cfg(not(any(windows, target_os = "macos")))]
fn set_clipboard(_owner: isize, _path: &Path, _gif: &[u8], _png: &[u8]) -> Result<(), String> {
    Err("Copy GIF works on Windows and macOS.".to_string())
}

/// One pasteboard item, richest type first: the file (Finder, Slack, Discord
/// and Mail attach the animated GIF), the GIF's bytes (apps that paste image
/// data), then the PNG still (apps that take neither).
#[cfg(target_os = "macos")]
fn set_clipboard(_owner: isize, path: &Path, gif: &[u8], png: &[u8]) -> Result<(), String> {
    use objc2_app_kit::{
        NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL, NSPasteboardTypePNG,
        NSPasteboardWriting,
    };
    use tauri_nspanel::objc2::rc::Retained;
    use tauri_nspanel::objc2::runtime::ProtocolObject;
    use tauri_nspanel::objc2_foundation::{NSArray, NSData, NSString, NSURL};
    const FAILED: &str = "Could not put the GIF on the clipboard.";

    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()))
        .absoluteString()
        .ok_or(FAILED)?;
    // SAFETY: AppKit's pasteboard type constants, valid for the process' life.
    let (file_url, png_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypePNG) };
    let item = NSPasteboardItem::new();
    let filled = item.setString_forType(&url, file_url)
        && item.setData_forType(&NSData::with_bytes(gif), &NSString::from_str(GIF_UTI))
        && item.setData_forType(&NSData::with_bytes(png), png_type);
    if !filled {
        return Err(FAILED.to_string());
    }
    let item: Retained<ProtocolObject<dyn NSPasteboardWriting>> =
        ProtocolObject::from_retained(item);
    let pasteboard = NSPasteboard::generalPasteboard();
    pasteboard.clearContents();
    if pasteboard.writeObjects(&NSArray::from_retained_slice(&[item])) {
        Ok(())
    } else {
        Err(FAILED.to_string())
    }
}

/// The GIF's type on the macOS pasteboard.
#[cfg(target_os = "macos")]
const GIF_UTI: &str = "com.compuserve.gif";

#[cfg(windows)]
fn set_clipboard(owner: isize, path: &Path, _gif: &[u8], png: &[u8]) -> Result<(), String> {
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
            put(u32::from(CF_HDROP), &drop_files_bytes(path)).and_then(|()| put(png_format, png))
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
        let (path, gif, png) = prepare(&dir, &b64(b"GIF89a"), &b64(b"\x89PNG")).unwrap();
        assert_eq!(gif, b"GIF89a");
        assert_eq!(std::fs::read(path).unwrap(), b"GIF89a");
        assert_eq!(png, b"\x89PNG");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Runs on the macOS CI runner. It overwrites the clipboard, as Share does.
    #[cfg(target_os = "macos")]
    #[test]
    fn mac_pasteboard_holds_the_file_the_gif_and_the_png() {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG};
        use tauri_nspanel::objc2_foundation::NSString;

        let dir = unique_dir("mac");
        std::fs::create_dir_all(&dir).unwrap();
        let path = write_gif(&dir, b"GIF89a").unwrap();
        set_clipboard(0, &path, b"GIF89a", b"\x89PNG").unwrap();

        let pasteboard = NSPasteboard::generalPasteboard();
        let (file_url, png_type) = unsafe { (NSPasteboardTypeFileURL, NSPasteboardTypePNG) };
        let url = pasteboard.stringForType(file_url).unwrap().to_string();
        assert!(url.starts_with("file://"), "{url}");
        assert!(url.ends_with("/Spark/Mur.gif"), "{url}");
        let gif = pasteboard
            .dataForType(&NSString::from_str(GIF_UTI))
            .unwrap();
        assert_eq!(gif.to_vec(), b"GIF89a");
        assert_eq!(
            pasteboard.dataForType(png_type).unwrap().to_vec(),
            b"\x89PNG"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
