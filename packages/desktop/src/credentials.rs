//! Saved passwords, in the macOS Keychain (service "Codeman Desktop", one item
//! per username + server). Nothing secret is ever written to the config file.
//! Windows and Linux get their stores when those builds land.
//!
//! Every Keychain call runs on ONE long-lived worker thread, never on the
//! event loop: any of them can bring up the system's access prompt (an
//! ad-hoc build's items name the previous build), and the window must keep
//! running while it is up. One serial worker rather than a thread per call,
//! because jobs must run in the order they were asked for: a delete from
//! Forget that ran after a later save of the same account would remove the
//! password that was just saved.

use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};

pub const SERVICE: &str = "Codeman Desktop";

/// What a job reports when the worker thread is gone.
const WORKER_GONE: &str = "The Keychain could not be reached.";

/// The Keychain account name for a username on a server.
pub fn account(server_url: &str, username: &str) -> String {
    format!("{username} @ {server_url}")
}

/// The password store the worker runs jobs against: the Keychain on macOS,
/// a stub elsewhere, an in-memory map in the tests.
trait Backend: Send {
    fn load(&mut self, account: &str) -> Option<String>;
    fn save(&mut self, account: &str, password: &str) -> Result<(), String>;
    fn delete(&mut self, account: &str);
}

enum Job {
    Load {
        account: String,
        reply: Sender<Option<String>>,
    },
    Save {
        account: String,
        password: String,
        reply: Sender<Result<(), String>>,
    },
    Delete {
        account: String,
    },
}

/// A handle on the Keychain worker. Start it once with [`Keychain::spawn`]
/// and clone the handle: every clone feeds the same queue, which is what
/// keeps jobs in order. The worker ends when the last handle is dropped.
#[derive(Clone)]
pub struct Keychain {
    jobs: Sender<Job>,
}

impl Keychain {
    /// Starts the worker. If the thread cannot be started, the handle still
    /// works and every call fails soft (no password, save refused).
    pub fn spawn() -> Keychain {
        start(Box::new(imp::System)).0
    }

    /// The saved password for an account. Blocks until every job queued
    /// before it has run and the Keychain has answered, which can mean
    /// waiting on the access prompt, so call it from a worker thread.
    /// `None` when nothing is saved, the item is unreadable or the worker
    /// is gone.
    pub fn load_blocking(&self, account: &str) -> Option<String> {
        let (reply, answer) = mpsc::channel();
        let job = Job::Load {
            account: account.to_owned(),
            reply,
        };
        self.jobs.send(job).ok()?;
        answer.recv().ok().flatten()
    }

    /// Saves a password, replacing any saved before. Blocks like
    /// [`Keychain::load_blocking`]; the result is the Keychain's own.
    pub fn save_blocking(&self, account: &str, password: &str) -> Result<(), String> {
        let (reply, answer) = mpsc::channel();
        let job = Job::Save {
            account: account.to_owned(),
            password: password.to_owned(),
            reply,
        };
        self.jobs.send(job).map_err(|_| WORKER_GONE.to_string())?;
        answer.recv().unwrap_or_else(|_| Err(WORKER_GONE.into()))
    }

    /// Queues the removal of an account's password and returns at once.
    /// Jobs queued after it see the account gone. Nothing happens when the
    /// worker is gone.
    pub fn delete(&self, account: &str) {
        let _ = self.jobs.send(Job::Delete {
            account: account.to_owned(),
        });
    }
}

/// Starts a worker on `backend`. The join handle is for the tests; `None`
/// when the thread could not be started, in which case the receiver went
/// down with the closure and every send fails.
fn start(backend: Box<dyn Backend>) -> (Keychain, Option<JoinHandle<()>>) {
    let (jobs, queue) = mpsc::channel();
    let worker = thread::Builder::new()
        .name("keychain".into())
        .spawn(move || run(backend, queue))
        .ok();
    (Keychain { jobs }, worker)
}

/// The worker loop: one job at a time, in the order they were sent, until
/// every handle is gone. A reply nobody waits for any more is dropped.
fn run(mut backend: Box<dyn Backend>, queue: Receiver<Job>) {
    for job in queue {
        match job {
            Job::Load { account, reply } => {
                let _ = reply.send(backend.load(&account));
            }
            Job::Save {
                account,
                password,
                reply,
            } => {
                let _ = reply.send(backend.save(&account, &password));
            }
            Job::Delete { account } => backend.delete(&account),
        }
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{Backend, SERVICE};
    use objc2::rc::autoreleasepool;
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    /// The login Keychain, through security-framework. The worker lives as
    /// long as the app and a thread's implicit autorelease pool drains only
    /// when the thread ends, so each call gets its own pool and whatever
    /// Security autoreleases is freed with the job.
    pub struct System;

    impl Backend for System {
        fn load(&mut self, account: &str) -> Option<String> {
            autoreleasepool(|_| {
                get_generic_password(SERVICE, account)
                    .ok()
                    .and_then(|b| String::from_utf8(b).ok())
            })
        }

        fn save(&mut self, account: &str, password: &str) -> Result<(), String> {
            autoreleasepool(|_| set_generic_password(SERVICE, account, password.as_bytes()).map_err(|e| e.to_string()))
        }

        fn delete(&mut self, account: &str) {
            autoreleasepool(|_| {
                let _ = delete_generic_password(SERVICE, account);
            })
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use super::Backend;

    /// No password store yet on this platform.
    pub struct System;

    impl Backend for System {
        fn load(&mut self, _account: &str) -> Option<String> {
            None
        }
        fn save(&mut self, _account: &str, _password: &str) -> Result<(), String> {
            Err("Saving passwords is not supported on this platform yet.".into())
        }
        fn delete(&mut self, _account: &str) {}
    }
}
