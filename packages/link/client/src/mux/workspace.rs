use std::sync::Arc;

use broski_mux_proto::{
    ClipboardSetParams, CloseParams, CreateAnswer, CreateParams, Group, HandoffParams,
    LinkedSession, Preview, Provider, ProviderSetParams, SendGate, Terminal, TerminalParams,
};
use serde::Serialize;
use tokio::time::Instant;

use super::model::TakeSnapshot;
use super::upload::MuxUpload;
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

    /// What the machine serves beside terminals (`FEATURE_*`: `upload`, `clipboard`, `handoff`), as
    /// its terminal hub said in this link session; known once a snapshot is `live`.
    pub fn features(&self) -> Vec<String> {
        self.machine.shared().lock().mux.features.clone()
    }

    /// Starts uploading `bytes` as a file named `name` into `terminal`, at most `MAX_UPLOAD_BYTES`
    /// (a provider may take fewer: herdr-core 8 MiB): its progress, Cancel and where it landed. A
    /// file past the bounds is refused here, `InvalidRequest`, before anything is sent.
    pub fn upload(
        &self,
        terminal: String,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<Arc<MuxUpload>, ClientError> {
        self.machine
            .shared()
            .mux_upload(terminal, name, bytes)
            .map(Arc::new)
    }

    /// Pastes `text` into `terminal` and, with `submit`, presses Enter, as one step; refused with
    /// `Mux { kind }` when `gate` says it must. For a screen that writes to a terminal it does not
    /// show, such as a chat's message to the terminal running its conversation.
    pub async fn send(
        &self,
        terminal: String,
        text: String,
        submit: bool,
        gate: SendGate,
    ) -> Result<(), ClientError> {
        self.machine
            .shared()
            .mux_send_text(terminal, text, submit, gate)
            .await
    }

    /// Puts `text` (1 byte to `MAX_CLIPBOARD_BYTES`) on the Mac's pasteboard, as the person asked.
    pub async fn clipboard_set(&self, text: String) -> Result<(), ClientError> {
        let params = ClipboardSetParams { text };
        if let Some(detail) = params.out_of_bounds() {
            return Err(ClientError::InvalidRequest { detail });
        }
        self.machine
            .shared()
            .mux_do("mux.clipboard_set", params)
            .await
    }

    /// Continues the conversation `session_id` of `backend` in a new terminal of `provider` (else
    /// the one the machine prefers): the bridge ends its own process of it first, and refuses with
    /// `Mux { kind: AgentBusy }` while the conversation is working. The new terminal's id.
    pub async fn handoff(
        &self,
        backend: String,
        session_id: String,
        provider: Option<String>,
    ) -> Result<String, ClientError> {
        let params = HandoffParams {
            session: LinkedSession {
                backend,
                session_id,
            },
            provider,
        };
        if let Some(detail) = params.out_of_bounds() {
            return Err(ClientError::InvalidRequest { detail });
        }
        let shared = self.machine.shared();
        let answer: CreateAnswer = shared.mux_call("mux.handoff", params).await?;
        Ok(answer.terminal)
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
