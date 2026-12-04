//! "Is a Codeman server answering at this address, and does it want a login?"
//!
//! One `GET <server>/api/status`, five seconds at most, run off the UI thread.
//! The answer is classified into something the connect page can explain. It is
//! asked on a user action, or by one of the This Mac tab's waits (for an
//! install to bring Codeman up, for a server that is starting), which end at
//! the first answer, never as a standing poll: Codeman counts a request without
//! valid credentials against the login rate limit (10 per IP).

use serde::Serialize;
use std::time::Duration;
use url::Url;

pub const TIMEOUT: Duration = Duration::from_secs(5);
pub const MAX_BODY: u64 = 8 * 1024 * 1024;

/// The path the probe asks for, relative to the server's base URL.
const STATUS_PATH: &str = "api/status";

/// rustls' text for `Error::InvalidCertificate`, which is what a handshake
/// with a certificate the OS does not trust fails with. ureq hands it over as
/// an `io::Error` of kind `InvalidData`, so the text is all there is to match
/// without a direct rustls dependency.
const CERT_REJECTED_PREFIX: &str = "invalid peer certificate";

/// std's text for a failed `getaddrinfo`. Its kind is `Uncategorized`, which
/// cannot be matched on stable Rust, so the prefix is the only handle. The
/// prefix is the same on macOS and Linux; only the resolver's reason differs.
const LOOKUP_FAILED_PREFIX: &str = "failed to lookup address information";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ProbeOutcome {
    Ok {
        version: String,
    },
    /// 401 and we sent no credentials.
    NeedsLogin,
    /// 401 although we sent credentials.
    BadCredentials,
    /// 429: too many failed logins from this address. A single-user Codeman
    /// still accepts the right password, so the page needs to know whether
    /// this probe carried one. `retry_after_secs` is the server's
    /// `Retry-After`, when it gave one in seconds.
    #[serde(rename_all = "camelCase")]
    RateLimited {
        sent_credentials: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        retry_after_secs: Option<u64>,
    },
    /// 403 `PASSWORD_CHANGE_REQUIRED`: the credentials are valid, but a
    /// multi-user Codeman wants this account's password changed first. Page
    /// loads are exempt, so the web UI can show its change-password dialog.
    PasswordChangeRequired,
    /// 403 from Codeman's Host guard (a name it does not know, e.g. a custom domain).
    HostNotAllowed,
    /// 3xx. `location` is the target resolved against the probed URL.
    /// `suggested` is a server address to use instead, set only when the
    /// redirect stays on the same host, only moves to https or another port,
    /// and still points at the status API. Never followed: a second request
    /// would carry the credentials to an address the user did not type.
    Redirect {
        location: String,
        suggested: Option<String>,
    },
    /// Something answered, but not Codeman's status API.
    NotCodeman {
        status: u16,
    },
    Refused,
    /// No route to the address: the machine is off or on another network,
    /// or macOS's Local Network privacy setting blocked the app.
    Unreachable,
    /// An http:// probe whose connection was closed without an answer. A
    /// Codeman started with `--https` does exactly that to plain HTTP.
    MaybeHttps,
    Timeout,
    TlsUntrusted {
        detail: String,
    },
    Unresolvable,
    Failed {
        detail: String,
    },
}

impl ProbeOutcome {
    /// The server's version, when it answered as Codeman.
    pub fn version(&self) -> Option<String> {
        match self {
            ProbeOutcome::Ok { version } => Some(version.clone()),
            _ => None,
        }
    }
}

/// Classify an HTTP answer to `<server>/api/status`. `request` is the URL that
/// was asked, `location` and `retry_after` are those response headers.
pub fn classify_response(
    request: &Url,
    status: u16,
    location: Option<&str>,
    retry_after: Option<&str>,
    sent_credentials: bool,
    body: &str,
) -> ProbeOutcome {
    match status {
        200 => {
            let version = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .filter(|v| v["success"] == true)
                .and_then(|v| v["data"]["version"].as_str().map(str::to_string));
            match version {
                Some(version) => ProbeOutcome::Ok { version },
                None => ProbeOutcome::NotCodeman { status },
            }
        }
        300..=399 => {
            // A 3xx without a usable Location (304, a garbled header) is not a
            // redirect anyone can act on.
            match location.and_then(|l| request.join(l.trim()).ok()) {
                Some(target) => ProbeOutcome::Redirect {
                    suggested: suggested_server(request, &target),
                    location: target.into(),
                },
                None => ProbeOutcome::NotCodeman { status },
            }
        }
        401 if sent_credentials => ProbeOutcome::BadCredentials,
        401 => ProbeOutcome::NeedsLogin,
        403 if body.contains("host not allowed") => ProbeOutcome::HostNotAllowed,
        // Codeman only says this after the Basic credentials verified (the
        // probe sends no cookie), so without credentials it is not Codeman's
        // answer to us, and loading the page without them would not help.
        403 if sent_credentials && error_code(body).as_deref() == Some("PASSWORD_CHANGE_REQUIRED") => {
            ProbeOutcome::PasswordChangeRequired
        }
        429 => ProbeOutcome::RateLimited {
            sent_credentials,
            retry_after_secs: retry_after.and_then(|v| v.trim().parse::<u64>().ok()),
        },
        other => ProbeOutcome::NotCodeman { status: other },
    }
}

/// `errorCode` of a Codeman `ApiResponse` error body.
fn error_code(body: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(body).ok()?;
    Some(parsed.get("errorCode")?.as_str()?.to_string())
}

/// The server base URL a redirect points to, when it is the same server
/// moved to https or another port (a reverse proxy upgrading plain HTTP, the
/// usual case). Anything else, such as another host (a login gateway the
/// window could not pass anyway) or a downgrade to http, gets no suggestion.
fn suggested_server(request: &Url, target: &Url) -> Option<String> {
    let upgrade = request.scheme() == "http" && target.scheme() == "https";
    let port_change =
        request.scheme() == target.scheme() && request.port_or_known_default() != target.port_or_known_default();
    if !(upgrade || port_change) || target.host() != request.host() {
        return None;
    }
    if !target.username().is_empty() || target.password().is_some() {
        return None;
    }
    // The redirect must keep pointing at the status API (a proxy may add a
    // base path in front of it); the base is what comes before it.
    if !target.path().ends_with(request.path()) || !request.path().ends_with(STATUS_PATH) {
        return None;
    }
    let base_path = &target.path()[..target.path().len() - STATUS_PATH.len()];
    let mut base = target.clone();
    base.set_path(base_path);
    base.set_query(None);
    base.set_fragment(None);
    Some(base.into())
}

/// Transport failures, reduced to what the connect page explains differently.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    Refused,
    Unreachable,
    ClosedWithoutAnswer,
    Timeout,
    Tls(String),
    Dns,
    Other(String),
}

pub fn classify_transport(err: TransportError) -> ProbeOutcome {
    match err {
        TransportError::Refused => ProbeOutcome::Refused,
        TransportError::Unreachable => ProbeOutcome::Unreachable,
        TransportError::ClosedWithoutAnswer => ProbeOutcome::MaybeHttps,
        TransportError::Timeout => ProbeOutcome::Timeout,
        TransportError::Tls(detail) => ProbeOutcome::TlsUntrusted { detail },
        TransportError::Dns => ProbeOutcome::Unresolvable,
        TransportError::Other(detail) => ProbeOutcome::Failed { detail },
    }
}

/// `plain_http`: the probe went to an http:// URL. Only there does a closed
/// connection hint at an https-only server; over https the same close is a
/// failed handshake with nothing more to say about it.
fn transport_error(err: &ureq::Error, plain_http: bool) -> TransportError {
    use std::io::ErrorKind;
    match err {
        ureq::Error::Timeout(_) => TransportError::Timeout,
        ureq::Error::HostNotFound => TransportError::Dns,
        ureq::Error::ConnectionFailed => TransportError::Refused,
        // ureq passes both a rejected certificate (rustls wraps it as
        // InvalidData during the handshake) and a failed name lookup (std's
        // own error) through as plain io errors, so they are told apart here
        // before the kinds below swallow them.
        ureq::Error::Io(e) if e.kind() == ErrorKind::InvalidData && e.to_string().starts_with(CERT_REJECTED_PREFIX) => {
            TransportError::Tls(e.to_string())
        }
        ureq::Error::Io(e) if e.raw_os_error().is_none() && e.to_string().starts_with(LOOKUP_FAILED_PREFIX) => {
            TransportError::Dns
        }
        ureq::Error::Io(e) => match e.kind() {
            ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset | ErrorKind::AddrNotAvailable => {
                TransportError::Refused
            }
            ErrorKind::HostUnreachable | ErrorKind::NetworkUnreachable => TransportError::Unreachable,
            ErrorKind::UnexpectedEof if plain_http => TransportError::ClosedWithoutAnswer,
            ErrorKind::TimedOut | ErrorKind::WouldBlock => TransportError::Timeout,
            _ => TransportError::Other(e.to_string()),
        },
        // ureq's own rustls errors come from setting up the TLS client (the
        // handshake's arrive as Io above); only a certificate rejection is
        // "untrusted", anything else is reported as it is.
        ureq::Error::Rustls(e) if e.to_string().starts_with(CERT_REJECTED_PREFIX) => TransportError::Tls(e.to_string()),
        other => TransportError::Other(other.to_string()),
    }
}

/// Ask the server. Blocking: call it from a worker thread.
pub fn probe(server: &Url, authorization: Option<&str>) -> ProbeOutcome {
    probe_within(server, authorization, TIMEOUT)
}

/// The app's one way of asking a server something: the OS's certificate trust,
/// a bound on the whole exchange, and status codes as answers.
pub fn agent(timeout: Duration) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        // Never follow: a 3xx comes back as an answer and is explained.
        .max_redirects(0)
        .tls_config(tls)
        .user_agent(concat!("CodemanDesktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

/// `probe` with the time the whole exchange may take.
pub fn probe_within(server: &Url, authorization: Option<&str>, timeout: Duration) -> ProbeOutcome {
    let status_url = match server.join(STATUS_PATH) {
        Ok(u) => u,
        Err(e) => return ProbeOutcome::Failed { detail: e.to_string() },
    };
    let mut req = agent(timeout)
        .get(status_url.as_str())
        .header("Accept", "application/json");
    if let Some(auth) = authorization {
        req = req.header("Authorization", auth);
    }
    match req.call() {
        Ok(mut resp) => {
            let status = resp.status().as_u16();
            let header = |name: &str| {
                resp.headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            };
            let location = header("location");
            let retry_after = header("retry-after");
            let body = match resp.body_mut().with_config().limit(MAX_BODY).read_to_string() {
                Ok(body) => body,
                // The answer began but did not finish in time. Where the body
                // decides what answered (200, 403), that is a timeout, not
                // "something else answers here".
                Err(e) if matches!(status, 200 | 403) && transport_error(&e, false) == TransportError::Timeout => {
                    return ProbeOutcome::Timeout;
                }
                Err(_) => String::new(),
            };
            classify_response(
                &status_url,
                status,
                location.as_deref(),
                retry_after.as_deref(),
                authorization.is_some(),
                &body,
            )
        }
        Err(e) => classify_transport(transport_error(&e, status_url.scheme() == "http")),
    }
}
