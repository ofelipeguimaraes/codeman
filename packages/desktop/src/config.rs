//! The app's own settings: recent servers, two preferences and the window
//! frame. Stored as JSON next to other per-app data
//! (`~/Library/Application Support/Codeman/desktop.json` on macOS). Passwords
//! never go here; they live in the Keychain (see `credentials`).

use crate::keep_awake;
use crate::logo::BlinkStyles;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const MAX_SERVERS: usize = 8;
/// How many server tabs are saved for the next launch.
pub const MAX_TABS: usize = 24;
/// How many recovery copies of an unreadable config can sit side by side:
/// `desktop.json.corrupt`, then `desktop.json.corrupt.1` to `.9`.
const ASIDE_SLOTS: usize = 10;
pub const MIN_WIDTH: f64 = 480.0;
pub const MIN_HEIGHT: f64 = 360.0;
const MAX_EDGE: f64 = 20_000.0;

/// Height of a standard title bar, in points.
const TITLE_BAR: f64 = 28.0;
/// How far the outer top of the window lies above `WindowFrame::y`. On macOS
/// `y` is the content area's top (tao's `with_position` puts the content rect
/// there and the title bar above it); elsewhere `y` is already the outer top.
const TITLE_ABOVE_Y: f64 = if cfg!(target_os = "macos") { TITLE_BAR } else { 0.0 };
/// How much of the title bar must be on a screen to grab it.
const MIN_GRIP: f64 = 80.0;
/// Room `fitted_to` leaves when it shrinks a window. Screens are full display
/// bounds, so the menu bar and the Dock are inside them.
const FIT_MARGIN_X: f64 = 40.0;
const FIT_MARGIN_Y: f64 = 80.0;
/// Room a first-run window leaves above its content (the menu bar, taller on
/// a display with a notch, and its own title bar) and below it (a Dock of the
/// default size): `Rect` is the whole display, so neither is taken off yet.
const FIRST_RUN_ROOM_ABOVE: f64 = 66.0;
const FIRST_RUN_ROOM_BELOW: f64 = 90.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    /// Most recent first.
    pub servers: Vec<ServerEntry>,
    /// Connect to the most recent server at launch.
    pub auto_connect: bool,
    /// Always open in full screen (otherwise the last state is restored).
    pub start_fullscreen: bool,
    /// Whether the lit Apple logo shows what the agents are doing, and its style
    /// for each state (logo.rs). The menu only shows on a Mac that has one. A
    /// value this version does not know reads as off: a bad style must not make
    /// the whole file unreadable.
    #[serde(deserialize_with = "lenient_blink")]
    pub logo_blink: BlinkStyles,
    /// Keep This Mac Awake (keep_awake.rs): when, only on the power adapter, and
    /// with the lid closed too. Read field by field, like `logo_blink`.
    #[serde(deserialize_with = "lenient_keep_awake")]
    pub keep_awake: keep_awake::Settings,
    /// Anything that is not a whole frame reads as None: a bad frame must not
    /// make the whole file unreadable, which would cost the server list.
    #[serde(deserialize_with = "lenient_window")]
    pub window: Option<WindowFrame>,
    /// The server tabs to open again at the next launch, in strip order. Only
    /// tabs that belong to a server are kept. Read leniently, like `window`.
    #[serde(deserialize_with = "lenient_tabs")]
    pub tabs: Vec<TabEntry>,
    /// The tab that was in front, an index into `tabs`.
    #[serde(deserialize_with = "lenient_index")]
    pub active_tab: usize,
    /// The one server whose pages keep WebKit's default data store, so the
    /// local storage it had before tabs existed (Codeman's per-device settings)
    /// stays with it; every other server gets a store of its own
    /// (`tabs::store_id`). None: not decided yet, which the first launch with
    /// tabs does (the most recent server, or `Some("")` for none).
    #[serde(deserialize_with = "lenient_string", skip_serializing_if = "Option::is_none")]
    pub default_store_server: Option<String>,
}

/// One saved tab: the server it is for, and what the user made of it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TabEntry {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

fn lenient_tabs<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<TabEntry>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    let list = value.as_array().cloned().unwrap_or_default();
    Ok(list
        .into_iter()
        .filter_map(|v| serde_json::from_value::<TabEntry>(v).ok())
        .collect())
}

fn lenient_index<'de, D: serde::Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value.as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0))
}

fn lenient_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(value.as_str().map(str::to_owned))
}

fn lenient_window<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<WindowFrame>, D::Error> {
    let value = serde_json::Value::deserialize(d)?;
    Ok(serde_json::from_value(value).ok())
}

fn lenient_blink<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BlinkStyles, D::Error> {
    Ok(BlinkStyles::read(&serde_json::Value::deserialize(d)?))
}

fn lenient_keep_awake<'de, D: serde::Deserializer<'de>>(d: D) -> Result<keep_awake::Settings, D::Error> {
    Ok(keep_awake::Settings::read(&serde_json::Value::deserialize(d)?))
}

impl Default for Config {
    fn default() -> Self {
        Config {
            servers: Vec::new(),
            auto_connect: true,
            start_fullscreen: false,
            logo_blink: BlinkStyles::default(),
            keep_awake: keep_awake::Settings::default(),
            window: None,
            tabs: Vec::new(),
            active_tab: 0,
            default_store_server: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerEntry {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default)]
    pub has_saved_password: bool,
}

/// The main window's position and inner size, in logical (point)
/// coordinates. `x`/`y` are where tao's `with_position` wants them: on macOS
/// the top-left of the CONTENT area (the title bar, about 28 pt, sits above
/// it), elsewhere the window's outer top-left. Saving the outer corner on
/// macOS and restoring it as the content corner made the window creep up by
/// a title bar on every launch.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WindowFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub fullscreen: bool,
}

/// A display's full bounds in logical coordinates, as tao reports them. This
/// is the whole display, not the work area: the menu bar and the Dock are
/// inside it.
#[derive(Debug, Clone, Copy)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl WindowFrame {
    /// The frame of a first-run window on `screen`: `size` or what fits, never
    /// less than `min`, centred across and in the height between the menu bar
    /// and the Dock. Centring in the whole display put the bottom of a window
    /// under the Dock on a 900 pt high one.
    pub fn first_run(screen: &Rect, size: (f64, f64), min: (f64, f64)) -> WindowFrame {
        let width = size.0.min(screen.width - FIT_MARGIN_X).max(min.0);
        let room = screen.height - FIRST_RUN_ROOM_ABOVE - FIRST_RUN_ROOM_BELOW;
        let height = size.1.min(room).max(min.1);
        WindowFrame {
            x: screen.x + (screen.width - width) / 2.0,
            y: screen.y + FIRST_RUN_ROOM_ABOVE + ((room - height) / 2.0).max(0.0),
            width,
            height,
            fullscreen: false,
        }
    }

    /// The frame clamped to sane sizes, or None when it holds junk.
    pub fn sanitized(self) -> Option<WindowFrame> {
        let vals = [self.x, self.y, self.width, self.height];
        if vals.iter().any(|v| !v.is_finite()) || self.x.abs() > MAX_EDGE || self.y.abs() > MAX_EDGE {
            return None;
        }
        Some(WindowFrame {
            width: self.width.clamp(MIN_WIDTH, MAX_EDGE),
            height: self.height.clamp(MIN_HEIGHT, MAX_EDGE),
            ..self
        })
    }

    /// The frame made to fit the screens it will open on, or None when its
    /// title bar is on none of them (the caller then falls back to a default
    /// frame). An edge that no screen covers is pulled onto the screen that
    /// holds the title bar, shrinking the window when it is too big for it:
    /// a frame saved on an external display that is gone would otherwise
    /// open with its right edge and resize corner far off screen. An edge
    /// that lands on some screen stays put, so a window spanning two
    /// displays keeps its span. `min` is the window's minimum inner size.
    pub fn fitted_to(&self, screens: &[Rect], min: (f64, f64)) -> Option<WindowFrame> {
        let home = *self.title_screen(screens)?;
        let top = self.outer_top();
        let outer_height = TITLE_BAR + self.height;
        let (x, width) = fit_axis(
            self.x,
            self.width,
            (
                covers_x(screens, self.x, top, top + outer_height),
                covers_x(screens, self.x + self.width, top, top + outer_height),
            ),
            (home.x, home.x + home.width),
            FIT_MARGIN_X,
            min.0,
        );
        let (top, outer_height) = fit_axis(
            top,
            outer_height,
            (
                covers_y(screens, top, x, x + width),
                covers_y(screens, top + outer_height, x, x + width),
            ),
            (home.y, home.y + home.height),
            FIT_MARGIN_Y - TITLE_BAR,
            min.1 + TITLE_BAR,
        );
        Some(WindowFrame {
            x,
            y: top + TITLE_ABOVE_Y,
            width,
            height: outer_height - TITLE_BAR,
            ..*self
        })
    }

    fn outer_top(&self) -> f64 {
        self.y - TITLE_ABOVE_Y
    }

    /// The screen the title bar is on, or None when no screen has enough of
    /// it to grab (a display unplugged since the last run leaves the frame off
    /// screen). The middle of the title bar must be inside the screen and at
    /// least `MIN_GRIP` of the bar's width must overlap it; when several
    /// qualify, the one holding most of the bar wins.
    fn title_screen<'a>(&self, screens: &'a [Rect]) -> Option<&'a Rect> {
        let title_y = self.outer_top() + TITLE_BAR / 2.0;
        screens
            .iter()
            .filter(|m| title_y >= m.y && title_y <= m.y + m.height)
            .map(|m| {
                let grip = (self.x + self.width).min(m.x + m.width) - self.x.max(m.x);
                (m, grip)
            })
            .filter(|(_, grip)| *grip >= MIN_GRIP)
            .max_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(m, _)| m)
    }
}

/// Whether some screen holds part of the vertical edge at `x` that runs from
/// `top` to `bottom`.
fn covers_x(screens: &[Rect], x: f64, top: f64, bottom: f64) -> bool {
    screens
        .iter()
        .any(|m| x >= m.x && x <= m.x + m.width && top < m.y + m.height && bottom > m.y)
}

/// Whether some screen holds part of the horizontal edge at `y` that runs
/// from `left` to `right`.
fn covers_y(screens: &[Rect], y: f64, left: f64, right: f64) -> bool {
    screens
        .iter()
        .any(|m| y >= m.y && y <= m.y + m.height && left < m.x + m.width && right > m.x)
}

/// One axis of `WindowFrame::fitted_to`. The window runs from `start` for
/// `len`; `covered` says whether some screen holds each end; `home` is the
/// title bar screen's range on this axis. An uncovered end is pulled onto
/// `home`, and the window shrinks (leaving `margin`, never below `min`) when
/// it does not fit; a covered end may stay where it is, on another display.
fn fit_axis(start: f64, len: f64, covered: (bool, bool), home: (f64, f64), margin: f64, min: f64) -> (f64, f64) {
    if covered.0 && covered.1 {
        return (start, len);
    }
    let lo = if covered.0 { start.min(home.0) } else { home.0 };
    let hi = if covered.1 { (start + len).max(home.1) } else { home.1 };
    let len = len.min(hi - lo - margin).max(min);
    // `max` last: a window still too big for the screen keeps its start (the
    // left edge, or the title bar) on screen rather than its end.
    let start = start.min(hi - len).max(lo);
    (start, len)
}

/// The first name an unreadable `desktop.json` can be moved to without
/// replacing an earlier recovery copy: `desktop.json.corrupt`, then
/// `desktop.json.corrupt.1` to `.9`, next to it.
/// A name is free only when nothing at all is there: a file, a directory or
/// a dangling symlink left at it is taken, and so is a name that cannot be
/// checked. None when every name is taken.
fn free_aside_name(path: &Path) -> Option<PathBuf> {
    (0..ASIDE_SLOTS)
        .map(|n| match n {
            0 => path.with_extension("json.corrupt"),
            n => path.with_extension(format!("json.corrupt.{n}")),
        })
        .find(|aside| matches!(fs::symlink_metadata(aside), Err(e) if e.kind() == io::ErrorKind::NotFound))
}

impl Config {
    /// Where the config lives, or None if the OS has no config directory.
    pub fn default_path() -> Option<PathBuf> {
        dirs::config_dir().map(|d| d.join("Codeman").join("desktop.json"))
    }

    /// Read the config, and say whether saving back to `path` is safe this
    /// run. A missing file is the default. A file that is there but cannot
    /// be read (not UTF-8, no permission, a directory, an I/O error) or does
    /// not parse is moved aside for recovery, and the defaults are used; it
    /// is never silently overwritten with them. It goes to the first free
    /// name of `desktop.json.corrupt`, `desktop.json.corrupt.1` to `.9`, so
    /// a second unreadable file never replaces the copy kept from the first.
    /// If every name is taken or the move fails, the answer is false: the
    /// original is still at `path`, and the save at exit must not replace it.
    pub fn load_from(path: &Path) -> (Config, bool) {
        let text = match fs::read_to_string(path) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return (Config::default(), true),
            Err(_) => None,
        };
        if let Some(mut config) = text.and_then(|t| serde_json::from_str::<Config>(&t).ok()) {
            config.sanitize();
            return (config, true);
        }
        let Some(aside) = free_aside_name(path) else {
            eprintln!(
                "codeman-desktop: {} could not be read, and {} to .{} are all taken; settings will not be saved this run",
                path.display(),
                path.with_extension("json.corrupt").display(),
                ASIDE_SLOTS - 1
            );
            return (Config::default(), false);
        };
        match fs::rename(path, &aside) {
            Ok(()) => {
                eprintln!(
                    "codeman-desktop: {} could not be read; moved it to {} and started with defaults",
                    path.display(),
                    aside.display()
                );
                (Config::default(), true)
            }
            Err(e) => {
                eprintln!(
                    "codeman-desktop: {} could not be read or moved aside ({e}); settings will not be saved this run",
                    path.display()
                );
                (Config::default(), false)
            }
        }
    }

    /// Write via a temp file and rename, so a crash never leaves half a file.
    pub fn save_to(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        fs::write(&tmp, text)?;
        fs::rename(&tmp, path)
    }

    fn sanitize(&mut self) {
        let mut seen = std::collections::HashSet::new();
        self.servers.retain(|s| !s.url.is_empty() && seen.insert(s.url.clone()));
        self.servers.truncate(MAX_SERVERS);
        self.window = self.window.and_then(WindowFrame::sanitized);
        let mut seen = std::collections::HashSet::new();
        self.tabs.retain(|t| !t.url.is_empty() && seen.insert(t.url.clone()));
        self.tabs.truncate(MAX_TABS);
        for tab in &mut self.tabs {
            tab.name = tab.name.as_deref().and_then(crate::tabs::clean_name);
            tab.color = tab.color.take().filter(|c| crate::tabs::is_color(c));
        }
        if self.active_tab >= self.tabs.len() {
            self.active_tab = 0;
        }
    }

    /// Settle `default_store_server` once: the server used last keeps the data
    /// store it always had. True when it changed (the caller saves).
    pub fn settle_default_store(&mut self) -> bool {
        if self.default_store_server.is_some() {
            return false;
        }
        self.default_store_server = Some(self.servers.first().map(|s| s.url.clone()).unwrap_or_default());
        true
    }

    /// The data store a server's pages use: None for WebKit's default one,
    /// else the server's own (`tabs::store_id`).
    pub fn store_for(&self, url: &str) -> Option<[u8; 16]> {
        match &self.default_store_server {
            Some(server) if server == url => None,
            _ => Some(crate::tabs::store_id(url)),
        }
    }

    /// Move (or add) a server to the top of the recent list. Returns the
    /// Keychain accounts, as (url, username), of the entries with a username
    /// that fall off the end of the list (it keeps `MAX_SERVERS`), for the
    /// caller to delete. A different username on `url` itself is not
    /// reported: the caller deletes that account before it saves the new
    /// one, comparing the names exactly as the Keychain account string
    /// does. A delete made after the save could take the new password with
    /// it on a Keychain that treats two spellings of a name as one item.
    #[must_use = "the returned Keychain accounts must be deleted"]
    pub fn remember(&mut self, url: &str, username: Option<&str>, saved: bool) -> Vec<(String, String)> {
        self.servers.retain(|s| s.url != url);
        self.servers.insert(
            0,
            ServerEntry {
                url: url.to_string(),
                username: username.map(str::to_string),
                has_saved_password: saved,
            },
        );
        let evicted = self.servers.split_off(self.servers.len().min(MAX_SERVERS));
        evicted.into_iter().filter_map(|s| Some((s.url, s.username?))).collect()
    }

    pub fn forget(&mut self, url: &str) -> Option<ServerEntry> {
        let idx = self.servers.iter().position(|s| s.url == url)?;
        Some(self.servers.remove(idx))
    }

    pub fn find(&self, url: &str) -> Option<&ServerEntry> {
        self.servers.iter().find(|s| s.url == url)
    }
}
