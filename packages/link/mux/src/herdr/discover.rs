//! Where herdr-core's sessions listen, as herdr-core itself places them: `HC_SOCKET` names one;
//! with `XDG_RUNTIME_DIR` set they are `$XDG_RUNTIME_DIR/herdr-core/<session>.sock`, otherwise
//! `<state>/<session>/<session>.sock` with `<state>` being `$XDG_STATE_HOME/herdr-core` or
//! `~/.local/state/herdr-core`. Holder sockets (`<session>.holder.<id>.sock`) beside them speak
//! another protocol and are skipped. A socket found is a provider, running or not; whether it may
//! be dialed is checked before each dial.

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::HerdrCore;
use crate::connector::{BoxFuture, Connector, Discovery};

const HOLDER: &str = ".holder.";
const SOCKET: &str = "sock";

pub struct HerdrSessions {
    socket: Option<PathBuf>,
    runtime: Option<PathBuf>,
    state: PathBuf,
}

impl HerdrSessions {
    /// Where this user's cores listen. `home` is the person's home, which the daemon knows from
    /// their passwd entry (a service's own environment may carry none).
    pub fn of_user(home: &Path) -> HerdrSessions {
        let set = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
        let state = set("XDG_STATE_HOME")
            .map_or_else(|| home.join(".local/state"), PathBuf::from)
            .join("herdr-core");
        HerdrSessions {
            socket: set("HC_SOCKET").map(PathBuf::from),
            runtime: set("XDG_RUNTIME_DIR").map(|run| PathBuf::from(run).join("herdr-core")),
            state,
        }
    }

    /// Only the sessions under one state directory, laid out as herdr-core does without a runtime
    /// directory.
    pub fn in_state(state: PathBuf) -> HerdrSessions {
        HerdrSessions {
            socket: None,
            runtime: None,
            state,
        }
    }

    /// Each session's socket, by session name.
    fn found(&self) -> BTreeMap<String, PathBuf> {
        let mut found = BTreeMap::new();
        for entry in entries(&self.state) {
            let Some(session) = entry.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let socket = entry.join(format!("{session}.{SOCKET}"));
            if is_socket(&socket) {
                found.insert(session.to_owned(), socket);
            }
        }
        for socket in self.runtime.iter().flat_map(|runtime| entries(runtime)) {
            if let Some(session) = session_of(&socket).filter(|_| is_socket(&socket)) {
                found.insert(session, socket);
            }
        }
        if let Some(socket) = self.socket.as_ref().filter(|socket| is_socket(socket)) {
            let session = session_of(socket).unwrap_or_else(|| super::DEFAULT_SESSION.to_owned());
            found.insert(session, socket.clone());
        }
        found
    }
}

impl Discovery for HerdrSessions {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        let found = self.found();
        Box::pin(async move {
            found
                .into_iter()
                .map(|(session, socket)| {
                    Arc::new(HerdrCore::new(&session, socket)) as Arc<dyn Connector>
                })
                .collect()
        })
    }
}

fn entries(directory: &Path) -> Vec<PathBuf> {
    let Ok(read) = fs::read_dir(directory) else {
        return Vec::new();
    };
    read.filter_map(|entry| Some(entry.ok()?.path())).collect()
}

/// `<session>.sock`; a holder's socket names no session.
fn session_of(socket: &Path) -> Option<String> {
    let name = socket.file_name()?.to_str()?;
    let session = name.strip_suffix(SOCKET)?.strip_suffix('.')?;
    (!session.is_empty() && !name.contains(HOLDER)).then(|| session.to_owned())
}

fn is_socket(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.file_type().is_socket())
}
