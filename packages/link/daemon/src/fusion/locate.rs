//! Asking the bridge which conversation a terminal's program runs: `link_locate` on the feed, with
//! the facts the terminal's provider gave, answered by `link_locate_result` with the session or
//! nothing (`docs/architecture/connectivity-v2/bridge-feed.md`, Terminals).

use std::time::Duration;

use broski_mux_proto::{LinkedSession, Terminal};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::feed;

/// The bridge reads no feed frame longer than this.
const MAX_FRAME_BYTES: usize = 1024;
/// An agent's name past this is no name of a program.
const MAX_AGENT_CHARS: usize = 64;

/// What the daemon tells the bridge of a terminal's program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Facts {
    pub pid: u32,
    pub cwd: Option<String>,
    pub agent: Option<String>,
}

impl Facts {
    /// A live terminal's program in front; `None` when its provider names no pid.
    pub(super) fn of(terminal: &Terminal) -> Option<Facts> {
        if terminal.exited.is_some() {
            return None;
        }
        Some(Facts {
            pid: terminal.foreground_pid()?,
            cwd: terminal.cwd.clone(),
            agent: terminal
                .agent
                .as_deref()
                .map(|agent| agent.chars().take(MAX_AGENT_CHARS).collect()),
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    backend: String,
    session_id: String,
}

/// The session the bridge names, `Some(None)` when it names none, `None` when it did not answer in
/// `wait` (no feed, or a bridge that knows no `link_locate`): nothing is known then.
pub(super) async fn locate(
    feed: &feed::Handle,
    request: &str,
    facts: &Facts,
    wait: Duration,
) -> Option<Option<LinkedSession>> {
    let answer = feed.send(frame(request, facts), wait).await?;
    if answer.get("type").and_then(Value::as_str) != Some("link_locate_result") {
        return None;
    }
    let session = answer
        .get("session")
        .and_then(|session| Session::deserialize(session).ok());
    Some(session.map(|session| LinkedSession {
        backend: session.backend,
        session_id: session.session_id,
    }))
}

/// The request, its folder left out when the frame would be past what the bridge reads.
fn frame(request: &str, facts: &Facts) -> Value {
    let mut frame = json!({"type": "link_locate", "request": request, "pid": facts.pid});
    if let Some(agent) = &facts.agent {
        frame["agent"] = json!(agent);
    }
    if let Some(cwd) = &facts.cwd {
        let mut with_cwd = frame.clone();
        with_cwd["cwd"] = json!(cwd);
        if with_cwd.to_string().len() <= MAX_FRAME_BYTES {
            return with_cwd;
        }
    }
    frame
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_too_long_for_the_frame_is_left_out_and_the_rest_kept() {
        let facts = Facts {
            pid: 4242,
            cwd: Some(format!("/Users/me/{}", "\"".repeat(600))),
            agent: Some("claude".into()),
        };
        let sent = frame("l-1", &facts);
        assert!(sent.get("cwd").is_none());
        assert_eq!(sent["agent"], "claude");
        assert!(sent.to_string().len() <= MAX_FRAME_BYTES);

        let short = Facts {
            cwd: Some("/Users/me/src".into()),
            ..facts
        };
        assert_eq!(frame("l-1", &short)["cwd"], "/Users/me/src");
    }
}
