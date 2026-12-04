//! The lit Apple logo on the lid of a MacBook Pro with a PROLED XDR display
//! shows what the agents are doing, so you can read it across the room. One
//! rule: the more it moves, the more it needs you. It breathes while they work
//! (soft fades: busy, leave it), blinks for a yellow tab (an agent finished and
//! waits for you) and flashes for a red tab (it needs a permission or an
//! answer). One switch turns that on (View > Blink Apple Logo), and each state
//! can take another style under View > Apple Logo Blink Styles. The menu exists
//! only on a Mac that has such a logo.
//!
//! How it moves the logo is what LogoLight (github.com/Ark0N/LogoLight, MIT,
//! its `docs/corebrightnessd.md`) measured on that MacBook, reimplemented here.
//! `corebrightnessd` owns the LED, and `BrightnessSystemClient` in the private
//! CoreBrightness framework reaches it without an administrator. Writing
//! `DisplayLogicalState` 1 (Blank) fades the logo to dark and 2 (Unblank) back
//! to lit, over `LEPWMFactorFadeDuration` seconds, on the LED's own spring
//! curve. Nothing of that is saved anywhere, so unlike the first version of this
//! feature (which switched `LEBacklightMode`, a setting `corebrightnessd` keeps
//! in root's preferences) a blink writes no setting and nothing it does survives
//! a restart. `LEBacklightMode` is only read: a logo the user switched off
//! stays off.
//!
//! What the daemon does with those keys decides the shape of the code:
//! - A fade only starts on a change of direction, and the state cannot be read
//!   back (it reads the last value sent to anything). So the direction is
//!   tracked here, and when it is not known, the logo is first turned round
//!   with a fade so slow it never visibly moves.
//! - The keyboard backlight follows `DisplayLogicalState` too. After every Blank
//!   the keyboards alone are told Unblank, while the display is awake; when it
//!   sleeps they are told Blank, and Unblank again when it wakes.
//! - A rise from exactly dark waits for the display to show a frame, up to half
//!   a second with nothing changing on screen. A short dark beat (Alarm's,
//!   Heartbeat's) is therefore turned round while its fall is still under way,
//!   so the logo never quite reaches 0 and the rise is not held back. A long one
//!   (Calm's) goes all the way to dark, and its light is timed from when the
//!   rise really starts, so a held-back rise makes that dark beat longer and
//!   leaves the light as long as it should be.
//!
//! When several states hold at once the most urgent one with a style is shown:
//! red, then yellow, then work.
//!
//! With the lid closed `corebrightnessd` keeps the logo dark: it tells every
//! module the lid is closed, and the logo's target is then 0 whatever
//! `DisplayLogicalState` says. While the Mac stays awake with the lid closed on
//! its power adapter (Keep This Mac Awake's lid helper, LogoLight's Lit with
//! Lid Closed, or an external display), the blink goes on, the way LogoLight
//! does it and measured it on the real MacBook (its `docs/corebrightnessd.md`,
//! "The lid", and its 1.3.1 for the Mac with no display attached):
//! - Kept awake like that, the built-in display stays online and CoreGraphics
//!   does not call it asleep, so the lid sensor (`AppleClamshellState`) is what
//!   says the logo cannot be seen (`seen`).
//! - Once the daemon has handled the lid (`CBClamshellState`), the logo is told
//!   the lid is open (`ClamshellUpdate` 0), and each keyboard and each display
//!   alone that it is closed: the keyboards stay dark, and True Tone does not
//!   adapt an external display to the covered light sensor.
//! - The daemon sends the real lid state again when a display or a keyboard
//!   comes up, so a logo found dark where the blink has it lit is told again.
//! - `DisplayPowerStateEvent` is never written: a client's DidSleep keeps the
//!   logo dark, lid open too, until someone writes DidWake.
//!
//! The first rise after that has to move the logo; a blink that ends with the
//! lid closed puts the logo back to normal and tells it the lid is closed, so it
//! is dark as a closed lid has it. What the closed lid did last is the line
//! under View > Apple Logo Blink Styles (`LidStatus`, through a file next to the
//! app's settings), and each step is a line on stderr.
//!
//! All of this runs in a child process (this same binary with `BLINK_ARG`), for
//! as long as the switch is on and a server is open. The app hands it the
//! server and the login over a pipe (never on its command line, where `ps`
//! shows them) and keeps the pipe open. When the pipe closes, however the app
//! ended (quit, crash, `panic = "abort"`, Force Quit), the child puts the logo
//! back to normal (lit, with the daemon's automatic fade duration) and exits.
//! Switching it off closes the same pipe, so there is one way out and it is the
//! one a crash takes. A child that cannot finish (a SIGKILL) leaves a marker
//! file next to the app's settings, and the next launch puts the logo back;
//! until then it stays where the blink left it, or the display's next sleep and
//! wake relight it.
//!
//! The child also does the asking (`agents`), so it needs nothing from the app
//! once started: a hidden window, a stalled page and App Nap cannot hold up the
//! logo, and the app's event loop gets no timers for it.
//!
//! Another app driving the logo the same way (LogoLight itself) would fight
//! every fade. A LogoLight that says it steps aside (`LogoLightStepsAsideForCodeman`
//! in its Info.plist) is lent the logo instead: the marker above holds the
//! child's process ID, goes down right before the blink's first write, and
//! comes off once the logo is back to normal, and LogoLight pauses while it
//! names a running `codeman-desktop`. So the child waits `LOAN_GRACE` after
//! writing it, for LogoLight to have paused, unless the last blink ended a
//! moment ago (`LOAN_LINGER`): LogoLight is then still paused. LogoLight ships
//! its side since 1.3.0. An older LogoLight is left the logo, as it is while the
//! user has it switched off: the child tries again once the agents go quiet.

use crate::agents::Activity;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::time::{Duration, Instant};

/// The argument that makes this binary the child instead of the app.
pub const BLINK_ARG: &str = "--logo-blink";

/// `LEBacklightMode`: the logo is dark in every lighting condition (Apple's
/// documented value). Only read, apart from undoing what the first version of
/// this feature could leave behind (`recover`).
const MODE_OFF: i64 = 0;
/// `LEBacklightMode`: the logo follows the display and the ambient light. What
/// the setting reads on a Mac where nobody touched it.
const MODE_AUTO: i64 = 2;

/// A fade duration so long that a fade started with it never visibly moves:
/// how the logo is stopped where it is, or turned round without moving.
const HOLD_SECONDS: f64 = 1e9;
/// How long a new fade takes to start moving. The daemon moves the logo in
/// frames of about 17.5 ms, and a new fade first moved 18 to 20 ms after the
/// write (LogoLight's measurements).
const START_LATENCY: Duration = Duration::from_millis(18);
/// The longest a rise from exactly dark waits for the display: the daemon's
/// display-ready gate gives up after 0.5 s.
const GATE_WAIT: Duration = Duration::from_millis(600);
/// How often the logo is looked at while a rise from dark waits for that gate.
const RISE_POLL: Duration = Duration::from_millis(10);
/// The fades of the hard styles: LogoLight's Heartbeat beats, which were seen
/// as beats on the real logo. A rise from dark looks about twice as fast as a
/// fall over the same time, so the rise is the shorter of the two.
const HARD_FALL: Duration = Duration::from_millis(180);
const HARD_RISE: Duration = Duration::from_millis(120);
/// A dark beat up to this long is a dip: it turns round before its fall ends.
const DIP_LIMIT: Duration = Duration::from_millis(350);
/// How much longer than its dark beat a dip's fall is set to take, so the rise
/// starts while the fall is still under way: about three of the daemon's
/// frames, more than a late sleep and the start latency together.
const DIP_OVERRUN: Duration = Duration::from_millis(60);
/// A fade level the logo counts as fully lit at.
const LIT: f64 = 0.999;

/// One dark moment and the light after it: the hard styles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Beat {
    dark: Duration,
    lit: Duration,
}

const fn beat(dark_ms: u64, lit_ms: u64) -> Beat {
    Beat {
        dark: Duration::from_millis(dark_ms),
        lit: Duration::from_millis(lit_ms),
    }
}

/// One move of the logo: fade toward lit or dark over `fade`, then wait `wait`
/// (counted from the write, or for a rise from dark, from when it moves) before
/// the next move.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Move {
    lit: bool,
    fade: Duration,
    wait: Duration,
}

const fn fade(lit: bool, fade_ms: u64, wait_ms: u64) -> Move {
    Move {
        lit,
        fade: Duration::from_millis(fade_ms),
        wait: Duration::from_millis(wait_ms),
    }
}

impl Beat {
    /// A hard beat as moves: a quick fall, and a quick rise after the dark time.
    /// A short dark time is a dip, whose fall is set to take longer than the dark
    /// time, so the rise turns it round before it reaches 0.
    fn moves(self) -> [Move; 2] {
        let fall = if self.dark <= DIP_LIMIT {
            (self.dark + DIP_OVERRUN).max(HARD_FALL)
        } else {
            HARD_FALL
        };
        [
            Move {
                lit: false,
                fade: fall,
                wait: self.dark,
            },
            Move {
                lit: true,
                fade: HARD_RISE,
                wait: self.lit,
            },
        ]
    }
}

/// How a style moves the logo.
enum Rhythm {
    /// Hard changes, made of quick fades.
    Hard(&'static [Beat]),
    /// Slow fades.
    Soft(&'static [Move]),
}

/// A rhythm for the logo, the user's pick in the styles menu for each `Signal`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlinkStyle {
    /// Nothing for this state; the next one down shows instead.
    #[default]
    Off,
    Breathe,
    Calm,
    Slow,
    Wink,
    Heartbeat,
    Fast,
    Alarm,
}

impl BlinkStyle {
    pub const ALL: [BlinkStyle; 8] = [
        BlinkStyle::Off,
        BlinkStyle::Breathe,
        BlinkStyle::Calm,
        BlinkStyle::Slow,
        BlinkStyle::Wink,
        BlinkStyle::Heartbeat,
        BlinkStyle::Fast,
        BlinkStyle::Alarm,
    ];

    pub fn label(self) -> &'static str {
        match self {
            BlinkStyle::Off => "Off",
            BlinkStyle::Breathe => "Breathe",
            BlinkStyle::Calm => "Calm",
            BlinkStyle::Slow => "Slow",
            BlinkStyle::Wink => "Wink",
            BlinkStyle::Heartbeat => "Heartbeat",
            BlinkStyle::Fast => "Fast",
            BlinkStyle::Alarm => "Alarm",
        }
    }

    pub fn menu_id(self, signal: Signal) -> String {
        format!("logo-blink-{}-{}", signal.key(), self.label().to_ascii_lowercase())
    }

    pub fn from_menu_id(id: &str) -> Option<(Signal, Self)> {
        Signal::ALL
            .into_iter()
            .flat_map(|signal| Self::ALL.map(|style| (signal, style)))
            .find(|(signal, style)| style.menu_id(*signal) == id)
    }

    fn rhythm(self) -> Rhythm {
        match self {
            BlinkStyle::Off => Rhythm::Hard(&[]),
            BlinkStyle::Breathe => Rhythm::Soft(BREATHE),
            BlinkStyle::Calm => Rhythm::Hard(CALM),
            BlinkStyle::Slow => Rhythm::Hard(SLOW),
            BlinkStyle::Wink => Rhythm::Hard(WINK),
            BlinkStyle::Heartbeat => Rhythm::Hard(HEARTBEAT),
            BlinkStyle::Fast => Rhythm::Hard(FAST),
            BlinkStyle::Alarm => Rhythm::Hard(ALARM),
        }
    }

    /// The moves, repeated for as long as its state holds. Every cycle starts
    /// with a fall, and the moves alternate between falls and rises.
    fn moves(self) -> Vec<Move> {
        match self.rhythm() {
            Rhythm::Hard(beats) => beats.iter().flat_map(|beat| beat.moves()).collect(),
            Rhythm::Soft(moves) => moves.to_vec(),
        }
    }
}

/// What the logo can tell, in the order of the styles menu.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Working,
    Waiting,
    NeedsYou,
}

impl Signal {
    pub const ALL: [Signal; 3] = [Signal::Working, Signal::Waiting, Signal::NeedsYou];

    pub fn label(self) -> &'static str {
        match self {
            Signal::Working => "While Working",
            Signal::Waiting => "Waiting for You (Yellow)",
            Signal::NeedsYou => "Needs Permission (Red)",
        }
    }

    fn key(self) -> &'static str {
        match self {
            Signal::Working => "working",
            Signal::Waiting => "waiting",
            Signal::NeedsYou => "needs-you",
        }
    }
}

/// The switch and the style for each `Signal`: `logoBlink` in the settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BlinkStyles {
    /// The one switch. Off until the user turns it on: it moves a light the whole
    /// room sees.
    pub enabled: bool,
    pub working: BlinkStyle,
    pub waiting: BlinkStyle,
    pub needs_you: BlinkStyle,
}

impl Default for BlinkStyles {
    /// The switch off, and the styles it turns on: the more the logo moves, the
    /// more it needs you.
    fn default() -> Self {
        BlinkStyles {
            enabled: false,
            ..Self::RECOMMENDED
        }
    }
}

impl BlinkStyles {
    /// Soft while they work, a plain blink for yellow, three flashes for red.
    pub const RECOMMENDED: BlinkStyles = BlinkStyles {
        enabled: true,
        working: BlinkStyle::Breathe,
        waiting: BlinkStyle::Calm,
        needs_you: BlinkStyle::Alarm,
    };

    /// Reads whatever the file holds. A bad value is off, for its state alone: it
    /// must not make the file unreadable.
    ///
    /// Two older shapes are kept. Before the switch, a style per state was all
    /// there was, and any style but off meant on: such a file keeps its styles
    /// and its switch reads as on, unless all three are off, which was the old
    /// default and means it was never touched, so it gets the recommended styles
    /// with the switch off. Before the states, a single style was the choice for
    /// work, and whoever made it gets the alerts with it, since they asked for a
    /// logo that talks.
    pub fn read(value: &Value) -> Self {
        let style = |value: Option<&Value>| -> BlinkStyle {
            value
                .and_then(|value| serde_json::from_value(value.clone()).ok())
                .unwrap_or_default()
        };
        match value {
            Value::Object(saved) => {
                let recommended = Self::default();
                let pick = |key: &str, fallback: BlinkStyle| match saved.get(key) {
                    None => fallback,
                    some => style(some),
                };
                let styles = BlinkStyles {
                    enabled: false,
                    working: pick("working", recommended.working),
                    waiting: pick("waiting", recommended.waiting),
                    needs_you: pick("needsYou", recommended.needs_you),
                };
                match saved.get("enabled") {
                    Some(enabled) => BlinkStyles {
                        enabled: enabled.as_bool().unwrap_or(false),
                        ..styles
                    },
                    None if styles.any_style() => BlinkStyles {
                        enabled: true,
                        ..styles
                    },
                    None => recommended,
                }
            }
            Value::String(_) => match style(Some(value)) {
                BlinkStyle::Off => Self::default(),
                working => BlinkStyles {
                    enabled: true,
                    working,
                    waiting: BlinkStyle::Wink,
                    needs_you: BlinkStyle::Alarm,
                },
            },
            _ => Self::default(),
        }
    }

    pub fn get(self, signal: Signal) -> BlinkStyle {
        match signal {
            Signal::Working => self.working,
            Signal::Waiting => self.waiting,
            Signal::NeedsYou => self.needs_you,
        }
    }

    pub fn set(&mut self, signal: Signal, style: BlinkStyle) {
        match signal {
            Signal::Working => self.working = style,
            Signal::Waiting => self.waiting = style,
            Signal::NeedsYou => self.needs_you = style,
        }
    }

    /// Whether any state has a style, switch or not.
    pub fn any_style(self) -> bool {
        Signal::ALL.iter().any(|&signal| self.get(signal) != BlinkStyle::Off)
    }

    /// Whether the logo is to be watched at all: the switch is on and some state
    /// has a style.
    pub fn active(self) -> bool {
        self.enabled && self.any_style()
    }

    /// Whether anything but work has a style, which is what makes the alerts
    /// worth asking the server for.
    fn wants_alerts(self) -> bool {
        self.enabled && (self.waiting != BlinkStyle::Off || self.needs_you != BlinkStyle::Off)
    }

    /// What the logo should do: the most urgent state that holds and has a
    /// style. A state set to off is not a reason for silence, so it falls through.
    fn pick(self, activity: Activity) -> BlinkStyle {
        if !self.enabled {
            return BlinkStyle::Off;
        }
        [
            (activity.needs_you, self.needs_you),
            (activity.waiting, self.waiting),
            (activity.working, self.working),
        ]
        .into_iter()
        .find(|&(holds, style)| holds && style != BlinkStyle::Off)
        .map_or(BlinkStyle::Off, |(_, style)| style)
    }
}

/// LogoLight's Breathe, like the old MacBook sleep light: a slow fall to dark, a
/// short rest, a slower rise and a short hold (fade + wait, in ms). A rise from
/// dark looks about twice as fast as a fall over the same time, so the rise is
/// the longer one.
const BREATHE: &[Move] = &[fade(false, 2000, 2500), fade(true, 3500, 3800)];
// The hard styles. No style goes above three flashes in any second, the limit
// accessibility guidelines set for flashing light, so what makes Alarm urgent is
// its shape: three hard flashes with a short rest, not a higher rate.
/// A plain blink, every two seconds: yellow's.
const CALM: &[Beat] = &[beat(800, 1200)];
const SLOW: &[Beat] = &[beat(1500, 3000)];
/// Mostly lit: a short dark moment every few seconds.
const WINK: &[Beat] = &[beat(250, 3500)];
/// Two quick beats, then a rest.
const HEARTBEAT: &[Beat] = &[beat(120, 180), beat(120, 1600)];
const FAST: &[Beat] = &[beat(300, 300)];
/// Three sharp flashes and a short rest, over and over: hey, I need something.
const ALARM: &[Beat] = &[beat(120, 120), beat(120, 120), beat(120, 900)];

/// How often to look again while the logo cannot be seen (the display sleeps,
/// the lid is closed). Nothing is written in that time.
const NOT_LIT_RECHECK: Duration = Duration::from_secs(2);
/// How long the first rise under the closed lid may take to move the logo: the
/// display-ready gate waits up to a second, and LogoLight saw that rise start
/// 0.5 to 0.8 s after the write.
const LID_PROOF_WAIT: Duration = Duration::from_millis(1500);
/// The fade level that counts as the logo having moved under the closed lid:
/// above any drift of a fade held at 0, and reached in well under the proof's
/// wait by the slowest rise (the breath's).
const LID_MOVED: f64 = 0.01;
/// How many rises in a row may fail to move the logo before the closed lid is
/// said to keep it dark.
const LID_TRIES: u32 = 3;
/// From then on, how many looks (`NOT_LIT_RECHECK` apart) lie between two more
/// tries: half a minute.
const LID_RETRY_LOOKS: u32 = 15;
/// How many looks (`LOOK_EVERY` apart) the daemon gets to handle a lid the
/// sensor already calls closed, before the logo is told anyway.
const LID_HANDLED_LOOKS: u32 = 8;
/// How long a change has to hold before the logo follows it, so a server
/// restart or an agent between two turns does not flicker it. Not below the 3 s
/// the server waits before it judges a new dialog: a prompt that was answered
/// before its hook landed lives that long and should never flash red.
const SETTLE: Duration = Duration::from_secs(3);
/// How often the child looks at what the poller found, and at the pipe.
const LOOK_EVERY: Duration = Duration::from_millis(250);
/// How long a blink waits after writing its marker, before its first write,
/// while a LogoLight that steps aside runs: LogoLight looks at the marker every
/// second, and pauses its effect when it sees it.
const LOAN_GRACE: Duration = Duration::from_secs(2);
/// How long after a blink's end that LogoLight is surely still paused: it takes
/// the logo back only once the marker has been gone for 1.5 s (its
/// `LoanWatcher.returnDelay`). A blink that starts within this of the last one's
/// end (a change of state: work, then a permission) skips the wait above.
const LOAN_LINGER: Duration = Duration::from_secs(1);

/// What a blink needs from the machine, so its decisions can be tested.
pub trait Logo {
    /// `LEBacklightMode`, None if it could not be read.
    fn mode(&self) -> Option<i64>;
    /// Only to put back a logo the first version of this feature left switched off.
    fn set_mode(&self, mode: i64) -> bool;
    /// Where the logo is in a fade, from 0 (dark) to 1 (lit): `LEPWMState.Factor`.
    fn factor(&self) -> Option<f64>;
    /// `LEPWMFactorFadeDuration`, in seconds, for the next fade; 0 is the
    /// daemon's automatic one. False if the daemon did not take it.
    fn set_fade_duration(&self, seconds: f64) -> bool;
    /// `DisplayLogicalState`: fade toward lit (Unblank) or dark (Blank). Ignored
    /// by the daemon when it already heads that way.
    fn set_heading(&self, lit: bool) -> bool;
    /// The same key, sent to the keyboard backlights only.
    fn set_keyboards_lit(&self, lit: bool);
    /// The built-in display is on: the lid is open and the display awake.
    fn display_awake(&self) -> bool;
    /// Another app drives the logo the same way, and would fight a blink.
    fn driven_elsewhere(&self) -> bool;
    /// Another app drives the logo the same way, and steps aside while the
    /// marker says a blink runs.
    fn steps_aside_elsewhere(&self) -> bool;
    /// The lid is closed: the lid sensor (`AppleClamshellState`, what `ioreg -k
    /// AppleClamshellState` shows). None if it cannot be read.
    fn lid_closed(&self) -> Option<bool>;
    /// `CBClamshellState`: `corebrightnessd` has handled the closed lid, a moment
    /// after the sensor. Only a real lid change moves it, whatever `tell_lid`
    /// said since. None if it cannot say.
    fn lid_handled(&self) -> Option<bool>;
    /// `ClamshellUpdate`: tell the logo the lid is open, and then each keyboard
    /// and each display alone that it is closed (`open`), or tell everything it
    /// is closed. False if that was not done: opening it needs the keyboards
    /// within reach, or a keyboard would light under the closed lid.
    fn tell_lid(&self, open: bool) -> bool;
    /// What the closed lid did this time, for the line in the View menu.
    fn lid_status(&self, status: LidStatus);
    /// The Mac runs on battery. It sleeps with the lid closed then, and a dark
    /// wake (Power Nap) must not light the logo in a bag.
    fn on_battery(&self) -> bool;
    /// What a line on stderr says about the logo, for a test on a real Mac.
    fn describe(&self) -> String {
        String::new()
    }
}

/// What the closed lid did, as the line under View > Blink Apple Logo says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LidStatus {
    /// Told the lid is open, the logo moved.
    Blinking,
    /// It did not: macOS keeps the logo dark under this closed lid.
    StayedDark,
    OnBattery,
    NoKeyboards,
    NoLidSensor,
    /// No agent is working (and none waits for you): nothing to show.
    Idle,
    SwitchedOff,
    LogoLight,
    /// The logo refused a change, or the marker could not be written.
    Refused,
    /// The Mac slept with the lid closed: nothing kept it awake.
    Slept,
}

impl LidStatus {
    pub fn text(self) -> &'static str {
        match self {
            LidStatus::Blinking => "blinking",
            LidStatus::StayedDark => "stayed dark, macOS keeps the logo off",
            LidStatus::OnBattery => "not tried, on battery",
            LidStatus::NoKeyboards => "not tried, no keyboard to keep dark",
            LidStatus::NoLidSensor => "not tried, the lid sensor could not be read",
            LidStatus::Idle => "nothing to show, no agent at work",
            LidStatus::SwitchedOff => "not tried, the logo is switched off",
            LidStatus::LogoLight => "not tried, an older LogoLight has the logo",
            LidStatus::Refused => "not tried, the logo refused a change",
            LidStatus::Slept => "the Mac went to sleep",
        }
    }
}

/// Moves the logo, and keeps what cannot be read back: which way it heads, and
/// what the keyboards were last told.
struct Fader<'a, L: Logo> {
    logo: &'a L,
    /// Which way the logo was last told to fade (true is toward lit), or None
    /// when that is not known: at the start, and once the display slept (the
    /// daemon changes the state itself then).
    heading: Option<bool>,
    /// What the keyboards were last told, if anything.
    keyboards: Option<bool>,
    /// The logo was told the lid is open while it is closed (`open_lid`).
    lid_open: bool,
    /// Anything was written.
    touched: bool,
    /// Every write was taken.
    ok: bool,
}

impl<'a, L: Logo> Fader<'a, L> {
    fn new(logo: &'a L) -> Self {
        Fader {
            logo,
            heading: None,
            keyboards: None,
            lid_open: false,
            touched: false,
            ok: true,
        }
    }

    fn duration(&mut self, seconds: f64) {
        self.touched = true;
        self.ok &= self.logo.set_fade_duration(seconds);
    }

    /// The keyboards would darken with the logo, so after a Blank they alone are
    /// told the display is still on, which they take without a visible change.
    /// Never while the display sleeps: that would light the keyboard of a
    /// sleeping Mac.
    fn heading(&mut self, lit: bool, awake: bool) {
        self.touched = true;
        self.ok &= self.logo.set_heading(lit);
        self.heading = Some(lit);
        if !lit && awake {
            self.keyboards(true);
        }
    }

    fn keyboards(&mut self, lit: bool) {
        self.logo.set_keyboards_lit(lit);
        self.keyboards = Some(lit);
    }

    /// Starts a fade the other way that is too slow to see. It stops the logo
    /// where it is, and makes heading `toward` a change, which a fade needs.
    fn turn_round(&mut self, toward: bool, awake: bool) {
        self.duration(HOLD_SECONDS);
        self.heading(!toward, awake);
    }

    /// Fade toward lit or dark over `time`.
    fn fade(&mut self, lit: bool, time: Duration, awake: bool) {
        if self.heading != Some(!lit) {
            self.turn_round(lit, awake);
        }
        self.duration(time.as_secs_f64());
        self.heading(lit, awake);
    }

    /// The display went to sleep: the daemon now moves the logo itself, with the
    /// automatic duration rather than the last one written here (LogoLight does
    /// the same), and the keyboards follow the display again.
    fn display_slept(&mut self) {
        self.heading = None;
        if self.touched {
            self.duration(0.0);
        }
        if self.keyboards == Some(true) {
            self.keyboards(false);
        }
    }

    fn display_woke(&mut self) {
        if self.keyboards == Some(false) {
            self.keyboards(true);
        }
    }

    /// Lets the logo move under a closed lid (`Logo::tell_lid`).
    fn open_lid(&mut self) -> bool {
        // A refusal has written nothing.
        let open = self.logo.tell_lid(true);
        self.lid_open |= open;
        self.touched |= open;
        open
    }

    /// Ends `open_lid`: the logo goes dark, as a closed lid has it. Once the lid
    /// has really opened the daemon has told every module so itself, and nothing
    /// is written.
    fn close_lid(&mut self) {
        if std::mem::take(&mut self.lid_open) && self.logo.lid_closed() == Some(true) {
            self.ok &= self.logo.tell_lid(false);
        }
    }

    /// Back to normal: fully lit (when the display is on), with the automatic
    /// fade duration. With the lid closed, normal is dark: a logo told the lid is
    /// open is handed back first (a held level would survive the lid) and then
    /// told it is closed. True once that is done; false while the display sleeps
    /// or a write was refused, which keeps the marker for another try.
    fn restore(&mut self) -> bool {
        if !self.touched && self.keyboards.is_none() {
            return true;
        }
        let awake = seen(self.logo);
        let reachable = awake || self.lid_open;
        // A fade toward lit may be a held one, or still under way at its own
        // duration: turn it round without moving, so relighting is a change.
        if self.heading != Some(false) && self.logo.factor().unwrap_or(1.0) < LIT {
            self.turn_round(true, awake);
        }
        self.duration(0.0);
        if reachable {
            self.heading(true, awake);
        }
        self.close_lid();
        self.ok && reachable
    }
}

/// The file that says a blink may have left the logo dark.
pub struct Marker(Option<PathBuf>);

impl Marker {
    fn named(name: &str) -> Self {
        Marker(dirs::config_dir().map(|d| d.join("Codeman").join(name)))
    }

    fn default_location() -> Self {
        Self::named("logo-fade")
    }

    /// The first version's marker, which meant the logo may have been left
    /// switched off.
    fn legacy_location() -> Self {
        Self::named("logo-blink")
    }

    /// Writes the marker, holding this process's ID: LogoLight steps aside while
    /// it names a running Codeman.
    fn set(&self) -> bool {
        let Some(path) = &self.0 else { return false };
        path.parent().is_some_and(|dir| std::fs::create_dir_all(dir).is_ok())
            && std::fs::write(path, format!("{}\n", std::process::id())).is_ok()
    }

    fn clear(&self) {
        if let Some(path) = &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }

    fn is_set(&self) -> bool {
        self.0.as_ref().is_some_and(|path| path.exists())
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Ended {
    /// `wait` said stop, and the logo is back to normal.
    Stopped,
    /// The logo is not ours to blink, or stopped doing what it is told.
    Declined,
}


/// `blink`, giving a LogoLight that steps aside `grace` to pause before the
/// first write. Also answers whether the marker went down: LogoLight was then
/// paused until this blink's end, and stays so for a moment (`LOAN_LINGER`).
fn blink_after(
    logo: &impl Logo,
    marker: &Marker,
    moves: &[Move],
    grace: Duration,
    mut wait: impl FnMut(Duration) -> bool,
) -> (Ended, bool) {
    if moves.is_empty() || logo.mode() != Some(MODE_AUTO) || logo.driven_elsewhere() {
        return (Ended::Declined, false);
    }
    let mut fader = Fader::new(logo);
    let mut lid = Lid::default();
    let mut ended = Ended::Stopped;
    let mut asleep = false;
    let mut claimed = false;
    let mut next = 0;
    'blink: loop {
        let step = moves[next % moves.len()];
        let awake = seen(logo);
        // Every cycle starts with a fall: the moment to check that the logo is
        // still the agents' and can be seen.
        if !step.lit {
            if logo.mode() != Some(MODE_AUTO) || logo.driven_elsewhere() {
                ended = Ended::Declined;
                break;
            }
            if awake {
                if asleep {
                    fader.display_woke();
                    asleep = false;
                }
                if std::mem::take(&mut fader.lid_open) {
                    // The daemon told every module itself when the lid opened.
                    note(logo, "the lid opened");
                }
                lid = Lid::default();
            } else {
                if !asleep {
                    fader.display_slept();
                    asleep = true;
                }
                match look_at_lid(logo, &mut fader, &mut lid) {
                    LidLook::Go => {}
                    LidLook::Tell => {
                        // Telling the lid is a write, and may be the blink's first.
                        if !claimed {
                            if let Some(end) = claim(logo, marker, grace, &mut wait) {
                                ended = end;
                                break;
                            }
                            claimed = true;
                        }
                        if !fader.open_lid() {
                            lid.report(logo, LidStatus::NoKeyboards);
                            if wait(NOT_LIT_RECHECK) {
                                break;
                            }
                            continue;
                        }
                        note(logo, "the lid is closed: told the logo it is open");
                    }
                    LidLook::Wait(time) => {
                        if wait(time) {
                            break;
                        }
                        continue;
                    }
                }
            }
        }
        if !claimed {
            // Only now, so a LogoLight is not paused for a blink that is waiting
            // for the display.
            if let Some(end) = claim(logo, marker, grace, &mut wait) {
                ended = end;
                break;
            }
            claimed = true;
        }
        let proving = step.lit && fader.lid_open && !lid.proven;
        let from_dark = step.lit && logo.factor().is_some_and(|factor| factor <= 0.0);
        // With the display off the keyboards are not touched: under a closed lid
        // they stay dark.
        fader.fade(step.lit, step.fade, awake);
        if !fader.ok {
            ended = Ended::Declined;
            break;
        }
        let mut left = step.wait;
        if from_dark || proving {
            // Held back until the display shows a frame: time the light from when
            // it moves, so a held-back rise lengthens the dark, not shortens the light.
            let (gate, still) = if proving {
                (LID_PROOF_WAIT, LID_MOVED)
            } else {
                (GATE_WAIT, 0.0)
            };
            let mut waited = Duration::ZERO;
            while waited < gate && logo.factor().is_some_and(|factor| factor <= still) {
                if wait(RISE_POLL) {
                    break 'blink;
                }
                waited += RISE_POLL;
            }
            if proving {
                lid.proved(logo, logo.factor().is_some_and(|factor| factor > LID_MOVED));
            }
            left = left.saturating_sub(START_LATENCY);
        }
        if wait(left) {
            break;
        }
        next += 1;
    }
    if fader.restore() {
        marker.clear();
    }
    (ended, claimed)
}

/// Puts the marker down, right before a blink's first write, and gives a
/// LogoLight that steps aside `grace` to see it and pause. Some if the blink
/// ends here: the marker could not be written, or `wait` said stop.
fn claim(logo: &impl Logo, marker: &Marker, grace: Duration, wait: &mut impl FnMut(Duration) -> bool) -> Option<Ended> {
    if !marker.set() {
        return Some(Ended::Declined);
    }
    (!grace.is_zero() && logo.steps_aside_elsewhere() && wait(grace)).then_some(Ended::Stopped)
}

/// The built-in display can be seen: it is on, and the lid sensor does not say
/// closed. A closed lid counts as closed even when the display list still has the
/// built-in display awake.
fn seen(logo: &impl Logo) -> bool {
    logo.display_awake() && logo.lid_closed() != Some(true)
}

/// What a closed lid has shown during one blink.
#[derive(Debug, Default)]
struct Lid {
    /// The logo moved under it since it was last told the lid is open.
    proven: bool,
    /// Rises in a row that did not move it.
    failed: u32,
    /// Looks since the last try, once `LID_TRIES` rises failed.
    waited: u32,
    /// Looks at a lid the daemon has not handled yet.
    unhandled: u32,
    /// The last status written, so it is written once per change.
    status: Option<LidStatus>,
}

impl Lid {
    fn report(&mut self, logo: &impl Logo, status: LidStatus) {
        if self.status != Some(status) {
            self.status = Some(status);
            logo.lid_status(status);
            note(logo, status.text());
        }
    }

    /// A rise under the closed lid moved the logo, or did not.
    fn proved(&mut self, logo: &impl Logo, moved: bool) {
        if moved {
            self.proven = true;
            self.failed = 0;
            self.waited = 0;
            self.report(logo, LidStatus::Blinking);
        } else {
            self.failed += 1;
            if self.failed >= LID_TRIES {
                self.report(logo, LidStatus::StayedDark);
            } else {
                note(logo, "the logo did not rise under the closed lid");
            }
        }
    }
}

/// What to do about the lid at the start of a cycle with the built-in display
/// out of sight.
#[derive(Debug, PartialEq)]
enum LidLook {
    /// The logo was told the lid is open, and nothing says otherwise: blink on.
    Go,
    /// Tell the logo the lid is open (again), then blink on.
    Tell,
    /// Nothing to blink for now: look again after this long.
    Wait(Duration),
}

/// Never while the display only sleeps (the lid is open), nor on battery. The
/// logo is told the lid is open once the daemon has handled the closed lid, and
/// again when it is found dark where the blink has it lit, or when a rise did
/// not move it: a few times in a row, then every half minute.
fn look_at_lid<'a, L: Logo>(logo: &'a L, fader: &mut Fader<'a, L>, lid: &mut Lid) -> LidLook {
    match logo.lid_closed() {
        Some(true) => {}
        Some(false) => {
            // The display sleeps with the lid open; an override ended when it opened.
            fader.lid_open = false;
            *lid = Lid::default();
            return LidLook::Wait(NOT_LIT_RECHECK);
        }
        None => {
            lid.report(logo, LidStatus::NoLidSensor);
            return LidLook::Wait(NOT_LIT_RECHECK);
        }
    }
    if logo.on_battery() {
        // Unplugged under the lid: the logo goes dark, and the Mac to sleep.
        fader.close_lid();
        let status = lid.status;
        *lid = Lid {
            status,
            ..Lid::default()
        };
        lid.report(logo, LidStatus::OnBattery);
        return LidLook::Wait(NOT_LIT_RECHECK);
    }
    if fader.lid_open {
        if lid.proven {
            // Every cycle ends lit, so dark here is not the blink's doing: the
            // daemon sent the real lid state again (a display or a keyboard came up).
            if !logo.factor().is_some_and(|factor| factor <= LID_MOVED) {
                return LidLook::Go;
            }
            note(logo, "the logo went dark under the closed lid");
            lid.proven = false;
        } else if lid.failed == 0 {
            return LidLook::Go;
        }
    } else if logo.lid_handled() == Some(false) && lid.unhandled < LID_HANDLED_LOOKS {
        // The daemon's own update for this lid is still to come, and would undo ours.
        lid.unhandled += 1;
        return LidLook::Wait(LOOK_EVERY);
    }
    if lid.failed >= LID_TRIES {
        lid.waited += 1;
        if lid.waited < LID_RETRY_LOOKS {
            return LidLook::Wait(NOT_LIT_RECHECK);
        }
        lid.waited = 0;
    }
    LidLook::Tell
}

/// A line on stderr about the closed lid, which `open -a Codeman --stderr <file>`
/// keeps: how blinking under it is checked on a real Mac.
fn note(logo: &impl Logo, text: &str) {
    // Not eprintln!, which panics on a failed write, and the child has
    // `panic = "abort"`: a broken stderr must not stop the blink mid-pattern.
    let _ = writeln!(std::io::stderr().lock(), "codeman logo: {text} ({})", logo.describe());
}

/// Put back a logo that a blink could not finish with.
pub fn recover(logo: &impl Logo, marker: &Marker, legacy: &Marker) {
    // The first version blinked by switching the setting off, so with its marker
    // a logo switched off is its doing.
    if legacy.is_set() && (logo.mode() != Some(MODE_OFF) || logo.set_mode(MODE_AUTO)) {
        legacy.clear();
    }
    if marker.is_set() {
        let mut fader = Fader::new(logo);
        // Which way it heads is not known: `restore` turns it round first.
        fader.touched = true;
        // A child killed with the lid closed may have told the logo it is open.
        // With a LogoLight running the lid is its to tell: it may be lighting
        // the logo under it (Lit with Lid Closed), and nothing here would make it
        // tell the logo again.
        fader.lid_open = logo.lid_closed() == Some(true) && !logo.driven_elsewhere() && !logo.steps_aside_elsewhere();
        if fader.restore() {
            marker.clear();
        }
    }
}

/// An answer that only changes once the new one has held for `SETTLE`.
struct Settled<T> {
    answer: T,
    latest: T,
    changed_at: Instant,
}

impl<T: Copy + PartialEq> Settled<T> {
    fn new(answer: T, now: Instant) -> Self {
        Settled {
            answer,
            latest: answer,
            changed_at: now,
        }
    }

    fn update(&mut self, latest: T, now: Instant) -> T {
        if latest != self.latest {
            self.latest = latest;
            self.changed_at = now;
        }
        if now.duration_since(self.changed_at) >= SETTLE {
            self.answer = latest;
        }
        self.answer
    }
}

/// What the child goes by.
trait Signals {
    /// Sleep this long; true if the app went away, right when it did.
    fn wait(&mut self, time: Duration) -> bool;
    fn activity(&self) -> Activity;
    fn now(&self) -> Instant;
    /// The Mac slept since this was last asked.
    fn slept(&mut self) -> bool {
        false
    }
}

/// The child's life: show what the agents are doing, until the app goes away. A
/// change of state ends the blink that is running, which puts the logo back to
/// normal, and the next look starts the new one.
fn watch(logo: &impl Logo, marker: &Marker, styles: BlinkStyles, signals: &mut impl Signals) {
    let mut settled = Settled::new(BlinkStyle::Off, signals.now());
    let mut declined = false;
    // What the menu line was last told from here, and when the lid is next read.
    let mut said: Option<LidStatus> = None;
    let mut lid_look_due = signals.now();
    // When the last blink that had its marker down ended.
    let mut released: Option<Instant> = None;
    loop {
        if signals.wait(LOOK_EVERY) {
            return;
        }
        if signals.slept() && logo.lid_closed() == Some(true) {
            logo.lid_status(LidStatus::Slept);
            said = Some(LidStatus::Slept);
        }
        let style = settled.update(styles.pick(signals.activity()), signals.now());
        if style == BlinkStyle::Off {
            declined = false;
        }
        if style == BlinkStyle::Off || declined {
            // No blink runs: if the lid is closed, the menu line says why.
            if signals.now() >= lid_look_due {
                lid_look_due = signals.now() + NOT_LIT_RECHECK;
                if logo.lid_closed() == Some(true) {
                    let why = if style == BlinkStyle::Off {
                        LidStatus::Idle
                    } else if logo.mode() != Some(MODE_AUTO) {
                        LidStatus::SwitchedOff
                    } else if logo.driven_elsewhere() {
                        LidStatus::LogoLight
                    } else {
                        LidStatus::Refused
                    };
                    if said != Some(why) && said != Some(LidStatus::Slept) {
                        logo.lid_status(why);
                        note(logo, why.text());
                    }
                    said = Some(why);
                }
            }
            continue;
        }
        let mut app_gone = false;
        let grace = match released {
            Some(at) if signals.now().duration_since(at) < LOAN_LINGER => Duration::ZERO,
            _ => LOAN_GRACE,
        };
        let (ended, claimed) = blink_after(logo, marker, &style.moves(), grace, |time| {
            let deadline = signals.now() + time;
            loop {
                let left = deadline.saturating_duration_since(signals.now());
                if left.is_zero() {
                    return false;
                }
                if signals.wait(left.min(LOOK_EVERY)) {
                    app_gone = true;
                    return true;
                }
                if signals.slept() && logo.lid_closed() == Some(true) {
                    logo.lid_status(LidStatus::Slept);
                }
                if settled.update(styles.pick(signals.activity()), signals.now()) != style {
                    return true;
                }
            }
        });
        if app_gone {
            return;
        }
        declined = ended == Ended::Declined;
        released = claimed.then(|| signals.now());
        // The blink may have said something since: say it again once it ends.
        said = None;
        lid_look_due = signals.now();
    }
}

/// The one line the app writes to the child: every open server tab, each with
/// its login, and the styles. The logo shows the most urgent state of all of
/// them together.
#[derive(Serialize, Deserialize, PartialEq)]
struct Connection {
    servers: Vec<Target>,
    styles: BlinkStyles,
}

/// One server the child asks.
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Debug)]
pub struct Target {
    pub server: String,
    pub authorization: Option<String>,
}

/// What several servers' agents do together: each state holds when it holds on
/// any of them.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn merged(all: &[Activity]) -> Activity {
    all.iter().fold(Activity::default(), |acc, a| Activity {
        working: acc.working || a.working,
        waiting: acc.waiting || a.waiting,
        needs_you: acc.needs_you || a.needs_you,
    })
}

/// The app's side: the pipe to the child, which is all there is to it.
#[derive(Default)]
pub struct Watcher {
    current: Option<(Connection, ChildStdin)>,
}

impl Watcher {
    /// A child runs.
    pub fn watching(&self) -> bool {
        self.current.is_some()
    }

    /// Watch these servers with their logins in these styles, or nothing (an
    /// empty list is nothing too). A child for anything else ends first: its
    /// pipe closes with the old value. It is back to normal well before the
    /// next child looks, which takes `SETTLE`.
    pub fn sync(&mut self, want: Option<(Vec<Target>, BlinkStyles)>) {
        let want = want
            .filter(|(servers, _)| !servers.is_empty())
            .map(|(servers, styles)| Connection { servers, styles });
        let same = match (&self.current, &want) {
            (Some((now, _)), Some(want)) => now == want,
            (None, None) => true,
            _ => false,
        };
        if same {
            return;
        }
        self.current = want.and_then(spawn_child);
    }
}

fn spawn_child(connection: Connection) -> Option<(Connection, ChildStdin)> {
    let exe = std::env::current_exe().ok()?;
    let mut child = Command::new(exe)
        .arg(BLINK_ARG)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdin = child.stdin.take()?;
    let line = serde_json::to_string(&connection).ok()? + "\n";
    stdin.write_all(line.as_bytes()).ok()?;
    // It ends by itself once the pipe closes. This only collects it.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Some((connection, stdin))
}

/// Where the child leaves what the closed lid did last (`Logo::lid_status`):
/// next to the app's settings, like the marker.
fn lid_status_path() -> Option<PathBuf> {
    dirs::config_dir().map(|dir| dir.join("Codeman").join("logo-lid"))
}

/// The line under View > Blink Apple Logo while no child runs.
pub const LID_NOT_WATCHED: &str = "Lid Closed: not watched (Blink Apple Logo off, or no server open)";

/// The line under View > Blink Apple Logo.
pub fn lid_status_line() -> String {
    let last = lid_status_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| text.lines().next().map(str::to_owned))
        .filter(|line| !line.is_empty());
    format!("Lid Closed: {}", last.as_deref().unwrap_or("not seen yet"))
}

/// Calls `changed` with the line whenever the child writes a new one. A thread
/// that reads one small file every two seconds, for the life of the app.
pub fn watch_lid_status(changed: impl Fn(String) + Send + 'static) {
    std::thread::spawn(move || {
        let mut shown = lid_status_line();
        loop {
            std::thread::sleep(Duration::from_secs(2));
            let line = lid_status_line();
            if line != shown {
                shown = line;
                changed(shown.clone());
            }
        }
    });
}

#[cfg(target_os = "macos")]
pub use system::{available, blink_main, clock, driven_elsewhere, recover_at_launch, switched_off};

#[cfg(not(target_os = "macos"))]
pub fn available() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn blink_main() -> ! {
    std::process::exit(0)
}

#[cfg(not(target_os = "macos"))]
pub fn recover_at_launch() {}

#[cfg(not(target_os = "macos"))]
pub fn switched_off() -> bool {
    false
}

#[cfg(not(target_os = "macos"))]
pub fn driven_elsewhere() -> bool {
    false
}

#[cfg(target_os = "macos")]
mod system {
    use super::{recover, watch, Connection, LidStatus, Logo, Marker, Signals, MODE_OFF};
    use crate::agents::{Activity, Poll, Poller, POLL_EVERY};
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{msg_send, sel};
    use objc2_foundation::{ns_string, NSBundle, NSDictionary, NSNumber, NSString};
    use std::ffi::{c_char, c_void};
    use std::io::Read;
    use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use url::Url;

    /// The process name of the other app that drives the logo this way.
    const LOGOLIGHT: &[u8] = b"LogoLight";

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGGetOnlineDisplayList(max_displays: u32, displays: *mut u32, count: *mut u32) -> i32;
        fn CGDisplayIsBuiltin(display: u32) -> u32;
        fn CGDisplayIsAsleep(display: u32) -> u32;
    }

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> *const c_void;
        fn IOPSGetProvidingPowerSourceType(snapshot: *const c_void) -> *const c_void;
        fn IOServiceMatching(name: *const c_char) -> *mut c_void;
        fn IOServiceGetMatchingService(main_port: u32, matching: *mut c_void) -> u32;
        fn IORegistryEntryCreateCFProperty(
            entry: u32,
            key: *const c_void,
            allocator: *const c_void,
            options: u32,
        ) -> *const c_void;
        fn IOObjectRelease(object: u32) -> i32;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(object: *const c_void);
        fn CFGetTypeID(object: *const c_void) -> usize;
        fn CFBooleanGetTypeID() -> usize;
        fn CFBooleanGetValue(boolean: *const c_void) -> u8;
    }

    struct SystemLogo {
        client: Retained<AnyObject>,
        /// The keyboard backlights, for telling them apart from the logo. Empty if
        /// this macOS has no way to: the keyboard then dims with each dark beat.
        keyboards: Vec<u64>,
        /// The client can tell one display alone (`setProperty:withKey:andDisplay:`).
        per_display: bool,
    }

    impl SystemLogo {
        /// The framework is private, so it is looked up at run time and never
        /// linked: on a macOS without it this is None, not a failed launch.
        fn open() -> Option<Self> {
            autoreleasepool(|_| {
                let path = ns_string!("/System/Library/PrivateFrameworks/CoreBrightness.framework");
                let bundle = NSBundle::bundleWithPath(path)?;
                // SAFETY: an Apple system framework, which every process that
                // shows a window has mapped already; it runs no code of ours.
                if !unsafe { bundle.load() } {
                    return None;
                }
                let class = AnyClass::get(c"BrightnessSystemClient")?;
                let answers = class.instance_method(sel!(copyPropertyForKey:)).is_some()
                    && class.instance_method(sel!(setProperty:forKey:)).is_some();
                if !answers {
                    return None;
                }
                // SAFETY: `new` is NSObject's, and the class was checked above.
                let client: Option<Retained<AnyObject>> = unsafe { msg_send![class, new] };
                let keyboards = if class.instance_method(sel!(setProperty:withKey:keyboardID:)).is_some() {
                    keyboard_ids()
                } else {
                    Vec::new()
                };
                let per_display = class.instance_method(sel!(setProperty:withKey:andDisplay:)).is_some();
                client.map(|client| SystemLogo {
                    client,
                    keyboards,
                    per_display,
                })
            })
        }

        /// The displays the daemon has a container for (`CBDisplayList`), read
        /// each time since displays come and go. The IDs are CoreGraphics's.
        fn display_ids(&self) -> Vec<u64> {
            let Some(list) = self.property(ns_string!("CBDisplayList")) else {
                return Vec::new();
            };
            let Some(list) = list.downcast_ref::<NSDictionary>() else {
                return Vec::new();
            };
            // SAFETY: an NSDictionary answers objectForKey:, with nil for a key it
            // does not have.
            let ids: Option<Retained<AnyObject>> =
                unsafe { msg_send![list, objectForKey: ns_string!("CBDisplayDeviceIDs")] };
            ids.map_or(Vec::new(), |ids| numbers(&ids))
        }

        fn property(&self, key: &NSString) -> Option<Retained<AnyObject>> {
            // SAFETY: the method was checked in `open`. It takes a string and
            // answers an owned object or nil.
            unsafe { msg_send![&*self.client, copyPropertyForKey: key] }
        }

        fn set(&self, value: &NSNumber, key: &NSString) -> bool {
            // SAFETY: the method was checked in `open`. It takes an object and a
            // string and answers a BOOL, which says the message was delivered.
            unsafe { msg_send![&*self.client, setProperty: value, forKey: key] }
        }

        /// A number in `LEPWMState`.
        fn pwm(&self, key: &NSString) -> Option<f64> {
            let state = self.property(ns_string!("LEPWMState"))?;
            let state = state.downcast_ref::<NSDictionary>()?;
            // SAFETY: an NSDictionary answers objectForKey:, with nil for a key it
            // does not have.
            let value: Option<Retained<AnyObject>> = unsafe { msg_send![state, objectForKey: key] };
            Some(value?.downcast_ref::<NSNumber>()?.as_f64())
        }
    }

    /// The IDs of the keyboard backlights, from CoreBrightness's own client for them.
    fn keyboard_ids() -> Vec<u64> {
        let Some(class) = AnyClass::get(c"KeyboardBrightnessClient") else {
            return Vec::new();
        };
        if class.instance_method(sel!(copyKeyboardBacklightIDs)).is_none() {
            return Vec::new();
        }
        // SAFETY: `new` is NSObject's, and the class was checked above.
        let Some(client): Option<Retained<AnyObject>> = (unsafe { msg_send![class, new] }) else {
            return Vec::new();
        };
        // SAFETY: checked above; a "copy" method, so it answers an owned array or nil.
        let Some(ids): Option<Retained<AnyObject>> = (unsafe { msg_send![&*client, copyKeyboardBacklightIDs] }) else {
            return Vec::new();
        };
        numbers(&ids)
    }

    /// The numbers in an array, or none if it is not an array.
    fn numbers(ids: &AnyObject) -> Vec<u64> {
        // SAFETY: an array answers count and objectAtIndex: below its count; it is
        // checked to be one first.
        let is_array: Bool = unsafe { msg_send![ids, isKindOfClass: AnyClass::get(c"NSArray")] };
        if !is_array.as_bool() {
            return Vec::new();
        }
        let count: usize = unsafe { msg_send![ids, count] };
        (0..count)
            .filter_map(|i| {
                let id: Option<Retained<AnyObject>> = unsafe { msg_send![ids, objectAtIndex: i] };
                Some(id?.downcast_ref::<NSNumber>()?.as_u64())
            })
            .collect()
    }

    impl Logo for SystemLogo {
        fn mode(&self) -> Option<i64> {
            autoreleasepool(|_| {
                let value = self.property(ns_string!("LEBacklightMode"))?;
                Some(value.downcast_ref::<NSNumber>()?.as_i64())
            })
        }

        fn set_mode(&self, mode: i64) -> bool {
            autoreleasepool(|_| self.set(&NSNumber::new_i64(mode), ns_string!("LEBacklightMode")))
        }

        fn factor(&self) -> Option<f64> {
            autoreleasepool(|_| self.pwm(ns_string!("Factor")))
        }

        fn set_fade_duration(&self, seconds: f64) -> bool {
            autoreleasepool(|_| {
                self.set(
                    &NSNumber::new_f64(seconds.max(0.0)),
                    ns_string!("LEPWMFactorFadeDuration"),
                )
            })
        }

        fn set_heading(&self, lit: bool) -> bool {
            autoreleasepool(|_| {
                self.set(
                    &NSNumber::new_i64(if lit { 2 } else { 1 }),
                    ns_string!("DisplayLogicalState"),
                )
            })
        }

        fn set_keyboards_lit(&self, lit: bool) {
            autoreleasepool(|_| {
                let value = NSNumber::new_i64(if lit { 2 } else { 1 });
                for &id in &self.keyboards {
                    // SAFETY: the method was checked in `open`. It takes an object,
                    // a string and a 64-bit keyboard ID and answers a BOOL.
                    let _: bool = unsafe {
                        msg_send![&*self.client, setProperty: &*value, withKey: ns_string!("DisplayLogicalState"), keyboardID: id]
                    };
                }
            })
        }

        fn display_awake(&self) -> bool {
            built_in_display_awake()
        }

        fn driven_elsewhere(&self) -> bool {
            driven_elsewhere()
        }

        fn steps_aside_elsewhere(&self) -> bool {
            steps_aside_elsewhere()
        }

        fn lid_closed(&self) -> Option<bool> {
            lid_sensor()
        }

        fn lid_handled(&self) -> Option<bool> {
            autoreleasepool(|_| {
                let value = self.property(ns_string!("CBClamshellState"))?;
                Some(value.downcast_ref::<NSNumber>()?.as_bool())
            })
        }

        fn tell_lid(&self, open: bool) -> bool {
            if open && self.keyboards.is_empty() {
                return false;
            }
            autoreleasepool(|_| {
                let closed = NSNumber::new_bool(true);
                if !open {
                    return self.set(&closed, ns_string!("ClamshellUpdate"));
                }
                if !self.set(&NSNumber::new_bool(false), ns_string!("ClamshellUpdate")) {
                    return false;
                }
                // The answers below are not read: LogoLight's measured override
                // does not read them either.
                for &id in &self.keyboards {
                    // SAFETY: the method was checked in `open` (there are keyboards
                    // only if it exists). It takes an object, a string and a 64-bit
                    // keyboard ID and answers a BOOL.
                    let _: bool = unsafe {
                        msg_send![&*self.client, setProperty: &*closed, withKey: ns_string!("ClamshellUpdate"), keyboardID: id]
                    };
                }
                // Each display's own modules (brightness, True Tone) too: told the
                // lid is open, True Tone adapts an external display to the covered
                // light sensor. The logo's module is in no display's container.
                if self.per_display {
                    for id in self.display_ids() {
                        // SAFETY: the method was checked in `open`. It takes an object,
                        // a string and a 64-bit display ID and answers a BOOL.
                        let _: bool = unsafe {
                            msg_send![&*self.client, setProperty: &*closed, withKey: ns_string!("ClamshellUpdate"), andDisplay: id]
                        };
                    }
                }
                true
            })
        }

        fn lid_status(&self, status: LidStatus) {
            let text = format!("{} ({})\n{}\n", status.text(), clock(), self.describe());
            if let Some(path) = super::lid_status_path() {
                let tmp = path.with_extension("tmp");
                // Written whole and renamed, so the app never reads half of it.
                let written = path.parent().is_some_and(|dir| std::fs::create_dir_all(dir).is_ok())
                    && std::fs::write(&tmp, text).is_ok();
                if written {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
        }

        fn on_battery(&self) -> bool {
            on_battery()
        }

        fn describe(&self) -> String {
            autoreleasepool(|_| {
                format!(
                    "factor {:?}, FinalNits {:?}, lid sensor {:?}, CBClamshellState {:?}, built-in display on {}, other displays on {}, displays told {:?}, on battery {}",
                    self.pwm(ns_string!("Factor")),
                    self.pwm(ns_string!("FinalNits")),
                    lid_sensor(),
                    self.lid_handled(),
                    built_in_display_awake(),
                    other_displays_awake(),
                    self.per_display.then(|| self.display_ids()),
                    on_battery()
                )
            })
        }
    }

    /// The lid sensor: `AppleClamshellState` on the power management root, the
    /// same entry Keep This Mac Awake reads to tell a MacBook.
    fn lid_sensor() -> Option<bool> {
        let key = NSString::from_str("AppleClamshellState");
        // SAFETY: IOServiceMatching returns a dictionary that
        // IOServiceGetMatchingService consumes; the service is released below.
        // IORegistryEntryCreateCFProperty returns an owned CFTypeRef or NULL, takes
        // the NSString as its toll-free bridged CFString, and is released here; its
        // type is checked before it is read as a CFBoolean.
        unsafe {
            let matching = IOServiceMatching(c"IOPMrootDomain".as_ptr());
            if matching.is_null() {
                return None;
            }
            let root = IOServiceGetMatchingService(0, matching);
            if root == 0 {
                return None;
            }
            let value = IORegistryEntryCreateCFProperty(root, Retained::as_ptr(&key).cast(), std::ptr::null(), 0);
            IOObjectRelease(root);
            if value.is_null() {
                return None;
            }
            let closed = (CFGetTypeID(value) == CFBooleanGetTypeID()).then(|| CFBooleanGetValue(value) != 0);
            CFRelease(value);
            closed
        }
    }

    /// The local time as hours and minutes, for the status line (the lid keeper's
    /// too, lid_awake.rs).
    pub fn clock() -> String {
        // SAFETY: time(NULL) answers the time; localtime_r fills the struct it is
        // given and answers NULL on failure.
        unsafe {
            let now = libc::time(std::ptr::null_mut());
            let mut tm: libc::tm = std::mem::zeroed();
            if libc::localtime_r(&now, &mut tm).is_null() {
                return String::new();
            }
            format!("{:02}:{:02}", tm.tm_hour, tm.tm_min)
        }
    }

    /// How many displays other than the built-in one are on (an external display
    /// that sleeps does not count).
    fn other_displays_awake() -> usize {
        let mut displays = [0u32; 16];
        let mut count = 0u32;
        // SAFETY: the buffer holds 16 IDs and the call is told so.
        if unsafe { CGGetOnlineDisplayList(16, displays.as_mut_ptr(), &mut count) } != 0 {
            return 0;
        }
        displays[..(count as usize).min(displays.len())]
            .iter()
            // SAFETY: both take any display ID and answer a boolean.
            .filter(|&&display| unsafe { CGDisplayIsBuiltin(display) == 0 && CGDisplayIsAsleep(display) == 0 })
            .count()
    }

    /// "Battery Power" as the source in use; "AC Power", "UPS Power" and no
    /// answer count as the adapter. The same reading as Keep This Mac Awake's.
    fn on_battery() -> bool {
        // SAFETY: IOPSCopyPowerSourcesInfo returns an owned CFTypeRef or NULL,
        // released below. IOPSGetProvidingPowerSourceType returns a CFStringRef
        // owned by that snapshot (the Get rule), read before the release; a
        // CFString is toll-free bridged to NSString.
        unsafe {
            let snapshot = IOPSCopyPowerSourcesInfo();
            if snapshot.is_null() {
                return false;
            }
            let kind = IOPSGetProvidingPowerSourceType(snapshot);
            let battery = !kind.is_null() && (*kind.cast::<NSString>()).to_string() == "Battery Power";
            CFRelease(snapshot);
            battery
        }
    }

    /// Whether the built-in display is on. A closed lid takes it off the list.
    /// If the list cannot be had, the answer is yes: the logo is then blinked as
    /// before there was a check.
    fn built_in_display_awake() -> bool {
        let mut displays = [0u32; 16];
        let mut count = 0u32;
        // SAFETY: the buffer holds 16 IDs and the call is told so.
        if unsafe { CGGetOnlineDisplayList(16, displays.as_mut_ptr(), &mut count) } != 0 {
            return true;
        }
        let online = &displays[..(count as usize).min(displays.len())];
        // SAFETY: both take any display ID and answer a boolean.
        online
            .iter()
            .find(|&&display| unsafe { CGDisplayIsBuiltin(display) } != 0)
            .is_some_and(|&display| unsafe { CGDisplayIsAsleep(display) } == 0)
    }

    /// Whether a LogoLight runs that drives the logo with the same fades and
    /// would fight a blink: one from before it learnt to step aside.
    pub fn driven_elsewhere() -> bool {
        logolight() == Some(false)
    }

    /// Whether a LogoLight runs that steps aside while the marker says a blink
    /// runs (`LogoLightStepsAsideForCodeman` in its Info.plist).
    pub fn steps_aside_elsewhere() -> bool {
        logolight() == Some(true)
    }

    /// LogoLight's own key for its side of the contract (its `CodemanLoan`).
    const STEPS_ASIDE_KEY: &str = "LogoLightStepsAsideForCodeman";

    /// Whether LogoLight runs (None if not), and if so whether it steps aside.
    /// Its Info.plist is read once per process: an update relaunches it.
    fn logolight() -> Option<bool> {
        static SEEN: Mutex<Option<(libc::pid_t, bool)>> = Mutex::new(None);
        let pid = find(LOGOLIGHT)?;
        if let Some((seen, answer)) = SEEN.lock().ok().and_then(|seen| *seen) {
            if seen == pid {
                return Some(answer);
            }
        }
        let answer = steps_aside(pid);
        if let Ok(mut seen) = SEEN.lock() {
            *seen = Some((pid, answer));
        }
        Some(answer)
    }

    /// Whether the app bundle this process runs from says it steps aside. Read
    /// from the file each time, never through NSBundle, which keeps what it read
    /// for a path for the life of this process.
    fn steps_aside(pid: libc::pid_t) -> bool {
        let mut path = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
        // SAFETY: the buffer is as long as the call is told, and the answer is
        // how much of it the path filled.
        let len = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
        let Some(path) = usize::try_from(len)
            .ok()
            .and_then(|len| std::str::from_utf8(&path[..len]).ok())
        else {
            return false;
        };
        let Some(app) = std::path::Path::new(path)
            .ancestors()
            .find(|dir| dir.extension().is_some_and(|ext| ext == "app"))
        else {
            return false;
        };
        let info = app.join("Contents").join("Info.plist");
        let Some(info) = info.to_str() else {
            return false;
        };
        autoreleasepool(|_| {
            let Some(class) = AnyClass::get(c"NSDictionary") else {
                return false;
            };
            let info = NSString::from_str(info);
            // SAFETY: NSDictionary's class method takes a path and answers the
            // property list there (XML or binary), or nil.
            let plist: Option<Retained<AnyObject>> = unsafe { msg_send![class, dictionaryWithContentsOfFile: &*info] };
            let Some(plist) = plist else { return false };
            let Some(plist) = plist.downcast_ref::<NSDictionary>() else {
                return false;
            };
            let key = NSString::from_str(STEPS_ASIDE_KEY);
            // SAFETY: an NSDictionary answers objectForKey:, with nil for a key it
            // does not have.
            let value: Option<Retained<AnyObject>> = unsafe { msg_send![plist, objectForKey: &*key] };
            value.and_then(|value| value.downcast_ref::<NSNumber>().map(|n| n.as_i64() >= 1)) == Some(true)
        })
    }

    /// The first process of this name (the name the kernel keeps, at most 32
    /// bytes, which LogoLight's is well inside).
    fn find(wanted: &[u8]) -> Option<libc::pid_t> {
        // SAFETY: with no buffer it answers how many processes there are.
        let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count <= 0 {
            return None;
        }
        let mut pids = vec![0 as libc::pid_t; count as usize + 32];
        let bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
        // SAFETY: the buffer is `bytes` long, and the answer is how many it filled.
        let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        pids.truncate(filled.max(0) as usize);
        pids.into_iter().find(|&pid| {
            let mut name = [0u8; 64];
            // SAFETY: the buffer is 64 bytes, and the answer is the name's length.
            let len = unsafe { libc::proc_name(pid, name.as_mut_ptr().cast(), name.len() as u32) };
            len > 0 && name.get(..len as usize) == Some(wanted)
        })
    }

    /// Whether this Mac has a logo the app can drive. Asked once: the answer
    /// is the hardware's and takes a few milliseconds.
    pub fn available() -> bool {
        static AVAILABLE: OnceLock<bool> = OnceLock::new();
        *AVAILABLE.get_or_init(|| SystemLogo::open().is_some_and(|logo| logo.mode().is_some()))
    }

    /// The user (or anything else that is not a blink) has the logo off.
    pub fn switched_off() -> bool {
        SystemLogo::open().is_some_and(|logo| logo.mode() == Some(MODE_OFF))
    }

    pub fn recover_at_launch() {
        let (marker, legacy) = (Marker::default_location(), Marker::legacy_location());
        if marker.is_set() || legacy.is_set() {
            if let Some(logo) = SystemLogo::open() {
                recover(&logo, &marker, &legacy);
            }
        }
    }

    struct Live {
        pipe_closed: Receiver<()>,
        activity: Arc<Mutex<Activity>>,
        slept: bool,
    }

    /// More wall-clock time than this, past the monotonic time, in one wait means
    /// the Mac slept: `Instant` stops while it sleeps, the wall clock does not.
    const SLEPT_GAP: Duration = Duration::from_secs(10);

    impl Signals for Live {
        fn wait(&mut self, time: Duration) -> bool {
            let (wall, monotonic) = (std::time::SystemTime::now(), Instant::now());
            let gone = !matches!(self.pipe_closed.recv_timeout(time), Err(RecvTimeoutError::Timeout));
            if wall.elapsed().unwrap_or_default() > monotonic.elapsed() + SLEPT_GAP {
                self.slept = true;
            }
            gone
        }

        fn slept(&mut self) -> bool {
            std::mem::take(&mut self.slept)
        }

        fn activity(&self) -> Activity {
            self.activity.lock().map_or(Activity::default(), |activity| *activity)
        }

        fn now(&self) -> Instant {
            Instant::now()
        }
    }

    /// Runs for the life of the child, one per server. A server that does not
    /// answer counts as nothing going on, and one that refuses the login is
    /// never asked again. Each writes its own slot, and `shared` is what all of
    /// them say together (`merged`).
    fn poll_until_refused(mut poller: Poller, index: usize, slots: &Mutex<Vec<Activity>>, shared: &Mutex<Activity>) {
        loop {
            let poll = poller.poll();
            let seen = match poll {
                Poll::Seen(seen) => seen,
                _ => Activity::default(),
            };
            let all = slots.lock().ok().map(|mut slots| {
                if let Some(slot) = slots.get_mut(index) {
                    *slot = seen;
                }
                super::merged(&slots)
            });
            if let (Some(all), Ok(mut activity)) = (all, shared.lock()) {
                *activity = all;
            }
            if poll == Poll::Refused {
                return;
            }
            std::thread::sleep(POLL_EVERY);
        }
    }

    /// The child process. It ends when the pipe from the app closes, and the
    /// signals that would end it sooner are ignored, because they arrive
    /// together with the app's own end (a logout, Ctrl-C on a terminal that
    /// started the app) and could land in a dark phase.
    pub fn blink_main() -> ! {
        // SAFETY: `signal` with SIG_IGN, before any other thread exists.
        unsafe {
            for signal in [libc::SIGHUP, libc::SIGINT, libc::SIGTERM] {
                libc::signal(signal, libc::SIG_IGN);
            }
        }
        let mut line = String::new();
        let connection = std::io::stdin()
            .read_line(&mut line)
            .ok()
            .and_then(|_| serde_json::from_str::<Connection>(&line).ok());
        let Some(Connection { servers, styles }) = connection else {
            std::process::exit(0);
        };
        let pollers: Vec<Poller> = servers
            .into_iter()
            .filter_map(|target| {
                Url::parse(&target.server)
                    .ok()
                    .and_then(|url| Poller::new(&url, target.authorization, styles.wants_alerts()))
            })
            .collect();
        let logo = SystemLogo::open();
        let Some(logo) = logo.filter(|_| !pollers.is_empty()) else {
            std::process::exit(0);
        };

        let (closed, pipe_closed) = mpsc::channel::<()>();
        std::thread::spawn(move || {
            let mut stdin = std::io::stdin().lock();
            let mut buf = [0u8; 64];
            while matches!(stdin.read(&mut buf), Ok(n) if n > 0) {}
            let _ = closed.send(());
        });
        let activity = Arc::new(Mutex::new(Activity::default()));
        let slots = Arc::new(Mutex::new(vec![Activity::default(); pollers.len()]));
        for (index, poller) in pollers.into_iter().enumerate() {
            let found = activity.clone();
            let slots = slots.clone();
            std::thread::spawn(move || poll_until_refused(poller, index, &slots, &found));
        }

        let mut signals = Live {
            pipe_closed,
            activity,
            slept: false,
        };
        watch(&logo, &Marker::default_location(), styles, &mut signals);
        std::process::exit(0)
    }
}
