//! Egress-allowlisted HTTP client (task 12, CAP-17; AD-8, AD-15).
//!
//! The single Rust [`HttpClient`] used for **all** outbound traffic. Every
//! request passes two gates before any DNS or connection is attempted:
//!
//! 1. The target URL normalizes to an [`Origin`] (scheme, host, port) with
//!    the `url` crate — case, trailing dots, default ports, IDNA and
//!    userinfo tricks cannot bypass the check.
//! 2. The origin must be in the [`OriginAllowlist`]; anything else returns
//!    [`egress_denied`](EgressDeniedError). Stable's allowlist is the signed
//!    update feed and nothing else.
//!
//! Redirects are disabled (`Policy::none`): a redirect hop to another
//! origin is never followed. reqwest is built on **rustls** — there is
//! deliberately no native-tls, so no OpenSSL system dependency on any target.
//!
//! Logging: method, origin (scheme://host:port — never path/query, which
//! may carry secrets), status and duration only. Headers and bodies are
//! never logged.

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use reqwest::{redirect::Policy, Client, Method};
use serde_json::Value;
use tokio::io::AsyncWriteExt;

use crate::contracts_gen::{
    EgressDeniedError, NeutronError, ProviderAuthError, ProviderRateLimitedError,
    ProviderUnreachableError,
};
use crate::ports::{err_result, ok_result, HttpClient};
use crate::wire::NeutronResult;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IDLE_READ_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_PROGRESS_MIN_BYTES: u64 = 64 * 1024;
const DOWNLOAD_PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(100);

/// Normalized origin: `(scheme, host, port)`. Compared exactly — every
/// field is canonicalized at parse time so `HTTPS://Example.COM.:443/`
/// and `https://example.com/` are the same origin.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Origin {
    /// Lowercase scheme (`https`, or `http` for loopback).
    pub scheme: String,
    /// Lowercase host, IDNA-encoded, no trailing dot.
    pub host: String,
    /// Effective port (explicit, or the scheme's default).
    pub port: u16,
}

impl Origin {
    /// Parse and normalize a URL into an origin. Rejects:
    /// - unparsable URLs,
    /// - non-`https` schemes, except `http` for loopback hosts
    ///   (`localhost`, `127.0.0.1`, `::1` — local test servers),
    /// - URLs with userinfo (`https://user:pass@host/`).
    ///
    /// The returned error is `egress_denied`: from the caller's perspective
    /// a URL that cannot be normalized is not allowlisted.
    pub fn parse(raw_url: &str) -> Result<Self, NeutronError> {
        let denied = |why: &str| {
            NeutronError::EgressDeniedError(EgressDeniedError {
                class: "egress_denied".to_string(),
                url: raw_url.to_string(),
                message: Some(why.to_string()),
            })
        };
        let url = url::Url::parse(raw_url).map_err(|_| denied("unparsable URL"))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(denied("userinfo in URL"));
        }
        let scheme = url.scheme().to_ascii_lowercase();
        let host = url
            .host_str()
            .ok_or_else(|| denied("URL has no host"))?
            .trim_end_matches('.')
            .to_ascii_lowercase();
        let is_loopback =
            host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host == "::1";
        match scheme.as_str() {
            "https" => {}
            "http" if is_loopback => {}
            _ => return Err(denied("only https (or http for loopback) is allowed")),
        }
        let port = url
            .port_or_known_default()
            .ok_or_else(|| denied("unknown scheme port"))?;
        Ok(Origin { scheme, host, port })
    }

    /// `scheme://host:port` — safe to log (no path, query or fragment).
    pub fn display(&self) -> String {
        format!("{}://{}:{}", self.scheme, self.host, self.port)
    }
}

impl std::fmt::Display for Origin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.display())
    }
}

/// The allowlist: the set of origins outbound traffic may reach.
#[derive(Clone, Debug, Default)]
pub struct OriginAllowlist {
    origins: HashSet<Origin>,
}

impl OriginAllowlist {
    /// Add origins to the allowlist.
    pub fn with_extra(mut self, extra: impl IntoIterator<Item = Origin>) -> Self {
        self.origins.extend(extra);
        self
    }

    /// `true` iff `origin` is allowlisted.
    pub fn contains(&self, origin: &Origin) -> bool {
        self.origins.contains(origin)
    }
}

/// The single egress-allowlisted HTTP client.
#[derive(Clone)]
pub struct AllowlistedHttpClient {
    client: Client,
    allowlist: OriginAllowlist,
}

impl AllowlistedHttpClient {
    /// The production client: only the signed update feed is reachable.
    /// Fail-closed: if the feed origin doesn't parse, nothing is
    /// allowlisted and the updater reports `update_failed`.
    pub fn for_update_feed() -> Self {
        let feed = Origin::parse(crate::updater::UPDATE_FEED_ORIGIN).ok();
        Self::with_allowlist(OriginAllowlist::default().with_extra(feed))
    }

    /// Build the client. Proxies and redirects are disabled so env vars
    /// (`HTTP_PROXY`/`HTTPS_PROXY`) and 3xx hops can never steer allowlisted
    /// traffic to another host. Idle read timeout bounds stalled transfers
    /// without killing large downloads by wall-clock duration.
    ///
    /// Certificates are trusted from the bundled Mozilla list and the OS
    /// store: a network that inspects TLS (common at work) signs with a root
    /// only the OS knows, and the bundled list alone failed every update
    /// there. An OS store that can't be read falls back to the bundled list.
    fn with_allowlist(allowlist: OriginAllowlist) -> Self {
        let build = |os_roots: bool| {
            Client::builder()
                .no_proxy()
                .redirect(Policy::none())
                .connect_timeout(CONNECT_TIMEOUT)
                .read_timeout(IDLE_READ_TIMEOUT)
                .user_agent(concat!("Spark/", env!("CARGO_PKG_VERSION")))
                .tls_built_in_native_certs(os_roots)
                .build()
        };
        let client = build(true)
            .or_else(|_| build(false))
            .expect("reqwest client builds");
        AllowlistedHttpClient { client, allowlist }
    }

    /// Shared gating for every request: method parse, origin parse,
    /// allowlist gate (pre-DNS), JSON body.
    fn gated_request(
        &self,
        method: &str,
        url: &str,
        body: Option<&Value>,
    ) -> Result<reqwest::RequestBuilder, NeutronError> {
        let method: Method = match method.parse() {
            Ok(m) => m,
            Err(_) => return Err(egress_denied(url, "unsupported method")),
        };
        let target = Origin::parse(url)?;
        if !self.allowlist.contains(&target) {
            tracing::warn!(
                event = "http.egress_denied",
                origin = %target,
                "outbound request to non-allowlisted origin refused"
            );
            return Err(egress_denied(url, "origin is not allowlisted"));
        }
        let mut req = self.client.request(method, url);
        if let Some(body) = body {
            req = req.json(body);
        }
        Ok(req)
    }
}

/// `e` and every cause under it. reqwest's own message is only "error
/// sending request for url"; why (refused, untrusted certificate, timed out)
/// is further down, and it's what a failed update needs to show.
fn with_causes(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut cause = e.source();
    while let Some(c) = cause {
        out.push_str(": ");
        out.push_str(&c.to_string());
        cause = c.source();
    }
    out
}

fn egress_denied(url: &str, why: impl Into<String>) -> NeutronError {
    NeutronError::EgressDeniedError(EgressDeniedError {
        class: "egress_denied".to_string(),
        url: url.to_string(),
        message: Some(why.into()),
    })
}

/// Parse an integer `Retry-After` header (seconds) into milliseconds,
/// clamping at `i64::MAX` so huge values can never wrap negative.
fn parse_retry_after_ms(header: Option<&reqwest::header::HeaderValue>) -> Option<i64> {
    let secs = header?.to_str().ok()?.trim().parse::<u64>().ok()?;
    let ms = secs.saturating_mul(1000);
    Some(i64::try_from(ms).unwrap_or(i64::MAX))
}

#[async_trait]
impl HttpClient for AllowlistedHttpClient {
    /// Send one outbound request through the egress allowlist. HTTP status
    /// failures keep the wire error classes the update banner already knows
    /// (`provider_auth` / `provider_rate_limited` / `provider_unreachable`,
    /// with an empty provider id).
    async fn request(
        &self,
        method: String,
        url: String,
        body: Option<Value>,
    ) -> NeutronResult<Value> {
        let started = Instant::now();
        let req = match self.gated_request(&method, &url, body.as_ref()) {
            Ok(req) => req.timeout(REQUEST_TIMEOUT),
            Err(e) => return err_result(e),
        };
        let origin_display = Origin::parse(&url).map(|t| t.display()).unwrap_or_default();
        let resp = self
            .client
            .execute(req.build().expect("request builds"))
            .await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let resp = match resp {
            Ok(resp) => resp,
            Err(e) => {
                tracing::warn!(
                    event = "http.transport_failed",
                    method = %method,
                    origin = %origin_display,
                    elapsed_ms = elapsed_ms,
                    "outbound request failed"
                );
                return err_result(crate::ports::io_failed(
                    "http.request",
                    format!("request failed: {}", with_causes(&e)),
                ));
            }
        };
        let status = resp.status();
        tracing::info!(
            event = "http.response",
            method = %method,
            origin = %origin_display,
            status = status.as_u16(),
            elapsed_ms = elapsed_ms,
            "outbound response"
        );
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return err_result(NeutronError::ProviderAuthError(ProviderAuthError {
                class: "provider_auth".to_string(),
                provider_id: String::new(),
                message: Some(format!(
                    "provider rejected credentials (HTTP {})",
                    status.as_u16()
                )),
            }));
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            let retry_after_ms =
                parse_retry_after_ms(resp.headers().get(reqwest::header::RETRY_AFTER));
            return err_result(NeutronError::ProviderRateLimitedError(
                ProviderRateLimitedError {
                    class: "provider_rate_limited".to_string(),
                    provider_id: String::new(),
                    retry_after_ms,
                    message: Some("provider rate limited (HTTP 429)".to_string()),
                },
            ));
        }
        if !status.is_success() {
            return err_result(NeutronError::ProviderUnreachableError(
                ProviderUnreachableError {
                    class: "provider_unreachable".to_string(),
                    provider_id: String::new(),
                    message: Some(format!("provider returned HTTP {}", status.as_u16())),
                },
            ));
        }
        match resp.json::<Value>().await {
            Ok(value) => ok_result(value),
            Err(e) => err_result(NeutronError::ProviderUnreachableError(
                ProviderUnreachableError {
                    class: "provider_unreachable".to_string(),
                    provider_id: String::new(),
                    message: Some(format!("provider returned non-JSON body: {e}")),
                },
            )),
        }
    }

    /// Raw-bytes download through the same egress allowlist (task 17,
    /// CAP-18: update artifacts). Bodies are capped at 256 MiB (a desktop bundle never
    /// legitimately exceeds this, and it bounds a compromised feed). The
    /// cap is enforced while streaming so a hostile server cannot make
    /// us buffer gigabytes before the check runs.
    async fn download_bytes(&self, url: String) -> NeutronResult<Vec<u8>> {
        const MAX_BYTES: usize = 256 * 1024 * 1024;
        let started = Instant::now();
        let req = match self.gated_request("GET", &url, None) {
            Ok(req) => req,
            Err(e) => return err_result(e),
        };
        let origin_display = Origin::parse(&url).map(|t| t.display()).unwrap_or_default();
        let mut resp = match self
            .client
            .execute(req.build().expect("request builds"))
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                tracing::warn!(
                    event = "http.download_transport_failed",
                    origin = %origin_display,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "artifact download failed"
                );
                return err_result(crate::ports::io_failed(
                    "http.download",
                    format!("download failed: {}", with_causes(&e)),
                ));
            }
        };
        let status = resp.status();
        if !status.is_success() {
            return err_result(crate::ports::io_failed(
                "http.download",
                format!("download failed: HTTP {}", status.as_u16()),
            ));
        }
        if resp
            .content_length()
            .is_some_and(|cl| cl > MAX_BYTES as u64)
        {
            return err_result(crate::ports::io_failed(
                "http.download",
                format!("artifact exceeds {} MiB cap", MAX_BYTES / 1024 / 1024),
            ));
        }
        // Stream the body with a running cap: fail fast instead of
        // buffering an unbounded response and checking afterwards.
        let mut total: usize = 0;
        let mut buf: Vec<u8> = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    total = total.saturating_add(chunk.len());
                    if total > MAX_BYTES {
                        return err_result(crate::ports::io_failed(
                            "http.download",
                            format!("artifact exceeds {} MiB cap", MAX_BYTES / 1024 / 1024),
                        ));
                    }
                    buf.extend_from_slice(&chunk);
                }
                Ok(None) => break,
                Err(e) => {
                    return err_result(crate::ports::io_failed(
                        "http.download",
                        format!("download body failed: {}", with_causes(&e)),
                    ))
                }
            }
        }
        tracing::info!(
            event = "http.downloaded",
            origin = %origin_display,
            bytes = buf.len(),
            elapsed_ms = started.elapsed().as_millis() as u64,
            "artifact downloaded"
        );
        ok_result(buf)
    }

    /// Streaming download directly to `dest` with O(1) RAM, strict `max_bytes`
    /// enforcement (removing partial files on overflow or error), and
    /// throttled progress notifications (AUDIT-06 / AUDIT-11).
    async fn download_to_file(
        &self,
        url: String,
        dest: &Path,
        max_bytes: u64,
        on_progress: Option<Arc<dyn Fn(u64, Option<u64>) + Send + Sync>>,
    ) -> NeutronResult<u64> {
        let started = Instant::now();
        let req = match self.gated_request("GET", &url, None) {
            Ok(req) => req,
            Err(e) => return err_result(e),
        };
        let origin_display = Origin::parse(&url).map(|t| t.display()).unwrap_or_default();
        let mut resp = match self
            .client
            .execute(req.build().expect("request builds"))
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                tracing::warn!(
                    event = "http.download_transport_failed",
                    origin = %origin_display,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "streaming file download failed"
                );
                return err_result(crate::ports::io_failed(
                    "http.download_to_file",
                    format!("download failed: {}", with_causes(&e)),
                ));
            }
        };
        let status = resp.status();
        if !status.is_success() {
            return err_result(crate::ports::io_failed(
                "http.download_to_file",
                format!("download failed: HTTP {}", status.as_u16()),
            ));
        }
        let content_length = resp.content_length();
        if content_length.is_some_and(|cl| cl > max_bytes) {
            return err_result(crate::ports::io_failed(
                "http.download_to_file",
                format!("artifact exceeds {max_bytes} byte cap"),
            ));
        }
        if let Some(parent) = dest.parent() {
            if !parent.as_os_str().is_empty() {
                if let Err(e) = tokio::fs::create_dir_all(parent).await {
                    return err_result(crate::ports::io_failed(
                        "http.download_to_file",
                        format!("create destination dir failed: {e}"),
                    ));
                }
            }
        }
        let file = match tokio::fs::File::create(dest).await {
            Ok(f) => f,
            Err(e) => {
                return err_result(crate::ports::io_failed(
                    "http.download_to_file",
                    format!("create destination file failed: {e}"),
                ));
            }
        };
        let mut writer = tokio::io::BufWriter::with_capacity(64 * 1024, file);
        let mut received: u64 = 0;
        let mut last_reported_bytes: u64 = 0;
        let mut last_report_at = Instant::now();
        let mut reported_any = false;

        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let next_total = received.saturating_add(chunk.len() as u64);
                    if next_total > max_bytes {
                        drop(writer);
                        let _ = tokio::fs::remove_file(dest).await;
                        return err_result(crate::ports::io_failed(
                            "http.download_to_file",
                            format!("artifact exceeds {max_bytes} byte cap"),
                        ));
                    }
                    if let Err(e) = writer.write_all(&chunk).await {
                        drop(writer);
                        let _ = tokio::fs::remove_file(dest).await;
                        return err_result(crate::ports::io_failed(
                            "http.download_to_file",
                            format!("write download chunk failed: {e}"),
                        ));
                    }
                    received = next_total;
                    if let Some(cb) = &on_progress {
                        if received.saturating_sub(last_reported_bytes)
                            >= DOWNLOAD_PROGRESS_MIN_BYTES
                            || last_report_at.elapsed() >= DOWNLOAD_PROGRESS_MIN_INTERVAL
                        {
                            cb(received, content_length);
                            last_reported_bytes = received;
                            last_report_at = Instant::now();
                            reported_any = true;
                        }
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    drop(writer);
                    let _ = tokio::fs::remove_file(dest).await;
                    return err_result(crate::ports::io_failed(
                        "http.download_to_file",
                        format!("download body failed: {}", with_causes(&e)),
                    ));
                }
            }
        }

        if let Err(e) = writer.flush().await {
            drop(writer);
            let _ = tokio::fs::remove_file(dest).await;
            return err_result(crate::ports::io_failed(
                "http.download_to_file",
                format!("flush downloaded file failed: {e}"),
            ));
        }
        if let Err(e) = writer.into_inner().sync_all().await {
            let _ = tokio::fs::remove_file(dest).await;
            return err_result(crate::ports::io_failed(
                "http.download_to_file",
                format!("fsync downloaded file failed: {e}"),
            ));
        }

        if let Some(cb) = &on_progress {
            if !reported_any || received != last_reported_bytes {
                cb(received, content_length);
            }
        }

        tracing::info!(
            event = "http.downloaded_to_file",
            origin = %origin_display,
            bytes = received,
            elapsed_ms = started.elapsed().as_millis() as u64,
            "artifact streamed to file"
        );
        ok_result(received)
    }
}

/// Compile-time-adjacent guard for the "one client" invariant (task 12):
/// `reqwest::Client` may only be constructed in this module.
#[cfg(test)]
mod tests {
    use super::*;

    /// A client whose allowlist is exactly `origins`.
    fn client_for(origins: &[&str]) -> AllowlistedHttpClient {
        AllowlistedHttpClient::with_allowlist(
            OriginAllowlist::default()
                .with_extra(origins.iter().map(|o| Origin::parse(o).unwrap())),
        )
    }

    /// A transport failure keeps the reason underneath reqwest's "error sending
    /// request" (a refused connection, an untrusted certificate, a timeout), or
    /// a failed update on someone's machine can't be told apart.
    #[tokio::test]
    async fn a_failed_request_says_why() {
        // Bound, then dropped: nothing listens on this port.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let client = client_for(&[&format!("http://127.0.0.1:{port}")]);
        let url = format!("http://127.0.0.1:{port}/stable.json");
        let why = |error: NeutronError| match error {
            NeutronError::IoFailedError(e) => e.message.unwrap_or_default(),
            other => panic!("expected io_failed, got {other:?}"),
        };
        let NeutronResult::ErrResult { error, .. } =
            client.request("GET".to_string(), url.clone(), None).await
        else {
            panic!("nothing listens there");
        };
        let checked = why(error);
        assert!(checked.contains("os error"), "{checked}");
        let dest = std::env::temp_dir().join(format!("spark-why-{port}"));
        let NeutronResult::ErrResult { error, .. } =
            client.download_to_file(url, &dest, 1024, None).await
        else {
            panic!("nothing listens there");
        };
        let downloaded = why(error);
        assert!(downloaded.contains("os error"), "{downloaded}");
    }

    #[test]
    fn origin_normalization() {
        let a = Origin::parse("https://Example.COM.:443/v1").unwrap();
        let b = Origin::parse("https://example.com/v1/other").unwrap();
        assert_eq!(a, b);
        assert_eq!(a.port, 443);
        // Explicit default port collapses.
        assert_eq!(
            Origin::parse("https://example.com:443/x").unwrap(),
            Origin::parse("https://example.com/x").unwrap()
        );
    }

    #[test]
    fn origin_rejects_userinfo_and_plain_http() {
        assert!(Origin::parse("https://user:pass@example.com/").is_err());
        assert!(Origin::parse("https://user@example.com/").is_err());
        assert!(Origin::parse("http://example.com/").is_err());
        // Loopback http is allowed (local test servers).
        assert!(Origin::parse("http://localhost:11434/v1").is_ok());
        assert!(Origin::parse("http://127.0.0.1:11434/").is_ok());
    }

    #[test]
    fn allowlist_bypass_attempts_fail() {
        let list = OriginAllowlist::default()
            .with_extra([Origin::parse("https://api.example.com/v1").unwrap()]);
        // Punycode lookalike is a different host.
        assert!(!list.contains(&Origin::parse("https://xn--exmple-cua.com/").unwrap()));
        // Subdomain is a different host.
        assert!(!list.contains(&Origin::parse("https://api.example.com.evil.com/").unwrap()));
        // Different port is a different origin.
        assert!(!list.contains(&Origin::parse("https://api.example.com:8443/").unwrap()));
    }

    #[tokio::test]
    async fn non_allowlisted_origin_is_denied_without_connection() {
        let client = client_for(&["https://api.example.com/v1"]);
        // 127.0.0.1:1 is unroutable — if the client attempted a connection
        // the error would be transport-level, not egress_denied.
        let res = client
            .request(
                "GET".to_string(),
                "http://127.0.0.1:1/unreachable".to_string(),
                None,
            )
            .await;
        match res {
            NeutronResult::ErrResult { error, .. } => {
                assert!(
                    matches!(error, NeutronError::EgressDeniedError { .. }),
                    "expected egress_denied, got {error:?}"
                );
            }
            ok => panic!("expected egress_denied, got {ok:?}"),
        }
    }

    #[test]
    fn retry_after_clamps_huge_values_to_i64_max() {
        use reqwest::header::HeaderValue;

        assert_eq!(parse_retry_after_ms(None), None);
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("5"))),
            Some(5_000)
        );
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("0"))),
            Some(0)
        );
        // Huge value that would overflow i64 * 1000 or u64::MAX -> clamps cleanly to i64::MAX.
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("9223372036854776"))),
            Some(i64::MAX)
        );
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("18446744073709551615"))),
            Some(i64::MAX)
        );
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("-10"))),
            None
        );
        assert_eq!(
            parse_retry_after_ms(Some(&HeaderValue::from_static("not-an-int"))),
            None
        );
    }

    #[tokio::test]
    async fn http_429_huge_retry_after_never_wraps_negative() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = vec![0u8; 4096];
            let _ = sock.read(&mut req_buf).await;
            let resp = "HTTP/1.1 429 Too Many Requests\r\nretry-after: 18446744073709551615\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        let client = client_for(&[&format!("http://127.0.0.1:{}", addr.port())]);

        let res = client
            .request(
                "POST".to_string(),
                format!("http://127.0.0.1:{}/v1/chat", addr.port()),
                None,
            )
            .await;
        match res {
            NeutronResult::ErrResult {
                error: NeutronError::ProviderRateLimitedError(e),
                ..
            } => {
                assert_eq!(e.retry_after_ms, Some(i64::MAX));
            }
            other => panic!("expected provider_rate_limited, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn download_to_file_streams_with_progress_and_enforces_cap() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let payload: Vec<u8> = (0..(200 * 1024)).map(|i| (i % 251) as u8).collect();
        let payload_server = payload.clone();
        tokio::spawn(async move {
            // Serve two requests: (1) full 200 KiB with Content-Length,
            // (2) chunked response with no Content-Length exceeding a 64 KiB cap.
            for idx in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = vec![0u8; 4096];
                let _ = sock.read(&mut req_buf).await;
                if idx == 0 {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        payload_server.len()
                    );
                    sock.write_all(header.as_bytes()).await.unwrap();
                    for chunk in payload_server.chunks(16 * 1024) {
                        sock.write_all(chunk).await.unwrap();
                    }
                } else {
                    let header = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n";
                    let _ = sock.write_all(header.as_bytes()).await;
                    let part = vec![b'Z'; 32 * 1024];
                    for _ in 0..4 {
                        let frame = format!("{:x}\r\n", part.len());
                        if sock.write_all(frame.as_bytes()).await.is_err()
                            || sock.write_all(&part).await.is_err()
                            || sock.write_all(b"\r\n").await.is_err()
                        {
                            break;
                        }
                    }
                    let _ = sock.write_all(b"0\r\n\r\n").await;
                }
            }
        });

        let client = client_for(&[&format!("http://127.0.0.1:{}", addr.port())]);

        let dir = std::env::temp_dir().join(format!("neutron-http-dl-test-{}", ulid::Ulid::new()));
        let dest = dir.join("artifact.bin");
        let events = Arc::new(std::sync::Mutex::new(Vec::<(u64, Option<u64>)>::new()));
        let events_cb = events.clone();

        let res = client
            .download_to_file(
                format!("http://127.0.0.1:{}/artifact.bin", addr.port()),
                &dest,
                1024 * 1024,
                Some(Arc::new(move |recv, total| {
                    events_cb.lock().unwrap().push((recv, total));
                })),
            )
            .await;

        match res {
            NeutronResult::OkResult { value, .. } => assert_eq!(value, payload.len() as u64),
            other => panic!("expected Ok download_to_file, got {other:?}"),
        }
        assert_eq!(std::fs::read(&dest).unwrap(), payload);
        {
            let recorded = events.lock().unwrap();
            assert!(!recorded.is_empty(), "progress callback invoked");
            assert_eq!(
                recorded.last().copied(),
                Some((payload.len() as u64, Some(payload.len() as u64)))
            );
            assert!(
                recorded.windows(2).all(|w| w[1].0 >= w[0].0),
                "progress bytes monotonically non-decreasing: {recorded:?}"
            );
        }

        // Second request: chunked 128 KiB exceeds 64 KiB cap -> error + partial file deleted.
        let dest_over = dir.join("over.bin");
        let res_over = client
            .download_to_file(
                format!("http://127.0.0.1:{}/over.bin", addr.port()),
                &dest_over,
                64 * 1024,
                None,
            )
            .await;
        assert!(
            matches!(
                res_over,
                NeutronResult::ErrResult {
                    error: NeutronError::IoFailedError(_),
                    ..
                }
            ),
            "expected io_failed on cap overflow, got {res_over:?}"
        );
        assert!(
            !dest_over.exists(),
            "partial file must be deleted on cap overflow"
        );

        // Non-allowlisted origin is denied without creating `dest`.
        let dest_denied = dir.join("denied.bin");
        let res_denied = client
            .download_to_file(
                "http://127.0.0.1:1/forbidden.bin".to_string(),
                &dest_denied,
                1024,
                None,
            )
            .await;
        assert!(
            matches!(
                res_denied,
                NeutronResult::ErrResult {
                    error: NeutronError::EgressDeniedError { .. },
                    ..
                }
            ),
            "expected egress_denied, got {res_denied:?}"
        );
        assert!(
            !dest_denied.exists(),
            "egress_denied must not create destination file"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stable_reaches_the_update_feed_and_nothing_else() {
        let client = AllowlistedHttpClient::for_update_feed();
        assert!(client
            .gated_request("GET", crate::updater::UPDATE_FEED_ORIGIN, None)
            .is_ok());
        for url in [
            "https://api.github.com/user",
            "https://api.deepseek.com/v1/chat",
        ] {
            assert!(
                matches!(
                    client.gated_request("GET", url, None),
                    Err(NeutronError::EgressDeniedError(_))
                ),
                "{url} must be denied"
            );
        }
    }
}
