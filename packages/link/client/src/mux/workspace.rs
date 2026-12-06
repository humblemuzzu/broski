use std::sync::Arc;

use broski_mux_proto::{
    CloseParams, CreateAnswer, CreateParams, Group, Preview, Provider, ProviderSetParams, Terminal,
    TerminalParams,
};
use serde::Serialize;
use tokio::time::Instant;

use super::model::TakeSnapshot;
use crate::error::ClientError;
use crate::machine::Machine;
use crate::wait;

/// The machine's terminals as a workspace shows them.
#[derive(Debug, Clone, PartialEq)]
pub struct MuxSnapshot {
    /// The machine answered the subscription in this link session. False before its first answer
    /// and from a link session that started over until it answers again, while the last state
    /// known stays shown.
    pub live: bool,
    pub providers: Vec<Provider>,
    pub groups: Vec<Group>,
    pub terminals: Vec<Terminal>,
    /// The last lines of the terminals whose providers read their screens, in the terminals'
    /// order; empty unless this workspace asked for previews.
    pub previews: Vec<Preview>,
}

#[derive(Serialize)]
struct NoParams {}

/// One screen's view of every provider's terminals on the machine. Every workspace of a machine
/// shares one subscription, which the first one (or the first terminal view) makes and the link
/// session keeps; each workspace is paced on its own, and previews are read while any asks.
pub struct MuxWorkspace {
    machine: Arc<Machine>,
    watcher: u64,
}

impl MuxWorkspace {
    pub(crate) fn new(machine: Arc<Machine>, watcher: u64) -> MuxWorkspace {
        MuxWorkspace { machine, watcher }
    }

    pub fn snapshot(&self) -> MuxSnapshot {
        self.machine
            .shared()
            .lock()
            .mux
            .model
            .snapshot(self.watcher)
    }

    /// The state each time it changes, at most 30 times a second, starting with the state now;
    /// `None` once stopped or the machine ended. One reader at a time.
    pub async fn next_change(&self) -> Option<MuxSnapshot> {
        let shared = self.machine.shared();
        loop {
            let (notify, until) = {
                let mut state = shared.lock();
                if state.ended.is_some() {
                    return None;
                }
                match state.mux.model.take(self.watcher, Instant::now()) {
                    TakeSnapshot::Snapshot(snapshot) => return Some(snapshot),
                    TakeSnapshot::Stopped => return None,
                    TakeSnapshot::Wait(notify, until) => (notify, until),
                }
            };
            wait::notified(shared.runtime(), &notify, until).await;
        }
    }

    /// Whether this workspace shows previews; the machine reads them while any workspace does.
    pub fn set_previews(&self, on: bool) {
        let shared = self.machine.shared();
        let mut state = shared.lock();
        if state.mux.model.set_previews(self.watcher, on) {
            shared.mux_start(&mut state);
        }
    }

    /// Switches a provider off or on for this Mac; the choice outlasts the daemon.
    pub async fn set_provider_enabled(
        &self,
        provider: String,
        enabled: bool,
    ) -> Result<(), ClientError> {
        let params = ProviderSetParams { provider, enabled };
        self.machine
            .shared()
            .mux_do("mux.provider_set", params)
            .await
    }

    /// Looks for providers again now; returns once the machine has.
    pub async fn rescan(&self) -> Result<(), ClientError> {
        self.machine
            .shared()
            .mux_do("mux.rescan", NoParams {})
            .await
    }

    /// A new terminal in `cwd` (the person's home without one), running `argv` or the login shell,
    /// in `provider` or the one the machine prefers; its id. It joins the snapshot with the
    /// machine's event.
    pub async fn create(
        &self,
        provider: Option<String>,
        cwd: Option<String>,
        argv: Option<Vec<String>>,
    ) -> Result<String, ClientError> {
        let params = CreateParams {
            provider,
            cwd,
            argv,
            group: None,
        };
        if let Some(detail) = params.out_of_bounds() {
            return Err(ClientError::InvalidRequest { detail });
        }
        let shared = self.machine.shared();
        let answer: CreateAnswer = shared.mux_call("mux.create", params).await?;
        Ok(answer.terminal)
    }

    /// Closes the terminal; with `undo_secs` above 0 a provider that can undo keeps it that long.
    pub async fn close(&self, terminal: String, undo_secs: u32) -> Result<(), ClientError> {
        let params = CloseParams {
            terminal,
            undo_secs,
        };
        self.machine.shared().mux_do("mux.close", params).await
    }

    pub async fn undo_close(&self, terminal: String) -> Result<(), ClientError> {
        let params = TerminalParams { terminal };
        self.machine.shared().mux_do("mux.undo_close", params).await
    }

    /// Stops the workspace; dropping it does the same. The machine's subscription stays for the
    /// link session.
    pub fn stop(&self) {
        let shared = self.machine.shared();
        let mut state = shared.lock();
        if state.mux.model.unwatch(self.watcher) {
            shared.mux_start(&mut state);
        }
    }
}

impl Drop for MuxWorkspace {
    fn drop(&mut self) {
        self.stop();
    }
}
