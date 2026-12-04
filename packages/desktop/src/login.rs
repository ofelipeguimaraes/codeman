//! The login a connect goes out with, and what the Keychain keeps once the
//! server has answered it.

use crate::credentials::{self, Keychain};
use crate::probe::ProbeOutcome;

/// The login a connect goes out with, and where its password came from. A
/// typed password wins, then the one the Keychain holds for this user. Last
/// comes the login of the Codeman on this Mac, which keeps it where its own
/// clients find it (setup::local_login: its launchd job, then
/// ~/.codeman/.env) and only answers it at its own loopback address. That one
/// is used only when the config expected no password in the Keychain
/// (`expect_saved`: one that should be there and is not is reported, not
/// papered over), only for the username in use when there is one, and it is
/// never saved anywhere. `local` is asked only then: it runs processes.
pub fn choose_login(
    user: Option<String>,
    typed_password: Option<String>,
    saved: Option<String>,
    expect_saved: bool,
    local: impl FnOnce() -> Option<(String, String)>,
) -> (Option<String>, Option<String>, PasswordSource) {
    if let Some(password) = typed_password {
        return (user, Some(password), PasswordSource::Typed);
    }
    if let Some(password) = saved {
        return (user, Some(password), PasswordSource::Keychain);
    }
    if !expect_saved {
        if let Some((local_user, password)) = local() {
            if user.as_deref().is_none_or(|current| current == local_user) {
                return (Some(local_user), Some(password), PasswordSource::LocalServer);
            }
        }
    }
    (user, None, PasswordSource::Absent)
}

/// A login the probe just tried, and what the user asked for it.
pub struct ProbedLogin<'a> {
    /// The server, as the config and the Keychain accounts key it.
    pub server: &'a str,
    /// The username the config named for this server before the connect.
    pub previous_user: Option<&'a str>,
    pub username: Option<&'a str>,
    pub password: Option<&'a str>,
    /// Where the password came from.
    pub source: PasswordSource,
    pub remember: bool,
}

/// Where a connect's password came from, which decides what the Keychain
/// does with it (update_keychain).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasswordSource {
    /// Typed on the connect page this time: saved if Remember is on.
    Typed,
    /// From the Keychain: there already.
    Keychain,
    /// The local Codeman's own login (setup::local_login): it stays where it
    /// is, and the Keychain never gets a copy.
    LocalServer,
    /// No password.
    Absent,
}

/// What update_keychain did: whether the Keychain now holds the login's
/// password, and whose items it deleted.
#[derive(Default)]
pub struct KeychainUpdate {
    pub saved: bool,
    pub deleted: Vec<String>,
}

/// Bring the Keychain in line with a probe the server answered, on the probe
/// worker. Only an accepted login changes anything (Ok, or a password the
/// server wants changed), since only then does the config get the new entry.
///
/// When that entry names another user than the config did (compared exactly,
/// as the account string is), the old user's item is deleted FIRST, before any
/// save: the Keychain worker runs jobs in order, so a Keychain that treats two
/// spellings of a name as one item cannot lose the new password to that
/// delete. Then the typed password is saved when Remember is on and deleted
/// when it is off, and a password the server wants changed is never kept.
pub fn update_keychain(keychain: &Keychain, outcome: &ProbeOutcome, login: &ProbedLogin<'_>) -> KeychainUpdate {
    let mut update = KeychainUpdate::default();
    if !matches!(outcome, ProbeOutcome::Ok { .. } | ProbeOutcome::PasswordChangeRequired) {
        return update;
    }
    let mut delete = |user: &str| {
        keychain.delete(&credentials::account(login.server, user));
        update.deleted.push(user.to_string());
    };
    if let Some(old) = login.previous_user.filter(|old| login.username != Some(*old)) {
        delete(old);
    }
    let saved = match (outcome, login.username, login.password) {
        (ProbeOutcome::Ok { .. }, Some(user), Some(password)) if login.source == PasswordSource::Typed => {
            if login.remember {
                keychain
                    .save_blocking(&credentials::account(login.server, user), password)
                    .is_ok()
            } else {
                delete(user);
                false
            }
        }
        // A password that came from the Keychain is saved there already.
        (ProbeOutcome::Ok { .. }, Some(_), Some(_)) => login.source == PasswordSource::Keychain,
        (ProbeOutcome::PasswordChangeRequired, Some(user), _) => {
            delete(user);
            false
        }
        _ => false,
    };
    update.saved = saved;
    update
}
