//! Local image attachments, blob storage validation, and the `neutron-asset`
//! custom URI scheme handler (Wave 2B / Rich Input Phase 1).
//!
//! Blobs live on disk under `<app_data>/blobs/<sha256[0..2]>/<id>.<ext>`,
//! keeping SQLite WAL small and fast. Every write validates:
//! - strict 26-char Crockford Base32 ULIDs (zero path traversal),
//! - allowlisted raster image MIME types (`image/png`, `image/jpeg`,
//!   `image/webp`, `image/gif` — never SVG/HTML),
//! - matching magic bytes, and
//! - a 10 MiB hard payload cap (checked before and after base64 decoding).

use std::fs::{self, File};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::Engine;
use sha2::{Digest, Sha256};

use crate::ports::AttachmentStore;

/// Hard maximum size for a single attachment blob (10 MiB).
pub const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

/// Maximum accepted base64 string length before decoding (10 MiB -> ~13.98 MB).
const MAX_BASE64_LEN: usize = (MAX_ATTACHMENT_BYTES * 4) / 3 + 16;

/// Canonical scheme stored in Markdown note bodies (`![image](neutron-asset://<id>)`).
pub const NEUTRON_ASSET_SCHEME: &str = "neutron-asset://";

/// Validate a 26-char uppercase Crockford Base32 ULID.
pub fn is_valid_ulid(s: &str) -> bool {
    s.len() == 26
        && s.bytes().all(|b| {
            matches!(
                b,
                b'0'..=b'9'
                    | b'A'..=b'H'
                    | b'J'..=b'K'
                    | b'M'..=b'N'
                    | b'P'..=b'T'
                    | b'V'..=b'Z'
            )
        })
        && ulid::Ulid::from_string(s).is_ok()
}

/// Canonical file extension for an allowlisted image MIME type.
pub fn ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        _ => None,
    }
}

/// Allowlisted MIME type for a canonical exported asset file extension.
pub fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// Verify that `bytes` carries the expected magic header for `mime`.
pub fn validate_magic_bytes(mime: &str, bytes: &[u8]) -> Result<(), String> {
    let ok = match mime {
        "image/png" => bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => {
            bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF
        }
        "image/webp" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        "image/gif" => bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a"),
        _ => return Err(format!("unsupported attachment MIME type '{mime}'")),
    };
    if ok {
        Ok(())
    } else {
        Err(format!(
            "attachment payload does not match magic bytes for '{mime}'"
        ))
    }
}

/// Compute lowercase hex SHA-256 over raw blob bytes.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// Validate raw bytes against MIME allowlist, size cap, and magic bytes.
/// Returns the lowercase hex SHA-256 digest.
pub fn validate_raw_bytes(mime: &str, bytes: &[u8]) -> Result<String, String> {
    if ext_for_mime(mime).is_none() {
        return Err(format!("unsupported attachment MIME type '{mime}'"));
    }
    if bytes.is_empty() {
        return Err("attachment payload must not be empty".to_string());
    }
    if bytes.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!(
            "attachment exceeds maximum size ({} > {} bytes)",
            bytes.len(),
            MAX_ATTACHMENT_BYTES
        ));
    }
    validate_magic_bytes(mime, bytes)?;
    Ok(sha256_hex(bytes))
}

/// Decode standard base64 and validate size cap, MIME allowlist, and magic bytes.
/// Returns `(raw_bytes, sha256_hex)`.
pub fn decode_and_validate_base64(
    mime: &str,
    data_base64: &str,
) -> Result<(Vec<u8>, String), String> {
    if ext_for_mime(mime).is_none() {
        return Err(format!("unsupported attachment MIME type '{mime}'"));
    }
    let trimmed = data_base64.trim();
    if trimmed.is_empty() {
        return Err("attachment payload must not be empty".to_string());
    }
    if trimmed.len() > MAX_BASE64_LEN {
        return Err(format!(
            "attachment exceeds maximum size ({MAX_ATTACHMENT_BYTES} bytes)"
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .map_err(|e| format!("invalid base64 attachment payload: {e}"))?;
    let sha256 = validate_raw_bytes(mime, &bytes)?;
    Ok((bytes, sha256))
}

/// Build the canonical relative blob path `<sha256[0..2]>/<id>.<ext>`.
pub fn build_rel_path(sha256: &str, id: &str, mime: &str) -> Result<String, String> {
    if sha256.len() != 64
        || !sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err("invalid sha256 digest".to_string());
    }
    if !is_valid_ulid(id) {
        return Err(format!("invalid attachment id '{id}'"));
    }
    let ext =
        ext_for_mime(mime).ok_or_else(|| format!("unsupported attachment MIME type '{mime}'"))?;
    Ok(format!("{}/{}.{}", &sha256[..2], id, ext))
}

/// Strictly validate `rel_path` (`<2-hex>/<ULID>.<ext>`) and resolve it under
/// `blobs_dir`. Returns `None` on any traversal, unexpected component, or
/// disallowed extension.
pub fn resolve_blob_path(blobs_dir: &Path, rel_path: &str) -> Option<PathBuf> {
    if rel_path.contains('\\') || rel_path.contains('\0') {
        return None;
    }
    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return None;
    }
    let mut parts = rel.components();
    let shard = match parts.next()? {
        Component::Normal(s) => s.to_str()?,
        _ => return None,
    };
    let file = match parts.next()? {
        Component::Normal(s) => s.to_str()?,
        _ => return None,
    };
    if parts.next().is_some() {
        return None;
    }
    if shard.len() != 2
        || !shard
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return None;
    }
    let (id, ext) = file.split_once('.')?;
    if !is_valid_ulid(id) || ext_for_mime(mime_for_ext(ext)?) != Some(ext) {
        return None;
    }
    Some(blobs_dir.join(shard).join(file))
}

/// Atomically persist a blob under `blobs_dir/<rel_path>` (temp + fsync + rename).
pub fn write_blob_atomic(
    blobs_dir: &Path,
    rel_path: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let target = resolve_blob_path(blobs_dir, rel_path)
        .ok_or_else(|| format!("invalid blob rel_path '{rel_path}'"))?;
    let parent = target
        .parent()
        .ok_or_else(|| "blob target has no parent dir".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("cannot create blob dir {}: {e}", parent.display()))?;

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".tmp-{}-{}-{}",
        std::process::id(),
        seq,
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("blob")
    ));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!(
            "cannot write blob temp file {}: {e}",
            tmp.display()
        ));
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("cannot commit blob {}: {e}", target.display()));
    }
    Ok(target)
}

/// Best-effort unlink of a blob file (used after DB transaction commit).
pub fn remove_blob_best_effort(blobs_dir: &Path, rel_path: &str) {
    let Some(path) = resolve_blob_path(blobs_dir, rel_path) else {
        tracing::warn!(
            event = "attachment.blob.remove.invalid_path",
            rel_path = rel_path,
            "refusing to unlink invalid blob rel_path"
        );
        return;
    };
    if let Err(e) = fs::remove_file(&path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(
                event = "attachment.blob.remove.failed",
                path = %path.display(),
                error = %e
            );
        }
    }
}

/// Extract a strictly validated attachment ULID from a custom-protocol request URI.
///
/// Accepts Tauri v2's cross-platform URI shapes:
/// - macOS / Linux WebKit: `neutron-asset://localhost/<ULID>`
/// - Windows WebView2:     `http://neutron-asset.localhost/<ULID>` (or `https://`)
/// - Canonical Markdown:   `neutron-asset://<ULID>`
///
/// Rejects path traversal, extra path segments, percent-encoded separators,
/// query strings, and non-ULID strings.
pub fn extract_asset_id_from_uri(uri: &tauri::http::Uri) -> Option<String> {
    if uri.query().is_some() {
        return None;
    }
    let path = uri.path();
    // Reject any percent-encoding or backslash anywhere in the raw path.
    if path.contains('%') || path.contains('\\') || path.contains("..") {
        return None;
    }
    if path == "/" || path.is_empty() {
        // Direct canonical form: `neutron-asset://<ULID>` (host carries the id).
        // RFC 3986 lowercases hosts, so normalize to uppercase before strict ULID check.
        let host = uri.host()?;
        if host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("neutron-asset.localhost")
        {
            return None;
        }
        let candidate = host.to_ascii_uppercase();
        return is_valid_ulid(&candidate).then_some(candidate);
    }

    // Standard Tauri `convertFileSrc` path form: `/<ULID>`.
    let trimmed = path.strip_prefix('/')?;
    if trimmed.contains('/') {
        return None;
    }
    // Reject mismatched hosts on http/https requests.
    if let Some(host) = uri.host() {
        let allowed_host = host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("neutron-asset.localhost");
        if !allowed_host {
            return None;
        }
    }
    is_valid_ulid(trimmed).then(|| trimmed.to_string())
}

fn plain_response(status: tauri::http::StatusCode, body: &[u8]) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .status(status)
        .header(
            tauri::http::header::CONTENT_TYPE,
            "text/plain; charset=utf-8",
        )
        .header("X-Content-Type-Options", "nosniff")
        .body(body.to_vec())
        .expect("static HTTP response builds")
}

/// Serve a `neutron-asset` URI scheme request strictly by validated ULID.
pub fn serve_asset_request(
    store: &dyn AttachmentStore,
    method: &tauri::http::Method,
    uri: &tauri::http::Uri,
) -> tauri::http::Response<Vec<u8>> {
    let is_head = *method == tauri::http::Method::HEAD;
    if *method != tauri::http::Method::GET && !is_head {
        return plain_response(
            tauri::http::StatusCode::METHOD_NOT_ALLOWED,
            b"method not allowed",
        );
    }
    let Some(id) = extract_asset_id_from_uri(uri) else {
        return plain_response(tauri::http::StatusCode::NOT_FOUND, b"not found");
    };
    let blob = match store.read_attachment_blob(&id) {
        crate::wire::NeutronResult::OkResult { value: Some(b), .. } => b,
        crate::wire::NeutronResult::OkResult { value: None, .. } => {
            return plain_response(tauri::http::StatusCode::NOT_FOUND, b"not found");
        }
        crate::wire::NeutronResult::ErrResult { error, .. } => {
            tracing::warn!(event = "attachment.protocol.read_failed", id = %id, error = ?error);
            return plain_response(tauri::http::StatusCode::NOT_FOUND, b"not found");
        }
    };
    if ext_for_mime(&blob.record.mime).is_none() {
        return plain_response(tauri::http::StatusCode::NOT_FOUND, b"not found");
    }
    let len = blob.bytes.len();
    let body = if is_head { Vec::new() } else { blob.bytes };
    tauri::http::Response::builder()
        .status(tauri::http::StatusCode::OK)
        .header(tauri::http::header::CONTENT_TYPE, blob.record.mime.as_str())
        .header(
            tauri::http::header::CACHE_CONTROL,
            "private, max-age=31536000, immutable",
        )
        .header("X-Content-Type-Options", "nosniff")
        .header(tauri::http::header::CONTENT_LENGTH, len.to_string())
        .body(body)
        .expect("asset HTTP response builds")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fakes::InMemoryNoteRepo;
    use crate::ports::{AttachmentRecord, NoteRecord, NoteRepo};

    /// Minimal valid 1x1 PNG header bytes (sufficient for magic-byte check).
    pub(crate) const SAMPLE_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
    const SAMPLE_JPEG: &[u8] = b"\xFF\xD8\xFF\xE0\x00\x10JFIF";
    const SAMPLE_WEBP: &[u8] = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
    const SAMPLE_GIF: &[u8] = b"GIF89a\x01\x00\x01\x00";

    #[test]
    fn validates_magic_bytes_for_all_allowlisted_mimes_and_rejects_mismatches() {
        for (mime, bytes) in [
            ("image/png", SAMPLE_PNG),
            ("image/jpeg", SAMPLE_JPEG),
            ("image/webp", SAMPLE_WEBP),
            ("image/gif", SAMPLE_GIF),
        ] {
            let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
            let (decoded, sha) = decode_and_validate_base64(mime, &b64).expect(mime);
            assert_eq!(decoded, bytes);
            assert_eq!(sha.len(), 64);
        }

        // Mismatched MIME vs magic bytes must fail.
        let png_b64 = base64::engine::general_purpose::STANDARD.encode(SAMPLE_PNG);
        assert!(decode_and_validate_base64("image/jpeg", &png_b64).is_err());

        // Disallowed MIME types (e.g. SVG) must fail.
        let svg_b64 = base64::engine::general_purpose::STANDARD.encode(b"<svg/>");
        assert!(decode_and_validate_base64("image/svg+xml", &svg_b64).is_err());

        // Empty and corrupt base64 must fail.
        assert!(decode_and_validate_base64("image/png", "").is_err());
        assert!(decode_and_validate_base64("image/png", "!!!not-base64!!!").is_err());

        // Oversized payload must be rejected before/after decoding.
        let huge = vec![b'A'; MAX_BASE64_LEN + 100];
        let huge_str = std::str::from_utf8(&huge).unwrap();
        let err = decode_and_validate_base64("image/png", huge_str).unwrap_err();
        assert!(err.contains("maximum size"), "{err}");
    }

    #[test]
    fn resolve_blob_path_rejects_traversal_and_invalid_segments() {
        let root = Path::new("/tmp/neutron-blobs");
        let valid_id = "01J00000000000000000000001";
        let ok = resolve_blob_path(root, &format!("ab/{valid_id}.png")).expect("valid path");
        assert_eq!(ok, root.join("ab").join(format!("{valid_id}.png")));

        for bad in [
            format!("../{valid_id}.png"),
            format!("ab/../../{valid_id}.png"),
            format!("/etc/{valid_id}.png"),
            format!("ab\\{valid_id}.png"),
            format!("AB/{valid_id}.png"),
            format!("abc/{valid_id}.png"),
            "ab/not-a-ulid.png".to_string(),
            format!("ab/{valid_id}.svg"),
            format!("ab/{valid_id}.png/extra"),
            "".to_string(),
        ] {
            assert!(
                resolve_blob_path(root, &bad).is_none(),
                "expected rejection for '{bad}'"
            );
        }
    }

    #[test]
    fn extract_asset_id_handles_cross_platform_uris_and_blocks_traversal() {
        let id = "01J00000000000000000000001";
        for valid in [
            format!("neutron-asset://localhost/{id}"),
            format!("http://neutron-asset.localhost/{id}"),
            format!("https://neutron-asset.localhost/{id}"),
            format!("neutron-asset://{id}"),
        ] {
            let uri: tauri::http::Uri = valid.parse().expect("valid URI");
            assert_eq!(
                extract_asset_id_from_uri(&uri).as_deref(),
                Some(id),
                "URI: {valid}"
            );
        }

        for bad in [
            "neutron-asset://localhost/../etc/passwd",
            "http://neutron-asset.localhost/%2e%2e/secret",
            "http://neutron-asset.localhost/not-a-ulid",
            "neutron-asset://localhost/01J00000000000000000000001/extra",
            "neutron-asset://localhost/01J00000000000000000000001?x=1",
            "http://evil.example/01J00000000000000000000001",
            "neutron-asset://localhost/",
        ] {
            let uri: tauri::http::Uri = bad.parse().expect("parseable URI");
            assert!(
                extract_asset_id_from_uri(&uri).is_none(),
                "must reject URI: {bad}"
            );
        }
    }

    #[tokio::test]
    async fn serve_asset_request_returns_200_with_headers_and_404_for_unknown_or_deleted() {
        let repo = InMemoryNoteRepo::default();
        let note_id = "01J00000000000000000000010";
        let att_id = "01J00000000000000000000011";
        repo.save(NoteRecord {
            id: note_id.to_string(),
            rev: 1,
            title: "T".into(),
            body: "B".into(),
            tags: vec![],
            meta: serde_json::Map::new(),
            created_at: "2026-10-01T00:00:00.000Z".into(),
            updated_at: "2026-10-01T00:00:00.000Z".into(),
            legacy_id: None,
            content_hash: String::new(),
        })
        .await;
        let sha = validate_raw_bytes("image/png", SAMPLE_PNG).unwrap();
        let rel_path = build_rel_path(&sha, att_id, "image/png").unwrap();
        repo.put_attachment(
            AttachmentRecord {
                id: att_id.to_string(),
                note_id: note_id.to_string(),
                mime: "image/png".to_string(),
                byte_size: SAMPLE_PNG.len() as i64,
                sha256: sha,
                width: Some(1),
                height: Some(1),
                rel_path,
                created_at: "2026-10-01T00:00:00.000Z".to_string(),
            },
            SAMPLE_PNG.to_vec(),
        )
        .await;

        // Windows WebView2 URI form -> 200 OK + strict headers.
        let win_uri: tauri::http::Uri = format!("http://neutron-asset.localhost/{att_id}")
            .parse()
            .unwrap();
        let res = serve_asset_request(&repo, &tauri::http::Method::GET, &win_uri);
        assert_eq!(res.status(), tauri::http::StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(tauri::http::header::CONTENT_TYPE)
                .unwrap(),
            "image/png"
        );
        assert_eq!(
            res.headers()
                .get(tauri::http::header::CACHE_CONTROL)
                .unwrap(),
            "private, max-age=31536000, immutable"
        );
        assert_eq!(
            res.headers().get("X-Content-Type-Options").unwrap(),
            "nosniff"
        );
        assert_eq!(res.body(), SAMPLE_PNG);

        // macOS/Linux WebKit URI form + HEAD -> 200 OK with empty body.
        let mac_uri: tauri::http::Uri = format!("neutron-asset://localhost/{att_id}")
            .parse()
            .unwrap();
        let head = serve_asset_request(&repo, &tauri::http::Method::HEAD, &mac_uri);
        assert_eq!(head.status(), tauri::http::StatusCode::OK);
        assert!(head.body().is_empty());

        // POST -> 405 Method Not Allowed.
        let post = serve_asset_request(&repo, &tauri::http::Method::POST, &win_uri);
        assert_eq!(post.status(), tauri::http::StatusCode::METHOD_NOT_ALLOWED);

        // Unknown ULID -> 404.
        let missing: tauri::http::Uri = "neutron-asset://localhost/01J00000000000000000000099"
            .parse()
            .unwrap();
        assert_eq!(
            serve_asset_request(&repo, &tauri::http::Method::GET, &missing).status(),
            tauri::http::StatusCode::NOT_FOUND
        );

        // Traversal attempt -> 404.
        let evil: tauri::http::Uri = "http://neutron-asset.localhost/../neutron.db"
            .parse()
            .unwrap();
        assert_eq!(
            serve_asset_request(&repo, &tauri::http::Method::GET, &evil).status(),
            tauri::http::StatusCode::NOT_FOUND
        );

        // Soft-deleted note hides its attachments -> 404; restoring brings them back -> 200.
        repo.soft_delete(note_id, "2026-10-02T00:00:00.000Z").await;
        assert_eq!(
            serve_asset_request(&repo, &tauri::http::Method::GET, &win_uri).status(),
            tauri::http::StatusCode::NOT_FOUND
        );
        repo.restore(note_id).await;
        assert_eq!(
            serve_asset_request(&repo, &tauri::http::Method::GET, &win_uri).status(),
            tauri::http::StatusCode::OK
        );
    }
}
