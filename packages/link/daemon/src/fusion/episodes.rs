//! What a terminal's status (OSC 7501, as its provider reports it) tells the person. Each status a
//! terminal enters is an episode, named by the terminal and the moment it began (`at_ms`): entering
//! `blocked` asks for attention, `done` and `error` say a run finished or failed, and leaving
//! `blocked` resolves that ask. The episode's id is the push's `request`, so the resolve takes down
//! the alert it answers and a later episode is never mistaken for one already pushed.

use broski_mux::TerminalChange;
use broski_mux_proto::{LinkedSession, Status, StatusState, Terminal};
use sha2::{Digest, Sha256};

use crate::push::{Event, Kind, Resolved};

/// The backend a push about a terminal no conversation is linked to names; its session is the
/// terminal's id.
pub(super) const TERMINAL_BACKEND: &str = "terminal";
const TITLE_CHARS: usize = 80;
const BODY_CHARS: usize = 200;

/// One alert of one episode, with its words.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TerminalAlert {
    pub kind: Kind,
    pub terminal: String,
    pub episode: String,
    pub at_ms: u64,
    pub title: String,
    pub body: String,
}

/// An alert as it went out: what its resolve must name to take it down.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Sent {
    pub terminal: String,
    pub episode: String,
    pub backend: String,
    pub session: String,
}

/// The alert the change raises, when it starts an episode that has one. Only an episode the daemon
/// sees begin alerts: a terminal new to it (at its start, or its provider's) arrives in a status
/// that began unseen, and one its provider lost sight of comes back changed only by an episode
/// newer than the one it went in.
pub(super) fn alert(change: &TerminalChange) -> Option<TerminalAlert> {
    let after = change.after.as_ref()?;
    let status = after.status.as_ref()?;
    let kind = match status.state {
        StatusState::Blocked => Kind::Attention,
        StatusState::Done => Kind::Done,
        StatusState::Error => Kind::Failed,
        StatusState::Idle | StatusState::Working => return None,
    };
    let before = change.before.as_ref()?;
    if let Some((state, at_ms)) = begun(Some(before)) {
        if (state, at_ms) == (status.state, status.at_ms) || status.at_ms < at_ms {
            return None;
        }
    }
    Some(TerminalAlert {
        kind,
        terminal: after.id.clone(),
        episode: episode_id(&after.id, status.state, status.at_ms),
        at_ms: status.at_ms,
        title: title(after),
        body: body(kind, status),
    })
}

/// The episode of `blocked` the change ends: the terminal left it, entered another, or went.
pub(super) fn unblocked(change: &TerminalChange) -> Option<String> {
    let before = change.before.as_ref()?;
    let (state, at_ms) = begun(Some(before))?;
    if state != StatusState::Blocked || begun(change.after.as_ref()) == Some((state, at_ms)) {
        return None;
    }
    Some(episode_id(&before.id, state, at_ms))
}

/// The episode the terminal is in now, by its state and when it began.
pub(super) fn current(terminal: &Terminal) -> Option<String> {
    let status = terminal.status.as_ref()?;
    Some(episode_id(&terminal.id, status.state, status.at_ms))
}

/// The push of `alert`: about the conversation the terminal is linked to, else the terminal itself.
pub(super) fn event<'a>(alert: &'a TerminalAlert, linked: Option<&'a LinkedSession>) -> Event<'a> {
    let (backend, session) = names(&alert.terminal, linked);
    Event {
        kind: alert.kind,
        backend,
        session,
        title: &alert.title,
        body: &alert.body,
        at: alert.at_ms,
        request: (alert.kind == Kind::Attention).then_some(alert.episode.as_str()),
        terminal: Some(&alert.terminal),
    }
}

pub(super) fn sent(alert: &TerminalAlert, linked: Option<&LinkedSession>) -> Sent {
    let (backend, session) = names(&alert.terminal, linked);
    Sent {
        terminal: alert.terminal.clone(),
        episode: alert.episode.clone(),
        backend: backend.to_owned(),
        session: session.to_owned(),
    }
}

pub(super) fn resolved(sent: &Sent, at: u64) -> Resolved<'_> {
    Resolved {
        backend: &sent.backend,
        session: &sent.session,
        request: &sent.episode,
        at,
        terminal: Some(&sent.terminal),
    }
}

fn names<'a>(terminal: &'a str, linked: Option<&'a LinkedSession>) -> (&'a str, &'a str) {
    match linked {
        Some(linked) => (&linked.backend, &linked.session_id),
        None => (TERMINAL_BACKEND, terminal),
    }
}

fn begun(terminal: Option<&Terminal>) -> Option<(StatusState, u64)> {
    let status = terminal?.status.as_ref()?;
    Some((status.state, status.at_ms))
}

/// `t-` and 32 hex digits: within the relay's collapse key whatever the terminal id holds.
fn episode_id(terminal: &str, state: StatusState, at_ms: u64) -> String {
    let digest = Sha256::new()
        .chain_update(terminal.as_bytes())
        .chain_update([0, state as u8])
        .chain_update(at_ms.to_be_bytes())
        .finalize();
    let hex: String = digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("t-{hex}")
}

/// The terminal's title, else the agent in it.
fn title(terminal: &Terminal) -> String {
    let named = [Some(terminal.title.as_str()), terminal.agent.as_deref()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|name| !name.is_empty())
        .unwrap_or("Terminal");
    cut(named, TITLE_CHARS)
}

/// What the agent said with its status (one line, as the hub keeps it), else what the status means.
fn body(kind: Kind, status: &Status) -> String {
    let said = status.msg.as_deref().filter(|msg| !msg.is_empty());
    let line = said.unwrap_or(match kind {
        Kind::Attention | Kind::Approval => "Waiting for you in the terminal",
        Kind::Done => "Finished",
        Kind::Failed => "Stopped with an error",
    });
    cut(line, BODY_CHARS)
}

fn cut(text: &str, chars: usize) -> String {
    text.chars()
        .filter(|c| !c.is_control())
        .take(chars)
        .collect()
}

#[cfg(test)]
#[path = "episodes_tests.rs"]
mod tests;
