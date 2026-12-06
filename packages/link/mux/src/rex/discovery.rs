//! Finding Rex: the socket `REX_SERVER` names when it names one, else the one a local Rex server
//! listens on. Rex is a provider while its server answers the control hello.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::state::Shared;
use super::{control, RexServer};
use crate::connector::{BoxFuture, Connector, Discovery};

/// How long a server that is not connected yet has to answer the hello.
const PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const DEFAULT_SOCKET: &str = "Library/Application Support/rex/server.sock";

/// Finds the same connector every time, so the hub keeps one Rex provider.
#[derive(Clone)]
pub struct RexDiscovery {
    rex: Option<Arc<RexServer>>,
}

impl RexDiscovery {
    pub fn from_env() -> RexDiscovery {
        RexDiscovery::at(socket_path(
            std::env::var_os("REX_SERVER"),
            std::env::var_os("HOME"),
        ))
    }

    /// Rex at `socket`, or nowhere.
    pub fn at(socket: Option<PathBuf>) -> RexDiscovery {
        RexDiscovery {
            rex: socket.map(|socket| Arc::new(RexServer::new(Shared::new(socket)))),
        }
    }
}

impl Discovery for RexDiscovery {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        Box::pin(async move {
            let Some(rex) = &self.rex else {
                return Vec::new();
            };
            let found =
                rex.shared.connected.load(Ordering::Relaxed) || answers(&rex.shared.socket).await;
            if found {
                vec![Arc::clone(rex) as Arc<dyn Connector>]
            } else {
                Vec::new()
            }
        })
    }
}

/// The probe's client ends as its connection closes: it attached to nothing.
async fn answers(socket: &Path) -> bool {
    socket.exists() && control::connect(socket, None, PROBE_TIMEOUT).await.is_ok()
}

/// `REX_SERVER` may also name a TCP or tailnet endpoint, which is not this Mac's Rex.
fn socket_path(server: Option<OsString>, home: Option<OsString>) -> Option<PathBuf> {
    let named = server.map(PathBuf::from).and_then(|server| {
        let unix = server
            .to_str()
            .and_then(|text| text.strip_prefix("unix://"));
        let path = unix.map_or(server.clone(), PathBuf::from);
        path.is_absolute().then_some(path)
    });
    named.or_else(|| home.map(|home| PathBuf::from(home).join(DEFAULT_SOCKET)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rex_server_counts_only_when_it_names_a_socket() {
        let home = Some(OsString::from("/Users/me"));
        let default = PathBuf::from("/Users/me/Library/Application Support/rex/server.sock");
        assert_eq!(socket_path(None, home.clone()), Some(default.clone()));
        assert_eq!(
            socket_path(Some("unix:///tmp/rex.sock".into()), home.clone()),
            Some(PathBuf::from("/tmp/rex.sock"))
        );
        assert_eq!(
            socket_path(Some("/run/rex.sock".into()), home.clone()),
            Some(PathBuf::from("/run/rex.sock"))
        );
        assert_eq!(
            socket_path(Some("127.0.0.1:7297".into()), home),
            Some(default)
        );
        assert_eq!(socket_path(None, None), None);
    }
}
