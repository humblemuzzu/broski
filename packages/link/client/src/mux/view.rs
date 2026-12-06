use std::sync::Arc;

use broski_mux_proto::limits::MAX_DATA_BYTES;
use broski_mux_proto::{
    ClaimParams, Focus, Frame, Kind, Resize, SendGate, SendParams, Status, TerminalParams,
};

use super::queue::Taken;
use super::views::TakeView;
use crate::error::ClientError;
use crate::machine::state::{Shared, State};
use crate::machine::Machine;
use crate::wait;

/// What a terminal view hands the UI, in order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MuxTerminalUpdate {
    /// The terminal's bytes, following the previous update's.
    Output { data: Vec<u8> },
    /// Reset the emulator first: a full repaint follows. Its first `history_bytes` bytes of output
    /// (sizes between them not counted) are history the program printed before this phone was
    /// there: feed them without answering the queries in them. Every attach starts with one,
    /// so does a view that attached again by itself.
    Reset { history_bytes: u32 },
    /// The grid the bytes after it are drawn at, and whether this phone leads it.
    SizeControl { cols: u16, rows: u16, leads: bool },
    /// The channel went away under the view, which attaches again by itself (its provider
    /// restarting, the link session starting over, a new terminal hub on the machine). Keystrokes
    /// have nowhere to go until the `Reset` that starts the new attach.
    Reattaching,
    /// The terminal's title, as the workspace reports it; once at first, then on each change.
    Title { title: String },
    /// The agent status the terminal reports (OSC 7501), or none any more.
    Status { status: Option<Status> },
    /// A program in the terminal copied `text` (OSC 52, or a copy the provider tells of), at most
    /// `MAX_CLIPBOARD_BYTES`. Offer it to the person; nothing has touched the phone's pasteboard.
    Clipboard { text: String },
    /// The channel closed; nothing follows. `reason` is `exited` (with `exit_code` or `signal`),
    /// `closed` (on purpose), `unsupported` (the machine cannot stream the terminal) or
    /// `provider_gone` (its provider went away and did not come back while the view tried again).
    Closed {
        reason: String,
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
    /// The machine would not attach the terminal, or the machine went away; nothing follows.
    Failed { message: String },
}

/// One screen's live terminal: its bytes for the emulator, and keystrokes, sizes and prompts back.
/// It attaches again by itself, in the mode it was opened with and starting from a `Reset`, when the
/// link session starts over, when the machine's terminal hub is a new one, when the UI pulls again
/// after leaving more output than the view holds (`MAX_VIEW_BYTES`), and once the terminal's provider
/// is back after it went away.
pub struct MuxTerminalView {
    machine: Arc<Machine>,
    key: u64,
    terminal: String,
}

impl MuxTerminalView {
    pub(crate) fn new(machine: Arc<Machine>, key: u64, terminal: String) -> MuxTerminalView {
        MuxTerminalView {
            machine,
            key,
            terminal,
        }
    }

    pub fn terminal(&self) -> String {
        self.terminal.clone()
    }

    /// The next update; `None` after `Closed` or `Failed`, or once detached. One reader at a time.
    pub async fn next_update(&self) -> Option<MuxTerminalUpdate> {
        let shared = self.machine.shared();
        loop {
            let notify = {
                let mut state = shared.lock();
                match state.mux.views.take(self.key) {
                    TakeView::Taken(Taken::Update(update)) => return Some(update),
                    TakeView::Taken(Taken::Finished) => return None,
                    TakeView::Taken(Taken::Wait(notify)) => notify,
                    TakeView::Reattach(notify) => {
                        shared.mux_start(&mut state);
                        notify
                    }
                }
            };
            wait::notified(shared.runtime(), &notify, None).await;
        }
    }

    /// Keystrokes as the emulator encoded them; the first takes the size for this phone.
    pub fn send_input(&self, data: Vec<u8>) -> Result<(), ClientError> {
        self.send_bytes(Kind::Data, &data)
    }

    /// The emulator's answers to the program's queries: never typing, never a claim.
    pub fn send_automatic_input(&self, data: Vec<u8>) -> Result<(), ClientError> {
        self.send_bytes(Kind::AutomaticInput, &data)
    }

    /// The phone's grid and cell size in pixels. A passive view's size waits on the machine until
    /// it takes the size; a view attaching again asks for the last one.
    pub fn resize(
        &self,
        cols: u16,
        rows: u16,
        cell_w: u16,
        cell_h: u16,
    ) -> Result<(), ClientError> {
        let size = Resize {
            cols,
            rows,
            cell_w_px: cell_w,
            cell_h_px: cell_h,
        };
        let shared = self.machine.shared();
        let mut state = shared.lock();
        let view = state
            .mux
            .views
            .get_mut(self.key)
            .ok_or(ClientError::Closed)?;
        view.resize(size);
        match view.channel() {
            Some(channel) => send_frame(shared, channel, Kind::Resize, &size.encode()),
            None => Ok(()),
        }
    }

    /// Whether the terminal has the phone's keyboard focus; a passive view's focus goes nowhere.
    pub fn focus(&self, focused: bool) -> Result<(), ClientError> {
        let shared = self.machine.shared();
        let mut state = shared.lock();
        let view = state
            .mux
            .views
            .get_mut(self.key)
            .ok_or(ClientError::Closed)?;
        match view.channel() {
            Some(channel) => send_frame(shared, channel, Kind::Focus, &Focus { focused }.encode()),
            None => Ok(()),
        }
    }

    /// `take` makes the view active and lets it lead the size (send `resize` first, so the take
    /// carries the phone's grid); `false` gives the size back and makes it passive.
    pub async fn claim(&self, take: bool) -> Result<(), ClientError> {
        let shared = self.machine.shared();
        let asked = {
            let mut state = shared.lock();
            let channel = attached(&mut state, self.key)?;
            shared.mux_ask(&mut state, "mux.claim", ClaimParams { channel, take })?
        };
        asked.done().await
    }

    /// Pastes `text` and, with `submit`, presses Enter, as one step no keystroke splits; the
    /// machine refuses it with `Mux { kind }` (`HumanTyping`, `AgentBusy`, `AgentBlocked`,
    /// `Unsupported`) when `gate` says it must.
    pub async fn send(
        &self,
        text: String,
        submit: bool,
        gate: SendGate,
    ) -> Result<(), ClientError> {
        self.machine
            .shared()
            .mux_send_text(self.terminal.clone(), text, submit, gate)
            .await
    }

    /// Ctrl+C, as the program reads it from a keyboard.
    pub async fn interrupt(&self) -> Result<(), ClientError> {
        let params = TerminalParams {
            terminal: self.terminal.clone(),
        };
        self.machine.shared().mux_do("mux.interrupt", params).await
    }

    /// Stops the view and lets its channel go; dropping it does the same. The terminal runs on.
    pub fn detach(&self) {
        let shared = self.machine.shared();
        let mut state = shared.lock();
        if let Some(channel) = state.mux.views.close(self.key) {
            shared.mux_release(channel);
        }
    }

    /// Frames go out under the machine's lock, so a channel number is never sent into a link
    /// session that numbers its channels anew.
    fn send_bytes(&self, kind: Kind, data: &[u8]) -> Result<(), ClientError> {
        let shared = self.machine.shared();
        let mut state = shared.lock();
        let channel = attached(&mut state, self.key)?;
        data.chunks(MAX_DATA_BYTES)
            .try_for_each(|chunk| send_frame(shared, channel, kind, chunk))
    }
}

impl Shared {
    /// `mux.send`: it names the terminal, not a channel, so it needs no view attached.
    pub(crate) async fn mux_send_text(
        &self,
        terminal: String,
        text: String,
        submit: bool,
        gate: SendGate,
    ) -> Result<(), ClientError> {
        let params = SendParams {
            terminal,
            text,
            submit,
            gate,
        };
        self.mux_do("mux.send", params).await
    }
}

fn attached(state: &mut State, key: u64) -> Result<u32, ClientError> {
    let view = state.mux.views.get_mut(key).ok_or(ClientError::Closed)?;
    view.channel().ok_or_else(|| ClientError::InvalidRequest {
        detail: "the terminal is not attached".to_owned(),
    })
}

fn send_frame(
    shared: &Shared,
    channel: u32,
    kind: Kind,
    payload: &[u8],
) -> Result<(), ClientError> {
    let frame = Frame {
        channel,
        kind,
        payload,
    };
    shared
        .session()
        .send_mux_ctrl(frame.encode())
        .map_err(|failure| ClientError::NotSent { failure })
}

impl Drop for MuxTerminalView {
    fn drop(&mut self) {
        self.detach();
    }
}
