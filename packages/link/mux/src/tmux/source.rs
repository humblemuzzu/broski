//! Finding tmux. The daemon runs under launchd with a fixed PATH, so the binary is looked for on
//! the login shell's PATH (where the person installed it), then on the daemon's own; the server
//! is the one that binary finds by itself, under the login shell's `TMUX_TMPDIR` when the profile
//! sets one, unless a socket is named. A provider is there while that server has a session.

use std::ffi::{OsStr, OsString};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tokio::sync::{Mutex, OnceCell};
use tracing::warn;

use super::server::{Cmd, Server};
use super::TmuxTerminals;
use crate::broski::LoginShell;
use crate::connector::{BoxFuture, Connector, Discovery};

/// Which tmux server terminals are shared from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TmuxServer {
    /// The server `tmux` finds by itself: the person's own.
    Default,
    /// The server on this socket (`tmux -S`), such as a test's private one.
    Socket(PathBuf),
}

/// Finds the tmux server and, while it has a session, its provider.
pub struct TmuxDiscovery {
    shell: LoginShell,
    server: TmuxServer,
    login: Arc<OnceCell<Login>>,
    asked: AtomicBool,
    found: Mutex<Option<Arc<TmuxTerminals>>>,
}

/// What the login shell says that tmux depends on.
#[derive(Default)]
struct Login {
    path: Option<OsString>,
    tmpdir: Option<OsString>,
}

impl TmuxDiscovery {
    pub fn new(shell: LoginShell, server: TmuxServer) -> TmuxDiscovery {
        TmuxDiscovery {
            shell,
            server,
            login: Arc::new(OnceCell::new()),
            asked: AtomicBool::new(false),
            found: Mutex::new(None),
        }
    }

    /// Asked once, in the background, so a slow profile never holds up the daemon's start; tmux
    /// is looked for from the first scan after it answers.
    fn login(&self) -> Option<&Login> {
        if let Some(login) = self.login.get() {
            return Some(login);
        }
        if !self.asked.swap(true, Ordering::Relaxed) {
            let shell = self.shell.clone();
            let cell = Arc::clone(&self.login);
            tokio::spawn(async move {
                let env = shell.environment().await.unwrap_or_else(|error| {
                    warn!(%error, "no login shell environment: tmux is looked for on the daemon's PATH");
                    Vec::new()
                });
                let value = |name: &str| {
                    env.iter()
                        .find(|(key, _)| key == name)
                        .map(|(_, v)| v.clone())
                };
                let _ = cell.set(Login {
                    path: value("PATH"),
                    tmpdir: value("TMUX_TMPDIR"),
                });
            });
        }
        None
    }

    /// The binary is chosen once, the first time one is found, and its version checked then.
    async fn connector(&self) -> Option<Arc<TmuxTerminals>> {
        let mut found = self.found.lock().await;
        if found.is_none() {
            let login = self.login()?;
            let server = Server {
                binary: locate(login.path.as_deref())?,
                socket: match &self.server {
                    TmuxServer::Default => None,
                    TmuxServer::Socket(socket) => Some(socket.clone()),
                },
                tmpdir: login.tmpdir.clone(),
            };
            let version = server.run(&[Cmd::new(["-V"])]).await.ok()?;
            let version = String::from_utf8_lossy(version.first()?).into_owned();
            *found = Some(Arc::new(TmuxTerminals::new(server, too_old(&version))));
        }
        found.clone()
    }
}

impl Discovery for TmuxDiscovery {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        Box::pin(async move {
            let Some(connector) = self.connector().await else {
                return Vec::new();
            };
            if connector.serves().await {
                vec![connector as Arc<dyn Connector>]
            } else {
                Vec::new()
            }
        })
    }
}

fn locate(login_path: Option<&OsStr>) -> Option<PathBuf> {
    let daemon_path = std::env::var_os("PATH");
    let found = [login_path, daemon_path.as_deref()]
        .into_iter()
        .flatten()
        .flat_map(std::env::split_paths)
        .map(|dir| dir.join("tmux"))
        .find(|path| executable(path));
    found
}

fn executable(path: &Path) -> bool {
    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

/// Why this tmux cannot serve: before 3.2 it has neither `pause-after` nor `-N`. A version it
/// does not name as a number (a distribution's own) is taken as new enough.
fn too_old(version: &str) -> Option<String> {
    let number = version.rsplit(' ').next()?;
    let number = number.trim_start_matches(|c: char| !c.is_ascii_digit());
    let (major, minor) = number.split_once('.')?;
    let minor: String = minor.chars().take_while(char::is_ascii_digit).collect();
    let (major, minor) = (major.parse::<u32>().ok()?, minor.parse::<u32>().ok()?);
    ((major, minor) < (3, 2))
        .then(|| format!("tmux {major}.{minor} is too old: tmux 3.2 or newer is needed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_tmux_before_3_2_is_too_old() {
        assert_eq!(too_old("tmux 3.8"), None);
        assert_eq!(too_old("tmux 3.3a"), None);
        assert_eq!(too_old("tmux next-3.9"), None);
        assert_eq!(too_old("tmux openbsd-7.6"), None);
        assert_eq!(
            too_old("tmux 3.1c").as_deref(),
            Some("tmux 3.1 is too old: tmux 3.2 or newer is needed")
        );
        assert_eq!(too_old("tmux master"), None);
    }
}
