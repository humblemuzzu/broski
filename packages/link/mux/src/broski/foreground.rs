//! What runs in front on a Broski terminal: the leader of the terminal's foreground process group,
//! read from its shell (the session leader) and reported in the terminal's record, so the bridge
//! can tell which conversation a program in it runs. Read again soon after output, which is how a
//! program starting or ending shows, and on a slow poll for one that starts without printing.

use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::Foreground;

use super::terminal::{live, Shared};
use crate::connector::ProviderEvent;
use crate::process;

/// A program that prints nothing as it starts is still seen within this.
const POLL: Duration = Duration::from_secs(2);
/// At most one read in this, however much the terminal prints: each is two `proc_pidinfo` calls.
const GAP: Duration = Duration::from_millis(250);

/// Reads the foreground until the terminal ends.
pub(super) async fn watch(shared: Arc<Shared>) {
    loop {
        if !refresh(&shared) {
            return;
        }
        tokio::time::sleep(GAP).await;
        tokio::select! {
            () = shared.printed.notified() => {}
            () = tokio::time::sleep(POLL) => {}
        }
    }
}

/// Reports the foreground when it changed; false once the terminal has ended.
fn refresh(shared: &Shared) -> bool {
    let Some(shell) = shared.lock().shell_pid else {
        return false;
    };
    let foreground = read(shell);
    let mut state = shared.lock();
    if live(&state).is_err() || state.shell_pid.is_none() {
        return false;
    }
    if state.record.foreground != foreground {
        state.record.foreground = foreground;
        shared
            .reporter
            .emit(ProviderEvent::Upserted(Box::new(state.record.clone())));
    }
    true
}

fn read(leader: u32) -> Option<Foreground> {
    let pid = process::foreground_pid(leader)?;
    Some(Foreground {
        pid: Some(pid),
        name: process::name(pid)?,
        argv: None,
    })
}
