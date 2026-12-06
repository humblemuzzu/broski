//! The terminals on the machine, over streams 3 and 4 (`docs/architecture/terminals.md`, plan §4):
//! the workspace of every provider's terminals and the terminal views attached to channels, apart
//! from the bridge and its contract.

mod incoming;
mod link;
mod model;
#[cfg(test)]
mod model_tests;
mod queue;
mod requests;
mod upload;
mod view;
mod views;
#[cfg(test)]
mod views_tests;
mod workspace;

use std::sync::Arc;

use broski_contract::SessionRef;
use broski_mux_proto::{AttachMode, Resize};

pub(crate) use self::incoming::{read, Incoming};
pub(crate) use self::model::InboxTerminal;
use self::model::Model;
use self::requests::MuxRequests;
pub use self::upload::{quoted_path, MuxUpload, MuxUploadProgress};
pub use self::view::{MuxTerminalUpdate, MuxTerminalView};
use self::views::Views;
pub use self::workspace::{MuxSnapshot, MuxWorkspace};
use crate::error::ClientError;
use crate::machine::Machine;

/// What a machine holds of its terminals, under the machine's lock.
#[derive(Default)]
pub(crate) struct Mux {
    requests: MuxRequests,
    /// The terminal hub this link session talks to, as its `mux.hello` answered.
    instance: Option<String>,
    /// What the hub serves beside terminals (`FEATURE_*`), as its `mux.hello` answered.
    features: Vec<String>,
    /// The times the machine let go of everything this phone set up (a link session started
    /// over, a new hub): what was begun before it is gone there.
    epoch: u64,
    /// `mux.hello` went out since the link last connected.
    greeted: bool,
    /// A link session connected before: one that starts over after it loses what was out.
    linked: bool,
    /// A retry of what the link would not send is scheduled.
    retrying: bool,
    /// The sends the link refused in a row, which the pause before the next retry grows with.
    unsent: u32,
    model: Model,
    views: Views,
}

impl Mux {
    /// A workspace or a view is open, or the inbox keeps the subscription.
    fn in_use(&self) -> bool {
        self.model.wanted() || !self.views.is_empty()
    }

    pub(crate) fn inbox_terminals(&self) -> Vec<InboxTerminal> {
        self.model.inbox_terminals()
    }
}

impl crate::machine::state::Shared {
    /// The inbox follows the machine's terminals for as long as it runs: their statuses are rows of
    /// its own, and their links name the live terminal of a session's row.
    pub(crate) fn keep_terminals(self: &Arc<Self>) {
        let mut state = self.lock();
        state.mux.model.keep();
        self.mux_start(&mut state);
    }
}

impl Machine {
    /// The capabilities (`CAP_*`) the machine and this phone agreed on in the last handshake. A
    /// machine without `CAP_MUX` serves no terminals over the link ("Update Broski on this Mac");
    /// 0 before the first handshake. It is current from every `StatusChanged` on.
    pub fn caps(&self) -> u32 {
        self.shared().session().caps()
    }

    /// The terminal on the machine whose program runs `session`, as the machine's terminals last
    /// said; known while the inbox (or a Terminals screen) follows them.
    pub fn live_terminal(&self, session: &SessionRef) -> Option<String> {
        let shared = self.shared();
        let state = shared.lock();
        let model = &state.mux.model;
        let terminal = model.linked_terminal(&session.backend, &session.session_id)?;
        Some(terminal.id.clone())
    }

    /// The conversation the program in `terminal` runs, as the bridge recognised it.
    pub fn linked_session(&self, terminal: &str) -> Option<SessionRef> {
        let shared = self.shared();
        let state = shared.lock();
        let linked = state.mux.model.linked_session(terminal)?.clone();
        Some(SessionRef {
            backend: linked.backend,
            session_id: linked.session_id,
        })
    }

    /// Every provider's terminals on the machine, kept current; its first change is the state now.
    pub fn watch_terminals(self: Arc<Self>) -> Result<Arc<MuxWorkspace>, ClientError> {
        let watcher = {
            let shared = self.shared();
            let mut state = shared.lock();
            if let Some(error) = &state.ended {
                return Err(error.clone());
            }
            let watcher = state.mux.model.watch();
            shared.mux_start(&mut state);
            watcher
        };
        Ok(Arc::new(MuxWorkspace::new(self, watcher)))
    }

    /// A view of `terminal` (an id from a workspace), attached as soon as the link can carry it
    /// at the phone's grid of `cols` by `rows` cells of `cell_w` by `cell_h` pixels. Open it
    /// `Passive` to watch at the size another screen sets until `claim` or the first keystroke.
    pub fn attach_terminal(
        self: Arc<Self>,
        terminal: String,
        mode: AttachMode,
        cols: u16,
        rows: u16,
        cell_w: u16,
        cell_h: u16,
    ) -> Result<Arc<MuxTerminalView>, ClientError> {
        let size = Resize {
            cols,
            rows,
            cell_w_px: cell_w,
            cell_h_px: cell_h,
        };
        let key = {
            let shared = self.shared();
            let mut state = shared.lock();
            if let Some(error) = &state.ended {
                return Err(error.clone());
            }
            let key = state.mux.views.open(terminal.clone(), mode, size)?;
            state.mux.model.want();
            link::describe_view(&mut state.mux, key);
            shared.mux_start(&mut state);
            key
        };
        Ok(Arc::new(MuxTerminalView::new(self, key, terminal)))
    }
}
