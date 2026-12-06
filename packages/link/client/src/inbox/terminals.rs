//! The machines' terminals in the inbox: one row for each terminal whose agent reports a status
//! (OSC 7501) and that runs no conversation the bridge knows, and the live terminal of each session
//! row whose conversation a terminal runs. A terminal row is no session: it has no seen marker and
//! is never cached, because its state is the agent's own report, live while the machine is up, and
//! a status from before the app started says nothing true about the terminal now.

use std::cmp::Reverse;

use broski_contract::SessionRef;
use broski_mux_proto::{Status, StatusState};

use super::rows::MachineName;
use super::InboxState;
use crate::mux::InboxTerminal;

/// A terminal on a machine whose agent reports a status and runs no conversation the bridge knows.
#[derive(Debug, Clone, PartialEq)]
pub struct TerminalRow {
    pub machine_id: String,
    pub machine_name: String,
    /// The terminal's id, which `Machine.attachTerminal` opens.
    pub terminal: String,
    pub title: String,
    pub agent: Option<String>,
    /// The provider that runs it (`MuxProvider.id`).
    pub provider: String,
    /// The section it shows in beside the session rows: blocked needs you, working works, done and
    /// error are done, idle is idle.
    pub state: InboxState,
    pub status: Status,
    /// When the agent reported the status, in unix milliseconds.
    pub at: i64,
}

pub(super) fn terminal_rows(
    machine: &MachineName,
    terminals: &[InboxTerminal],
) -> Vec<TerminalRow> {
    terminals
        .iter()
        .filter(|terminal| terminal.linked.is_none())
        .filter_map(|terminal| {
            let status = terminal.status.clone()?;
            Some(TerminalRow {
                machine_id: machine.id.clone(),
                machine_name: machine.name.clone(),
                terminal: terminal.id.clone(),
                title: terminal.title.clone(),
                agent: terminal.agent.clone(),
                provider: terminal.provider.clone(),
                state: state_of(status.state),
                at: i64::try_from(status.at_ms).unwrap_or(i64::MAX),
                status,
            })
        })
        .collect()
}

/// The terminal the conversation runs in, when one does.
pub(super) fn live_terminal(terminals: &[InboxTerminal], session: &SessionRef) -> Option<String> {
    let runs = |terminal: &&InboxTerminal| {
        terminal.linked.as_ref().is_some_and(|linked| {
            linked.backend == session.backend && linked.session_id == session.session_id
        })
    };
    terminals
        .iter()
        .find(runs)
        .map(|terminal| terminal.id.clone())
}

/// Needs you, then working, then done, then idle; newest first within each.
pub(super) fn sort(rows: &mut [TerminalRow]) {
    rows.sort_by(|a, b| {
        (a.state, Reverse(a.at), &a.machine_id, &a.terminal).cmp(&(
            b.state,
            Reverse(b.at),
            &b.machine_id,
            &b.terminal,
        ))
    });
}

fn state_of(state: StatusState) -> InboxState {
    match state {
        StatusState::Blocked => InboxState::NeedsYou,
        StatusState::Working => InboxState::Working,
        StatusState::Done | StatusState::Error => InboxState::Done,
        StatusState::Idle => InboxState::Idle,
    }
}
