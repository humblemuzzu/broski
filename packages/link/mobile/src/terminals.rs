//! The machine's terminals over the link: a Terminals screen's workspace, a terminal screen's view,
//! their values, and the capability bit a machine serves them under. The model records
//! (`MuxProvider`, `MuxGroup`, `MuxTerminal`, `MuxStatus`, `MuxPreview`, …) are `broski-mux-proto`'s
//! own, exported by its `uniffi` feature.

use std::sync::Arc;

use broski_client as client;
use broski_client::{ClientError, MuxSnapshot, MuxTerminalUpdate, MuxUploadProgress, CAP_MUX};
use broski_mux_proto::{
    Group, Preview, Provider, SendGate, Status, Terminal, Uploaded, FEATURE_CLIPBOARD,
    FEATURE_HANDOFF, FEATURE_UPLOAD,
};

/// The `Machine.caps()` bit of a machine that serves its terminals over the link; without it the
/// app shows "Update Broski on this Mac".
#[uniffi::export]
pub fn cap_mux() -> u32 {
    CAP_MUX
}

/// The `MuxWorkspace.features()` of a machine that takes uploads into its terminals.
#[uniffi::export]
pub fn mux_feature_upload() -> String {
    FEATURE_UPLOAD.to_owned()
}

/// The `MuxWorkspace.features()` of a machine whose pasteboard `clipboard_set` writes.
#[uniffi::export]
pub fn mux_feature_clipboard() -> String {
    FEATURE_CLIPBOARD.to_owned()
}

/// The `MuxWorkspace.features()` of a machine that continues a conversation in a terminal.
#[uniffi::export]
pub fn mux_feature_handoff() -> String {
    FEATURE_HANDOFF.to_owned()
}

/// An uploaded file's path as one shell word, for the app to insert when `MuxUploaded.pasted` is
/// false.
#[uniffi::export]
pub fn mux_quoted_path(path: String) -> String {
    client::quoted_path(&path)
}

#[uniffi::remote(Record)]
pub struct MuxSnapshot {
    pub live: bool,
    pub providers: Vec<Provider>,
    pub groups: Vec<Group>,
    pub terminals: Vec<Terminal>,
    pub previews: Vec<Preview>,
}

#[uniffi::remote(Enum)]
pub enum MuxTerminalUpdate {
    Output {
        data: Vec<u8>,
    },
    Reset {
        history_bytes: u32,
    },
    SizeControl {
        cols: u16,
        rows: u16,
        leads: bool,
    },
    Reattaching,
    Title {
        title: String,
    },
    Status {
        status: Option<Status>,
    },
    Clipboard {
        text: String,
    },
    Closed {
        reason: String,
        exit_code: Option<i32>,
        signal: Option<i32>,
    },
    Failed {
        message: String,
    },
}

/// Every provider's terminals on one machine, for a Terminals screen. Every workspace of a machine
/// shares one subscription; previews are read while any workspace asks for them.
#[derive(uniffi::Object)]
pub struct MuxWorkspace(pub(crate) Arc<client::MuxWorkspace>);

#[uniffi::export]
impl MuxWorkspace {
    pub fn snapshot(&self) -> MuxSnapshot {
        self.0.snapshot()
    }

    /// The state each time it changes, at most 30 times a second, starting with the state now;
    /// `None` once stopped or the machine ended.
    pub async fn next_change(&self) -> Option<MuxSnapshot> {
        self.0.next_change().await
    }

    /// Whether this workspace shows previews, as while its screen is visible.
    pub fn set_previews(&self, on: bool) {
        self.0.set_previews(on);
    }

    pub async fn set_provider_enabled(
        &self,
        provider: String,
        enabled: bool,
    ) -> Result<(), ClientError> {
        self.0.set_provider_enabled(provider, enabled).await
    }

    pub async fn rescan(&self) -> Result<(), ClientError> {
        self.0.rescan().await
    }

    /// A new terminal in `cwd` (the person's home without one) running `argv` or the login shell;
    /// its id.
    pub async fn create(
        &self,
        provider: Option<String>,
        cwd: Option<String>,
        argv: Option<Vec<String>>,
    ) -> Result<String, ClientError> {
        self.0.create(provider, cwd, argv).await
    }

    /// With `undo_secs` above 0, a provider whose caps say `undo_close` keeps it that long.
    pub async fn close(&self, terminal: String, undo_secs: u32) -> Result<(), ClientError> {
        self.0.close(terminal, undo_secs).await
    }

    pub async fn undo_close(&self, terminal: String) -> Result<(), ClientError> {
        self.0.undo_close(terminal).await
    }

    /// What the machine serves beside terminals (`mux_feature_*`), once a snapshot is `live`.
    pub fn features(&self) -> Vec<String> {
        self.0.features()
    }

    /// Starts sending a file into `terminal`, at most 25 MiB; refused at once past the bounds.
    pub fn upload(
        &self,
        terminal: String,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<Arc<MuxUpload>, ClientError> {
        self.0
            .upload(terminal, name, bytes)
            .map(|upload| Arc::new(MuxUpload(upload)))
    }

    /// Pastes `text` into `terminal` (with `submit`, and Enter) without a view of it; refused as
    /// `ClientError.Mux` when `gate` says it must.
    pub async fn send(
        &self,
        terminal: String,
        text: String,
        submit: bool,
        gate: SendGate,
    ) -> Result<(), ClientError> {
        self.0.send(terminal, text, submit, gate).await
    }

    /// Text the person sends to the Mac's pasteboard.
    pub async fn clipboard_set(&self, text: String) -> Result<(), ClientError> {
        self.0.clipboard_set(text).await
    }

    /// Continues a conversation the bridge hosts in a new terminal; its id. Refused
    /// `ClientError.Mux(AgentBusy)` while the conversation works.
    pub async fn handoff(
        &self,
        backend: String,
        session_id: String,
        provider: Option<String>,
    ) -> Result<String, ClientError> {
        self.0.handoff(backend, session_id, provider).await
    }

    pub fn stop(&self) {
        self.0.stop();
    }
}

#[uniffi::remote(Record)]
pub struct MuxUploadProgress {
    pub sent: u64,
    pub total: u64,
}

/// A file on its way into a terminal. It goes on whether or not anything awaits it, so `cancel`
/// stops it where an awaited call could not be cancelled; releasing it cancels too.
#[derive(uniffi::Object)]
pub struct MuxUpload(Arc<client::MuxUpload>);

#[uniffi::export]
impl MuxUpload {
    /// The bytes sent each time they grow, starting with how far it is now; `None` once it ended.
    pub async fn next_progress(&self) -> Option<MuxUploadProgress> {
        self.0.next_progress().await
    }

    /// Stops it; the Mac keeps nothing of it unless its last byte had landed.
    pub fn cancel(&self) {
        self.0.cancel();
    }

    /// Where the file landed and whether the provider typed its path itself; `None` once cancelled.
    pub async fn finish(&self) -> Result<Option<Uploaded>, ClientError> {
        self.0.finish().await
    }
}

/// A terminal screen's live terminal: bytes for its emulator, keystrokes, sizes and prompts back.
#[derive(uniffi::Object)]
pub struct MuxTerminalView(pub(crate) Arc<client::MuxTerminalView>);

#[uniffi::export]
impl MuxTerminalView {
    pub fn terminal(&self) -> String {
        self.0.terminal()
    }

    /// The next update; `None` after `Closed` or `Failed`, or once detached.
    pub async fn next_update(&self) -> Option<MuxTerminalUpdate> {
        self.0.next_update().await
    }

    /// Keystrokes; the first takes the size for this phone.
    pub fn send_input(&self, data: Vec<u8>) -> Result<(), ClientError> {
        self.0.send_input(data)
    }

    /// The emulator's answers to the program's queries.
    pub fn send_automatic_input(&self, data: Vec<u8>) -> Result<(), ClientError> {
        self.0.send_automatic_input(data)
    }

    pub fn resize(
        &self,
        cols: u16,
        rows: u16,
        cell_w: u16,
        cell_h: u16,
    ) -> Result<(), ClientError> {
        self.0.resize(cols, rows, cell_w, cell_h)
    }

    pub fn focus(&self, focused: bool) -> Result<(), ClientError> {
        self.0.focus(focused)
    }

    /// `take` leads the size from this phone (`resize` first); `false` gives it back.
    pub async fn claim(&self, take: bool) -> Result<(), ClientError> {
        self.0.claim(take).await
    }

    /// The text pasted and, with `submit`, Enter, as one step; refused as `ClientError.Mux`.
    pub async fn send(
        &self,
        text: String,
        submit: bool,
        gate: SendGate,
    ) -> Result<(), ClientError> {
        self.0.send(text, submit, gate).await
    }

    pub async fn interrupt(&self) -> Result<(), ClientError> {
        self.0.interrupt().await
    }

    /// Stops the view; the terminal goes on running on the machine.
    pub fn detach(&self) {
        self.0.detach();
    }
}
