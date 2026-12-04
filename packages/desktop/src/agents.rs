//! What the agents on a server are doing, asked from outside the web view: at
//! work, finished with nobody having looked yet (a yellow tab), or stopped on a
//! permission or a question (a red tab).
//!
//! The page knows this too, but it cannot be relied on for it: WebKit stalls the
//! event stream of a hidden page. Measured on macOS 27.2 with the page hidden: a
//! `session:idle` the server sent never reached it, its own watchdog reopened the
//! stream 39 seconds later, and in another run a whole turn went unseen. A hidden
//! window is the normal case for this question, so it is asked natively, of
//! `api/sessions`, a stable route that works with any Codeman, and of
//! `api/approvals`, the list the page itself builds its red and yellow tabs from
//! when it loads. A server from before that list has no such route, which reads
//! as no alerts.
//!
//! A login has a price here that a single request does not show. A request with
//! a good password and no session cookie makes Codeman create a login session,
//! it keeps 100 of them, and the oldest goes first, so asking every two seconds
//! with the password alone would log every browser out within minutes. So the
//! cookie of the first answer goes along from then on, and Codeman reads the
//! cookie first: the password is only used when the cookie has lapsed (a server
//! restart), and then it creates the one new session that replaces it. Sending
//! both also means a stale cookie costs no failed login. A refused login ends
//! the polling for good, since Codeman counts each one against the login rate
//! limit (see `probe`).

use serde::Deserialize;
use std::time::Duration;
use url::Url;

/// How long the logo can lag behind the server. The list is cached for a
/// second on the server's side and is a few kilobytes.
pub const POLL_EVERY: Duration = Duration::from_secs(2);
const TIMEOUT: Duration = Duration::from_secs(5);
const SESSIONS_PATH: &str = "api/sessions";
const APPROVALS_PATH: &str = "api/approvals";
const COOKIE_NAME: &str = "codeman_session";

/// What the agents on a server are doing. Any number of these can be true.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Activity {
    /// At least one agent is at work.
    pub working: bool,
    /// An agent finished and nobody has looked at it yet: a yellow tab.
    pub waiting: bool,
    /// An agent stopped on a permission or a question: a red tab.
    pub needs_you: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Poll {
    Seen(Activity),
    /// No answer this time. Worth asking again.
    Failed,
    /// The server turned the login down. Never ask again.
    Refused,
}

#[derive(Deserialize)]
struct Session {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    status: String,
    #[serde(default)]
    mode: String,
}

/// Codeman wraps the list in its API envelope, and older servers sent it bare.
#[derive(Deserialize)]
#[serde(untagged)]
enum Sessions {
    Envelope { data: Vec<Session> },
    Bare(Vec<Session>),
}

/// Agents only: a shell tab with a `tail -f` is a run of output, which the
/// server may call busy, and that is nobody's agent.
fn count_working(body: &str) -> Option<u32> {
    let (Sessions::Envelope { data: sessions } | Sessions::Bare(sessions)) = serde_json::from_str(body).ok()?;
    let working = sessions.iter().filter(|s| s.status == "busy" && s.mode != "shell");
    u32::try_from(working.count()).ok()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Approval {
    #[serde(default)]
    kind: String,
    #[serde(default)]
    acknowledged_at: Option<f64>,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    tool_name: Option<String>,
    #[serde(default)]
    tool_summary: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

#[derive(Deserialize)]
struct Approvals {
    approvals: Vec<Approval>,
}

#[derive(Deserialize)]
struct ApprovalsAnswer {
    data: Approvals,
}

/// The two alerts, by the page's own rules: `permission_prompt` and a question
/// make a tab red, an idle prompt makes it yellow until someone has looked at it,
/// and an acknowledged item stays listed but alerts nobody.
fn read_alerts(body: &str) -> Option<(bool, bool)> {
    let answer: ApprovalsAnswer = serde_json::from_str(body).ok()?;
    let items = &answer.data.approvals;
    let waiting = items.iter().any(|i| i.kind == "idle" && i.acknowledged_at.is_none());
    let needs_you = items.iter().any(|i| i.kind == "permission" || i.kind == "question");
    Some((waiting, needs_you))
}

/// What one agent session is doing, most urgent first (`SessionState::rank`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SessionState {
    /// Stopped on a permission or a question: a red tab.
    Needs,
    /// Finished, and nobody has looked yet: a yellow tab.
    Waiting,
    /// At work.
    Working,
    Idle,
}

impl SessionState {
    pub fn rank(self) -> u8 {
        match self {
            SessionState::Needs => 0,
            SessionState::Waiting => 1,
            SessionState::Working => 2,
            SessionState::Idle => 3,
        }
    }
}

/// One agent session of a server, for the tab badges and the overview. `name`
/// and `text` come from the server: the pages that show them treat them as
/// text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRow {
    pub id: String,
    pub name: String,
    pub state: SessionState,
    pub text: String,
}

/// Every agent session of a server and what it is doing. Shell tabs are left
/// out, as for the logo.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Detail {
    pub sessions: Vec<SessionRow>,
}

impl Detail {
    /// The same answer `Poller::poll` gives for this server.
    #[allow(dead_code)]
    pub fn activity(&self) -> Activity {
        let any = |state: SessionState| self.sessions.iter().any(|s| s.state == state);
        Activity {
            working: any(SessionState::Working),
            waiting: any(SessionState::Waiting),
            needs_you: any(SessionState::Needs),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DetailPoll {
    Seen(Detail),
    Failed,
    /// 401 or 403: the login is refused (or must be changed first). Asking
    /// again would count against the login rate limit.
    Refused,
    /// 429: too many failed logins from this address, maybe other clients'.
    /// Worth asking again, much later.
    RateLimited,
}

/// How long a server's text may be in a row of the overview, in characters.
const MAX_ROW_TEXT: usize = 160;
const MAX_ROW_NAME: usize = 80;
/// How many sessions of one server are kept, so a server cannot make the app
/// hold a list of any length.
const MAX_SESSIONS: usize = 200;

/// Server text for a row: control characters out, whitespace runs folded,
/// cut at `max` characters.
fn row_text(raw: &str, max: usize) -> String {
    let folded = raw
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    match folded.char_indices().nth(max) {
        Some((cut, _)) => format!("{}\u{2026}", &folded[..cut]),
        None => folded,
    }
}

/// The detail of a server from its two answers: `GET api/sessions` and, when
/// the server has it, `GET api/approvals` (None: an older server, no alerts).
/// None when the sessions answer is not a list of sessions.
pub fn read_detail(sessions_body: &str, approvals_body: Option<&str>) -> Option<Detail> {
    let (Sessions::Envelope { data: sessions } | Sessions::Bare(sessions)) =
        serde_json::from_str(sessions_body).ok()?;
    let approvals: Vec<Approval> = approvals_body
        .and_then(|body| serde_json::from_str::<ApprovalsAnswer>(body).ok())
        .map(|a| a.data.approvals)
        .unwrap_or_default();
    let rows = sessions
        .into_iter()
        .filter(|s| s.mode != "shell" && !s.id.is_empty())
        .take(MAX_SESSIONS)
        .map(|s| {
            let mine = || approvals.iter().filter(|a| a.session_id == s.id);
            let urgent = mine().find(|a| a.kind == "permission" || a.kind == "question");
            let waiting = mine().any(|a| a.kind == "idle" && a.acknowledged_at.is_none());
            let (state, text) = if let Some(a) = urgent {
                let text = match (a.kind.as_str(), &a.tool_name, &a.tool_summary, &a.message) {
                    ("permission", Some(tool), Some(summary), _) => format!("{tool}: {summary}"),
                    ("permission", Some(tool), None, _) => format!("Allow {tool}?"),
                    (_, _, _, Some(message)) => message.clone(),
                    ("question", _, _, None) => "Has a question for you".to_string(),
                    _ => "Needs your permission".to_string(),
                };
                (SessionState::Needs, text)
            } else if waiting {
                (SessionState::Waiting, "Finished, waiting for you".to_string())
            } else if s.status == "busy" {
                (SessionState::Working, "Working".to_string())
            } else {
                (SessionState::Idle, "Idle".to_string())
            };
            let name = s.name.as_deref().map(|n| row_text(n, MAX_ROW_NAME)).unwrap_or_default();
            let name = if name.is_empty() {
                s.id.chars().take(8).collect()
            } else {
                name
            };
            SessionRow {
                id: s.id,
                name,
                state,
                text: row_text(&text, MAX_ROW_TEXT),
            }
        })
        .collect();
    Some(Detail { sessions: rows })
}

/// `name=value` out of a `Set-Cookie` header, for Codeman's session cookie.
fn session_cookie(header: &str) -> Option<&str> {
    let pair = header.split(';').next()?.trim();
    let (name, value) = pair.split_once('=')?;
    (name == COOKIE_NAME && !value.is_empty()).then_some(pair)
}

/// A refused login: Codeman counts each against the login rate limit, so the
/// polling ends.
fn refused(status: u16) -> bool {
    matches!(status, 401 | 403 | 429)
}

/// What a status code says about asking again.
fn answer(status: u16, body: Option<&str>) -> Poll {
    match status {
        200 => body.and_then(count_working).map_or(Poll::Failed, |working| {
            Poll::Seen(Activity {
                working: working > 0,
                ..Activity::default()
            })
        }),
        s if refused(s) => Poll::Refused,
        _ => Poll::Failed,
    }
}

pub struct Poller {
    agent: ureq::Agent,
    sessions_url: String,
    /// None when no alert has a style: that request is then never made.
    approvals_url: Option<String>,
    authorization: Option<String>,
    cookie: Option<String>,
    /// The last alerts seen, kept through a request that failed.
    alerts: (bool, bool),
}

impl Poller {
    pub fn new(server: &Url, authorization: Option<String>, alerts: bool) -> Option<Self> {
        let approvals_url = match alerts {
            true => Some(server.join(APPROVALS_PATH).ok()?.to_string()),
            false => None,
        };
        Some(Poller {
            agent: crate::probe::agent(TIMEOUT),
            sessions_url: server.join(SESSIONS_PATH).ok()?.to_string(),
            approvals_url,
            authorization,
            cookie: None,
            alerts: (false, false),
        })
    }

    /// One GET with the login, and the status with the body of a 200.
    fn ask(&mut self, url: &str) -> Option<(u16, Option<String>)> {
        let mut request = self.agent.get(url).header("Accept", "application/json");
        if let Some(authorization) = &self.authorization {
            request = request.header("Authorization", authorization);
        }
        if let Some(cookie) = &self.cookie {
            request = request.header("Cookie", cookie);
        }
        let mut response = request.call().ok()?;
        let fresh = response
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .find_map(session_cookie)
            .map(str::to_owned);
        if fresh.is_some() {
            self.cookie = fresh;
        }
        let status = response.status().as_u16();
        let body = (status == 200).then(|| {
            let body = response.body_mut().with_config();
            body.limit(crate::probe::MAX_BODY).read_to_string().ok()
        });
        Some((status, body.flatten()))
    }

    pub fn poll(&mut self) -> Poll {
        let url = self.sessions_url.clone();
        let Some((status, body)) = self.ask(&url) else {
            return Poll::Failed;
        };
        let mut activity = match answer(status, body.as_deref()) {
            Poll::Seen(activity) => activity,
            other => return other,
        };
        if let Some(url) = self.approvals_url.clone() {
            match self.ask(&url) {
                Some((200, body)) => {
                    if let Some(alerts) = body.as_deref().and_then(read_alerts) {
                        self.alerts = alerts;
                    }
                }
                Some((s, _)) if refused(s) => return Poll::Refused,
                // A server from before the list has no alerts to report.
                Some((404, _)) => self.alerts = (false, false),
                _ => {}
            }
        }
        (activity.waiting, activity.needs_you) = self.alerts;
        Poll::Seen(activity)
    }

    /// Every agent session and what it is doing (`read_detail`), for a server
    /// tab's badges and the overview. Needs a poller made with `alerts`.
    pub fn detail(&mut self) -> DetailPoll {
        let url = self.sessions_url.clone();
        let sessions = match self.ask(&url) {
            Some((200, Some(body))) => body,
            Some((429, _)) => return DetailPoll::RateLimited,
            Some((s, _)) if refused(s) => return DetailPoll::Refused,
            _ => return DetailPoll::Failed,
        };
        let approvals = match self.approvals_url.clone() {
            Some(url) => match self.ask(&url) {
                Some((200, body)) => body,
                Some((429, _)) => return DetailPoll::RateLimited,
                Some((s, _)) if refused(s) => return DetailPoll::Refused,
                // An older server has no list; a failed read counts as none.
                _ => None,
            },
            None => None,
        };
        read_detail(&sessions, approvals.as_deref()).map_or(DetailPoll::Failed, DetailPoll::Seen)
    }
}
