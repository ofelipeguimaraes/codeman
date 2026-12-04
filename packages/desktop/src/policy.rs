//! Every decision the window makes about URLs and messages, as pure functions.
//!
//! Nothing here touches the UI, the network or the disk, so the whole module is
//! unit-tested on its own. That matters more than usual here: the frames inside
//! the window can show content Codeman did not write (a rendered HTML file, a
//! proxied dashboard), and these functions are what keeps that content from
//! steering the app.

use std::net::Ipv4Addr;
use std::time::Instant;

use base64::Engine as _;
use serde::Deserialize;
use url::{Host, Position, Url};

/// The custom scheme the bundled connect page is served from.
pub const APP_SCHEME: &str = "codemanapp";
/// The connect page itself (wry serves custom schemes as `<scheme>://localhost/`).
pub const CONNECT_PAGE: &str = "codemanapp://localhost/index.html";

/// Caps on what a page may hand the native side.
pub const MAX_URL_LEN: usize = 4096;
pub const MAX_FIELD_LEN: usize = 1024;
const MAX_MESSAGE_LEN: usize = 16 * 1024;

/// Where the main window is in reaching a server. The gates below take it
/// instead of "is a server set", because what may talk to the native side
/// changes when a server page COMMITS, not when the user picks a server: until
/// the load commits, the connect page is still the live document, and it has
/// to stay usable if the load never arrives.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// The connect page shows and no server is chosen.
    Connect,
    /// The server's URL was handed to the main web view but has not committed
    /// yet; the connect page is still the live document.
    Loading(Url),
    /// A server page committed in the main window.
    Loaded(Url),
}

impl Phase {
    /// The chosen server, loading or loaded.
    pub fn server(&self) -> Option<&Url> {
        match self {
            Phase::Connect => None,
            Phase::Loading(url) | Phase::Loaded(url) => Some(url),
        }
    }

    /// The server whose page is the main window's document.
    pub fn loaded(&self) -> Option<&Url> {
        match self {
            Phase::Loaded(url) => Some(url),
            _ => None,
        }
    }

    /// Whether the connect page is still the main window's document.
    pub fn connect_page_live(&self) -> bool {
        matches!(self, Phase::Connect | Phase::Loading(_))
    }
}

/// The phase a commit of `committed` in the main window moves to: Loaded once
/// a page from the server that is loading is the document.
pub fn loaded_on_commit(phase: &Phase, committed: &str) -> Option<Phase> {
    let Phase::Loading(server) = phase else {
        return None;
    };
    let url = Url::parse(committed).ok()?;
    same_origin(&url, server).then(|| Phase::Loaded(server.clone()))
}

/// Turn what the user typed into a server URL: scheme added when missing,
/// query and fragment dropped, and the path ending in `/` so `api/status`
/// joins below a base path. The scheme is `https` for a tailnet `.ts.net`
/// name on its own, which is `tailscale serve`, and `http` otherwise. A
/// `.ts.net` name with a port is Codeman's own listener, which speaks plain
/// http: guessing https there ended in a TLS error with no way forward, while
/// the other mistake (http to an https port) gets a button for the https
/// address (ProbeOutcome::MaybeHttps).
pub fn normalize_server_url(input: &str) -> Result<Url, String> {
    let s = input.trim();
    if s.is_empty() {
        return Err("Enter the address of your Codeman server.".into());
    }
    if s.len() > MAX_URL_LEN {
        return Err("That address is too long.".into());
    }
    let with_scheme = if s.contains("://") {
        s.to_string()
    } else {
        let (host, rest) = s.split_at(s.find(['/', ':']).unwrap_or(s.len()));
        let scheme = if host.to_ascii_lowercase().ends_with(".ts.net") && !rest.starts_with(':') {
            "https"
        } else {
            "http"
        };
        format!("{scheme}://{s}")
    };
    let mut url = Url::parse(&with_scheme).map_err(|e| format!("That address is not valid ({e})."))?;
    match url.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Use an http:// or https:// address, not {other}://.")),
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err("That address has no host name.".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Put the username and password in their own fields, not in the address.".into());
    }
    url.set_query(None);
    url.set_fragment(None);
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    Ok(url)
}

/// Same scheme, host and port (the browser's notion of an origin).
pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port_or_known_default() == b.port_or_known_default()
}

/// Whether `url` lies below the server's base path on the server's origin. The
/// Basic `Authorization` header goes only to such URLs, so another app sharing
/// the origin (`/grafana/` next to `/codeman/`) never receives the password.
/// `server.path()` always ends in `/` (normalize_server_url), so `/codemanx/`
/// is not below `/codeman/`. The part below the base is decoded once, as
/// is_popout_target does, and may hold no `.` or `..` segment: the url crate
/// resolves a literal `..`, but `..%2Fgrafana/` reaches a proxy that decodes
/// before it routes as a way out of the base. A path that does not decode is
/// not below it either (fail closed).
pub fn within_base(url: &Url, server: &Url) -> bool {
    same_origin(url, server)
        && below_base_decoded(url, server)
            .is_some_and(|rest| !rest.split(['/', '\\']).any(|segment| segment == "." || segment == ".."))
}

/// A server on this machine: `localhost`, `127.0.0.0/8` or `::1`.
pub fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Whether the app may offer to start Codeman for this address: plain HTTP to
/// `localhost` or `127.0.0.1`. `codeman web -d` binds 127.0.0.1 (start_args
/// passes no `--host`, because Codeman's hooks call the server at 127.0.0.1),
/// so for another loopback address (`::1`, `127.0.0.2`) the start would
/// succeed and the window still could not reach it. An `https://` loopback
/// server would carry Codeman's self-signed certificate, which the web view
/// refuses, so starting one would only lead to a second failure.
pub fn can_start_locally(url: &Url) -> bool {
    url.scheme() == "http"
        && is_loopback(url)
        && match url.host() {
            Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
            Some(Host::Ipv4(ip)) => ip == Ipv4Addr::LOCALHOST,
            _ => false,
        }
}

/// The `codeman web` arguments that start a server answering at `url`.
pub fn start_args(url: &Url) -> Vec<String> {
    let port = url.port_or_known_default().unwrap_or(80);
    let mut args = vec![
        "web".to_string(),
        "-d".to_string(),
        "--port".to_string(),
        port.to_string(),
    ];
    let path = url.path().trim_end_matches('/');
    if !path.is_empty() {
        args.push("--base-url".into());
        args.push(path.to_string());
    }
    args
}

/// Whether a frame runs Codeman's own app shell, the only page allowed to use
/// `window.CodemanHost`: the dashboard (the base path itself or `index.html`)
/// and a session pop-out (`session/<id>`). An allowlist, so rendered HTML
/// files (`html-view/`), proxied dashboards (`webview/`) and any route Codeman
/// adds later stay out. The raw path must hold no `%` at all: the server routes
/// the DECODED path while this compares the raw one, so `/%68tml-view/`
/// reaches the html-view route while reading as some other path here.
pub fn trusted_frame(frame: &Url, server: &Url) -> bool {
    if !same_origin(frame, server) || frame.path().contains('%') {
        return false;
    }
    match frame.path().strip_prefix(server.path()) {
        Some("" | "index.html") => true,
        Some(rest) => rest
            .strip_prefix("session/")
            .is_some_and(|id| !id.is_empty() && !id.contains('/')),
        None => false,
    }
}

/// Whether a same-origin URL is one of the pages Codeman's frontend opens in a
/// window of its own, and so may become an app window: a session pop-out
/// (`session/<id>`), a rendered HTML file (`html-view/...`, served with a
/// sandbox CSP), a detached file preview or attachment (`api/sessions/<id>/`
/// `file-raw`, `file-preview`, `attachments/<id>/raw|preview`,
/// `folders/<id>/files/...`, and the path picker's `api/filesystem/preview`)
/// and a download (`api/download`). A script's `window.open` gets only the
/// last two kinds (new_window, Via::Script).
///
/// Everything else on the origin is refused, a proxied dashboard under
/// `webview/` above all. A browser keeps the opener frame's sandbox on a popup;
/// a fresh web view does not, so a dashboard opened here would run top-level as
/// Codeman's origin, cookie and all. The server's router matches the decoded
/// path, so the part below the base is decoded once, and anything a second
/// decoding or a path normalizer could still turn into another route (a `%`
/// left over, `.` or `..` segments, a backslash, NUL, userinfo) fails closed.
pub fn is_popout_target(url: &Url, server: &Url) -> bool {
    popout_kind(url, server).is_some()
}

/// The session id of a session pop-out (`session/<id>`), or None for any other
/// URL, a pop-out target of another kind included. Read through
/// is_popout_target's own classification, so it is Some exactly when that
/// accepts the URL as a session page. The id is decoded once, the form the
/// server's router hands the session route: `session/a%62c` and
/// `%73ession/abc` both give `abc`. Codeman opens pop-outs as
/// `session/<encodeURIComponent(id)>`, so this is the id its dashboard knows.
pub fn session_id_of(url: &Url, server: &Url) -> Option<String> {
    match popout_kind(url, server)? {
        Popout::Session(id) => Some(id),
        Popout::HtmlView | Popout::File => None,
    }
}

/// The kinds of page is_popout_target accepts. new_window tells them apart
/// by who asked (Via), session_id_of reads the session id.
#[derive(Debug, PartialEq, Eq)]
enum Popout {
    /// `session/<id>`, the id decoded once.
    Session(String),
    /// `html-view/...`: a rendered HTML file.
    HtmlView,
    /// A detached file preview, an attachment, a file in a granted folder,
    /// the path picker's preview, or a download (`api/download`).
    File,
}

/// is_popout_target, saying which kind of page it found.
fn popout_kind(url: &Url, server: &Url) -> Option<Popout> {
    if !same_origin(url, server) || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let rest = below_base_decoded(url, server)?;
    if rest.contains(['%', '\\', '\0']) {
        return None;
    }
    let segments: Vec<&str> = rest.split('/').collect();
    if segments.iter().any(|s| *s == "." || *s == "..") {
        return None;
    }
    if let Some(tail) = rest.strip_prefix("html-view/") {
        return (!tail.is_empty()).then_some(Popout::HtmlView);
    }
    match segments.as_slice() {
        ["session", id] if !id.is_empty() => Some(Popout::Session((*id).to_string())),
        ["api", "download"] | ["api", "filesystem", "preview"] => Some(Popout::File),
        ["api", "sessions", id, "file-raw" | "file-preview"] if !id.is_empty() => Some(Popout::File),
        ["api", "sessions", id, "attachments", attachment, "raw" | "preview"]
            if !id.is_empty() && !attachment.is_empty() =>
        {
            Some(Popout::File)
        }
        ["api", "sessions", id, "folders", folder, "files", name, "raw" | "preview"]
            if !id.is_empty() && !folder.is_empty() && !name.is_empty() =>
        {
            Some(Popout::File)
        }
        _ => None,
    }
}

/// The part of `url`'s path below the server's base path, percent-decoded once
/// (the way the server's router sees it). None when the raw path is not below
/// the base, or does not decode. The base is matched on the RAW path, as the
/// server's own base-path strip does, so `/%63odeman/` is not below `/codeman/`.
fn below_base_decoded(url: &Url, server: &Url) -> Option<String> {
    percent_decode_once(url.path().strip_prefix(server.path())?)
}

/// Whether a Basic challenge whose 401 came from `failed` (the failure
/// response's URL) is Codeman's own login, the only one the app answers with
/// the saved password and the only one whose refusal sends the user back to
/// the connect screen. It has to lie below the base path on the server's
/// origin (within_base), which keeps another app on the same origin from ever
/// seeing the password, and it must not be on one of the two routes where a
/// 401 says nothing about the saved login:
///
/// - `webview/` relays a proxied dashboard's status and headers,
///   `WWW-Authenticate` included, so a Basic-protected dashboard would
///   otherwise be answered with Codeman's login and, when it refuses that,
///   read as Codeman refusing it.
/// - `html-view/` serves an agent-written page that runs in an opaque origin
///   with its capability as its only credential, so a 401 there is a dead
///   capability, never a reason to send the password.
///
/// The part below the base is decoded once with the decoder is_popout_target
/// uses, as the server's router sees it, so `%77ebview/` counts as `webview/`;
/// a path that does not decode is not ours (fail closed: WebKit's default
/// handling, never the password). What this cannot see: a dashboard asset
/// requested by a ROOT-ABSOLUTE URL (`fetch('/api/data')`), which Codeman
/// relays to the dashboard by its `Referer`, carries no `webview/` in its path,
/// so its 401 reads as in scope here.
pub fn challenge_in_scope(failed: &Url, server: &Url) -> bool {
    if !within_base(failed, server) {
        return false;
    }
    below_base_decoded(failed, server)
        .is_some_and(|rest| !rest.starts_with("webview/") && !rest.starts_with("html-view/"))
}

/// Decode `%XX` escapes once. None for a `%` that starts no escape, or for
/// bytes that are not UTF-8 (fail closed: no Codeman route needs either).
fn percent_decode_once(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex_value(*bytes.get(i + 1)?)?;
            let lo = hex_value(*bytes.get(i + 2)?)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn hex_value(b: u8) -> Option<u8> {
    (b as char).to_digit(16).map(|d| d as u8)
}

/// `url` as a string NSURL accepts on every macOS the app supports. Before
/// macOS 14, `URLWithString:` parses by the old RFCs and returns nil for
/// characters the WHATWG serializer leaves raw (`| ^ [ ]` in a path, `{ }` and
/// more in a query), and wry unwraps that nil, which aborts the app. Those are
/// percent-encoded in the path, query and fragment only, never in the scheme,
/// host or port (an IPv6 literal keeps its brackets). Existing `%XX` escapes
/// stay as they are, and a `%` that starts none becomes `%25`. The first `#`
/// starts the fragment; a second one becomes `%23`.
pub fn webkit_safe_url(url: &Url) -> String {
    let head = &url[..Position::BeforePath];
    let tail = &url[Position::BeforePath..];
    let bytes = tail.as_bytes();
    let mut out = String::with_capacity(url.as_str().len() + 16);
    out.push_str(head);
    let mut in_fragment = false;
    for (i, c) in tail.char_indices() {
        let encode = match c {
            '#' if !in_fragment => {
                in_fragment = true;
                false
            }
            '%' => !(bytes.len() > i + 2 && bytes[i + 1].is_ascii_hexdigit() && bytes[i + 2].is_ascii_hexdigit()),
            ' ' | '"' | '<' | '>' | '\\' | '^' | '`' | '{' | '|' | '}' | '[' | ']' | '#' => true,
            _ => false,
        };
        if encode {
            // Every character in the set above is ASCII.
            let b = c as u8;
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push('%');
            out.push(HEX[usize::from(b >> 4)] as char);
            out.push(HEX[usize::from(b & 0x0f)] as char);
        } else {
            out.push(c);
        }
    }
    out
}

/// How often the app hands a page to the default browser without the user
/// asking each time: a burst of 3, then one a second. macOS lets a page call
/// `window.open` without a click, so without a budget one script could fill
/// the browser with tabs. Openings over budget are dropped, never queued.
/// main.rs keeps a separate one of these for the app windows a script opens
/// (new_window with Via::Script), so a frame looping `window.open` on a file
/// route cannot stack windows either, and cannot use up this budget, which the
/// user's own link clicks draw on.
#[derive(Debug, Clone)]
pub struct OpenBudget {
    tokens: f64,
    last: Option<Instant>,
}

const OPEN_BURST: f64 = 3.0;
const OPEN_REFILL_PER_SEC: f64 = 1.0;

impl OpenBudget {
    pub fn new() -> Self {
        OpenBudget {
            tokens: OPEN_BURST,
            last: None,
        }
    }

    /// Spend one opening at `now` if the budget has one. The caller passes the
    /// clock, so this stays pure; a `now` earlier than the last call refills
    /// nothing.
    pub fn allow(&mut self, now: Instant) -> bool {
        if let Some(last) = self.last {
            let elapsed = now.saturating_duration_since(last).as_secs_f64();
            self.tokens = (self.tokens + elapsed * OPEN_REFILL_PER_SEC).min(OPEN_BURST);
        }
        if self.last.is_none_or(|last| now > last) {
            self.last = Some(now);
        }
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
}

impl Default for OpenBudget {
    fn default() -> Self {
        Self::new()
    }
}

/// What a window does once its web content process has ended: a crash, or the
/// system taking the process back under memory pressure. The window is blank
/// from then on, since nothing reloads it by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovery {
    /// Load the window's page again.
    Reload,
    /// Show the connect page: with the reason, when a server page was given up.
    ConnectPage { gave_up: bool },
    /// Close the pop-out.
    Close,
    /// Leave the window as it is.
    Nothing,
}

/// How a window recovers from the end of its web content process. `on_server`:
/// a server page is the main window's document (pop-outs only exist then).
/// `again`: the same window lost its process a moment ago already, so its page
/// cannot stay up and loading it once more would only repeat that.
pub fn recovery(is_main: bool, on_server: bool, again: bool) -> Recovery {
    match (is_main, on_server, again) {
        (_, true, false) => Recovery::Reload,
        (true, true, true) => Recovery::ConnectPage { gave_up: true },
        // The connect page itself, or a server load that had not committed.
        (true, false, false) => Recovery::ConnectPage { gave_up: false },
        (true, false, true) => Recovery::Nothing,
        (false, _, true) => Recovery::Close,
        // A pop-out with no server page behind it is on its way out anyway.
        (false, false, false) => Recovery::Nothing,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Navigation {
    Allow,
    Block,
}

/// Whether a navigation may proceed. The handler sees every frame's
/// navigations (wry does not say which frame), so this has to be safe for an
/// iframe too: anything off the server's origin is blocked, never opened in
/// the browser, or a page full of external iframes would spray browser tabs.
/// Real link clicks to other sites are routed out by the main-frame click
/// handler in the host shim instead.
///
/// The server's origin is allowed from the moment its load starts (the load
/// itself is such a navigation). The connect page is allowed until a server
/// page commits, so the app can abandon a load that never arrives and show the
/// connect page again; once a server page is the document, nothing on it can
/// pull the connect page into a frame.
pub fn navigation(target: &str, phase: &Phase) -> Navigation {
    let Ok(url) = Url::parse(target) else {
        return Navigation::Block;
    };
    match url.scheme() {
        "about" | "blob" | "data" => Navigation::Allow,
        s if s == APP_SCHEME => {
            if phase.connect_page_live() {
                Navigation::Allow
            } else {
                Navigation::Block
            }
        }
        "http" | "https" => match phase.server() {
            Some(srv) if same_origin(&url, srv) => Navigation::Allow,
            _ => Navigation::Block,
        },
        _ => Navigation::Block,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum NewWindow {
    /// One of Codeman's own pop-out pages that this path may open (see
    /// new_window): a full app window with every handler attached.
    AppWindow(Url),
    /// Another site: the default browser.
    External(Url),
    /// `window.open` returns null. Covers `window.open('')`/`about:blank`: the
    /// window WebKit would build for those carries none of the app's handlers,
    /// so a sandboxed frame could point it anywhere.
    Deny,
}

/// Who asked for a new window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    /// `window.open` or a `target=_blank` link, which WebKit hands the
    /// new-window handler from ANY frame without saying which: a rendered HTML
    /// file or a proxied dashboard can ask this way as easily as the dashboard.
    Script,
    /// `CodemanHost.openWindow`, which parse_ipc accepts only from a frame
    /// running Codeman's own app shell (trusted_frame).
    Host,
}

/// What to do with a request for a new window. Only a committed server page
/// opens anything (the connect page uses IPC for its links). Another origin
/// goes to the default browser. On the server's origin only pop-out targets
/// become app windows, and which ones depends on who asked:
///
/// - Via::Host: every pop-out target (is_popout_target).
/// - Via::Script: only the file and download routes, the pages Codeman itself
///   opens with `window.open`. Codeman opens session pop-outs and rendered
///   HTML files through `CodemanHost.openWindow` when it runs in the app, so a
///   script asking for `session/<id>` or `html-view/` is some other frame, and
///   gets nothing: a rendered HTML file could otherwise open copies of itself
///   as top-level windows, each passing for one of the app's own.
///
/// Every other same-origin URL is denied, never sent to the browser, where a
/// top-level `webview/<cap>/` load would escape the iframe sandbox just the
/// same.
pub fn new_window(target: &str, phase: &Phase, via: Via) -> NewWindow {
    if target.len() > MAX_URL_LEN {
        return NewWindow::Deny;
    }
    let Some(url) = external_url(target) else {
        return NewWindow::Deny;
    };
    let Some(srv) = phase.loaded() else {
        return NewWindow::Deny;
    };
    if !same_origin(&url, srv) {
        return NewWindow::External(url);
    }
    match (popout_kind(&url, srv), via) {
        (Some(Popout::File), _) | (Some(_), Via::Host) => NewWindow::AppWindow(url),
        _ => NewWindow::Deny,
    }
}

/// `Authorization` header value for HTTP Basic auth.
pub fn basic_auth_header(username: &str, password: &str) -> String {
    let raw = format!("{username}:{password}");
    format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(raw))
}

/// Calls the server's own page makes through `window.CodemanHost`.
#[derive(Debug, PartialEq, Eq)]
pub enum HostCmd {
    OpenWindow(String),
    CloseWindow,
    FocusWindow,
    /// A main-frame click on a link to another site.
    OpenExternal(String),
    /// The page got a 401 from its own server: the session cookie is gone (a
    /// server restart) and the page cannot recover on its own.
    SessionExpired,
}

/// Calls the bundled connect page makes.
#[derive(Debug, PartialEq, Eq)]
pub enum ConnectCmd {
    Ready,
    Connect {
        url: String,
        username: Option<String>,
        password: Option<String>,
        remember: bool,
    },
    Cancel,
    StartServer {
        url: String,
    },
    Forget {
        url: String,
    },
    SetAutoConnect(bool),
    SetStartFullscreen(bool),
    OpenExternal(String),
    /// Look at the Codeman on this Mac (setup::inspect): `quick` skips the
    /// login shell, `deep` also asks its interactive profile.
    LocalStatus {
        quick: bool,
        deep: bool,
    },
    /// Run the installer for this Mac in Terminal.
    InstallLocal {
        network: bool,
    },
    /// Fetch the installer and ask it what is on this Mac (gui_install).
    InstallPrepare,
    /// Run the graphical install. `network_password`: reachable from other
    /// devices, with this password. `ai_cli`: an id in the shape of the
    /// installer's catalogue, which checks it again.
    InstallStart {
        network_password: Option<String>,
        ai_cli: Option<String>,
    },
    /// Show the graphical install that is running already.
    InstallAttach,
    /// Stop whichever graphical run is going.
    InstallCancel,
    /// Fetch the installer to add a coding agent to a Mac that has Codeman.
    AgentPrepare,
    /// Add this agent: an id in the shape of the installer's catalogue.
    AgentStart {
        ai_cli: String,
    },
    /// Show the agent install that is running already.
    AgentAttach,
    /// Run the installer on another machine over SSH, in Terminal. `target`
    /// is what the user typed; terminal_install::SshTarget::parse checks it.
    InstallRemote {
        target: String,
    },
    /// Put the install one-liner on the clipboard.
    CopyInstallCommand,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Ipc {
    Host(HostCmd),
    Connect(ConnectCmd),
}

#[derive(Deserialize)]
#[serde(
    tag = "cmd",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RawConnect {
    Ready,
    Connect {
        url: String,
        #[serde(default)]
        username: Option<String>,
        #[serde(default)]
        password: Option<String>,
        #[serde(default)]
        remember: bool,
    },
    Cancel,
    StartServer {
        url: String,
    },
    Forget {
        url: String,
    },
    SetAutoConnect {
        value: bool,
    },
    SetStartFullscreen {
        value: bool,
    },
    OpenExternal {
        url: String,
    },
    LocalStatus {
        #[serde(default)]
        quick: bool,
        #[serde(default)]
        deep: bool,
    },
    InstallLocal {
        #[serde(default)]
        network: bool,
    },
    InstallPrepare,
    InstallStart {
        #[serde(default)]
        network_password: Option<String>,
        #[serde(default)]
        ai_cli: Option<String>,
    },
    InstallAttach,
    InstallCancel,
    AgentPrepare,
    AgentStart {
        ai_cli: String,
    },
    AgentAttach,
    InstallRemote {
        target: String,
    },
    CopyInstallCommand,
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase", deny_unknown_fields)]
enum RawHost {
    OpenWindow { url: String },
    CloseWindow,
    FocusWindow,
    OpenExternal { url: String },
    SessionExpired,
}

/// The shape of a CLI catalogue id. It becomes one argument of `install.sh`,
/// so it could not be read as a flag even without this: it must start with a
/// letter.
fn is_cli_id(id: &str) -> bool {
    id.len() <= 32
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn bounded(s: Option<String>, max: usize) -> Option<Option<String>> {
    match s {
        Some(v) if v.len() > max => None,
        other => Some(other),
    }
}

/// The bundled connect page's frame (assets.rs serves it at `/` and
/// `/index.html`; the query, such as `?manual=1`, does not matter).
fn is_connect_page(frame: &Url) -> bool {
    frame.scheme() == APP_SCHEME && frame.host_str() == Some("localhost") && matches!(frame.path(), "/" | "/index.html")
}

/// Parse and gate a message from a page. `frame_url` is the URL of the frame
/// that sent it (wry reports it from WebKit's frame info, so a page cannot
/// forge it), `is_main_window` whether it came from the main window.
///
/// - The connect page is listened to only in the main window and only while it
///   is still the live document (Connect, or Loading before the server page
///   commits).
/// - A server page is listened to only once it committed, and only from a
///   frame running Codeman's own app shell (trusted_frame).
pub fn parse_ipc(frame_url: &str, body: &str, phase: &Phase, is_main_window: bool) -> Option<Ipc> {
    if body.len() > MAX_MESSAGE_LEN {
        return None;
    }
    let frame = Url::parse(frame_url).ok()?;
    if frame.scheme() == APP_SCHEME {
        if !is_main_window || !phase.connect_page_live() || !is_connect_page(&frame) {
            return None;
        }
        let cmd = match serde_json::from_str::<RawConnect>(body).ok()? {
            RawConnect::Ready => ConnectCmd::Ready,
            RawConnect::Connect {
                url,
                username,
                password,
                remember,
            } if url.len() <= MAX_URL_LEN => ConnectCmd::Connect {
                url,
                username: bounded(username, MAX_FIELD_LEN)?,
                password: bounded(password, MAX_FIELD_LEN)?,
                remember,
            },
            RawConnect::Cancel => ConnectCmd::Cancel,
            RawConnect::StartServer { url } if url.len() <= MAX_URL_LEN => ConnectCmd::StartServer { url },
            RawConnect::Forget { url } if url.len() <= MAX_URL_LEN => ConnectCmd::Forget { url },
            RawConnect::SetAutoConnect { value } => ConnectCmd::SetAutoConnect(value),
            RawConnect::SetStartFullscreen { value } => ConnectCmd::SetStartFullscreen(value),
            RawConnect::OpenExternal { url } if url.len() <= MAX_URL_LEN => ConnectCmd::OpenExternal(url),
            RawConnect::LocalStatus { quick, deep } => ConnectCmd::LocalStatus { quick, deep },
            RawConnect::InstallLocal { network } => ConnectCmd::InstallLocal { network },
            RawConnect::InstallPrepare => ConnectCmd::InstallPrepare,
            RawConnect::InstallStart {
                network_password,
                ai_cli,
            } if ai_cli.as_deref().is_none_or(is_cli_id) => ConnectCmd::InstallStart {
                network_password: bounded(network_password, MAX_FIELD_LEN)?.filter(|p| !p.is_empty()),
                ai_cli,
            },
            RawConnect::InstallAttach => ConnectCmd::InstallAttach,
            RawConnect::InstallCancel => ConnectCmd::InstallCancel,
            RawConnect::AgentPrepare => ConnectCmd::AgentPrepare,
            RawConnect::AgentStart { ai_cli } if is_cli_id(&ai_cli) => ConnectCmd::AgentStart { ai_cli },
            RawConnect::AgentAttach => ConnectCmd::AgentAttach,
            RawConnect::InstallRemote { target } if target.len() <= MAX_FIELD_LEN => {
                ConnectCmd::InstallRemote { target }
            }
            RawConnect::CopyInstallCommand => ConnectCmd::CopyInstallCommand,
            _ => return None,
        };
        return Some(Ipc::Connect(cmd));
    }
    let srv = phase.loaded()?;
    if !trusted_frame(&frame, srv) {
        return None;
    }
    let cmd = match serde_json::from_str::<RawHost>(body).ok()? {
        RawHost::OpenWindow { url } if url.len() <= MAX_URL_LEN => HostCmd::OpenWindow(url),
        RawHost::CloseWindow => HostCmd::CloseWindow,
        RawHost::FocusWindow => HostCmd::FocusWindow,
        RawHost::OpenExternal { url } if url.len() <= MAX_URL_LEN => HostCmd::OpenExternal(url),
        RawHost::SessionExpired => HostCmd::SessionExpired,
        _ => return None,
    };
    Some(Ipc::Host(cmd))
}

/// The tab strip across the top of the window (assets/tabs.html).
pub const STRIP_PAGE: &str = "codemanapp://localhost/tabs.html";
/// The overview of every server (assets/overview.html).
pub const OVERVIEW_PAGE: &str = "codemanapp://localhost/overview.html";

/// What the tab strip asks for. Tab ids are the app's own numbers; a stale or
/// made-up one matches no tab and does nothing.
#[derive(Debug, PartialEq, Eq)]
pub enum StripCmd {
    Ready,
    Select(u64),
    Close(u64),
    New,
    Overview,
    /// Right-click on a tab: the native menu for it.
    Menu(u64),
    /// The name the user typed (cleaned by `tabs::clean_name`; empty puts the
    /// default back).
    Rename {
        id: u64,
        name: String,
    },
    Move {
        id: u64,
        to: usize,
    },
    /// A rename started: the strip takes the keyboard for its name field.
    Editing,
    /// A mouse-down on the strip's empty space: drag the window.
    Drag,
    /// A double-click there: what a title bar double-click does.
    Zoom,
}

/// What the overview asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum OverviewCmd {
    Ready,
    Open(u64),
    /// Show that tab and select the session in Codeman's page
    /// (`tabs::is_session_id` is checked before it goes anywhere).
    OpenSession {
        tab: u64,
        session: String,
    },
    New,
    Retry(u64),
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase", deny_unknown_fields)]
enum RawStrip {
    Ready,
    Select { id: u64 },
    Close { id: u64 },
    New,
    Overview,
    Menu { id: u64 },
    Rename { id: u64, name: String },
    Move { id: u64, to: usize },
    Editing,
    Drag,
    Zoom,
}

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "camelCase", deny_unknown_fields)]
enum RawOverview {
    Ready,
    Open { tab: u64 },
    OpenSession { tab: u64, session: String },
    New,
    Retry { tab: u64 },
}

/// Whether `frame_url` is exactly the bundled page `page` (a query or
/// fragment does not matter).
fn is_bundled_page(frame_url: &str, page: &str) -> bool {
    let (Ok(frame), Ok(page)) = (Url::parse(frame_url), Url::parse(page)) else {
        return false;
    };
    frame.scheme() == APP_SCHEME && frame.host_str() == page.host_str() && frame.path() == page.path()
}

/// A message from the tab strip. Only its own page in its own web view is
/// listened to: the caller passes only what came from the strip's web view,
/// and the frame must be the strip page.
pub fn parse_strip_ipc(frame_url: &str, body: &str) -> Option<StripCmd> {
    if body.len() > MAX_MESSAGE_LEN || !is_bundled_page(frame_url, STRIP_PAGE) {
        return None;
    }
    Some(match serde_json::from_str::<RawStrip>(body).ok()? {
        RawStrip::Ready => StripCmd::Ready,
        RawStrip::Select { id } => StripCmd::Select(id),
        RawStrip::Close { id } => StripCmd::Close(id),
        RawStrip::New => StripCmd::New,
        RawStrip::Overview => StripCmd::Overview,
        RawStrip::Menu { id } => StripCmd::Menu(id),
        RawStrip::Rename { id, name } if name.len() <= MAX_FIELD_LEN => StripCmd::Rename { id, name },
        RawStrip::Move { id, to } => StripCmd::Move { id, to },
        RawStrip::Editing => StripCmd::Editing,
        RawStrip::Drag => StripCmd::Drag,
        RawStrip::Zoom => StripCmd::Zoom,
        RawStrip::Rename { .. } => return None,
    })
}

/// A message from the overview, under the same rule as the strip's.
pub fn parse_overview_ipc(frame_url: &str, body: &str) -> Option<OverviewCmd> {
    if body.len() > MAX_MESSAGE_LEN || !is_bundled_page(frame_url, OVERVIEW_PAGE) {
        return None;
    }
    Some(match serde_json::from_str::<RawOverview>(body).ok()? {
        RawOverview::Ready => OverviewCmd::Ready,
        RawOverview::Open { tab } => OverviewCmd::Open(tab),
        RawOverview::OpenSession { tab, session } if session.len() <= MAX_FIELD_LEN => {
            OverviewCmd::OpenSession { tab, session }
        }
        RawOverview::New => OverviewCmd::New,
        RawOverview::Retry { tab } => OverviewCmd::Retry(tab),
        RawOverview::OpenSession { .. } => return None,
    })
}

/// The navigations the strip's and the overview's web views allow: their own
/// bundled page and nothing else, so neither can ever show a server's page or
/// another site.
pub fn bundled_navigation(target: &str, page: &str) -> Navigation {
    if is_bundled_page(target, page) {
        Navigation::Allow
    } else {
        Navigation::Block
    }
}

/// Only http(s) URLs ever reach the default browser (never `file:`, a custom
/// app scheme, or anything `open` would hand to another program).
pub fn external_url(target: &str) -> Option<Url> {
    let url = Url::parse(target).ok()?;
    matches!(url.scheme(), "http" | "https").then_some(url)
}
