use std::sync::Arc;

use broski_client as client;
use broski_client::{ClientError, MacDialog, MachineEvent, MachineStatus};
use broski_contract::{
    BackendDescriptor, BackendId, BackendStatus, ClientMessage, CommandsListResult,
    ModelsListResult, ModesListResult, ServerMessage, SessionQuery, SessionRef, TerminalId,
};
use broski_link_session::{NotifyPrefs, PushPlatform};
use broski_mux_proto::AttachMode;

use crate::record::MachineRecord;
use crate::screen::{ScreenCredentials, ScreenView};
use crate::terminals::{MuxTerminalView, MuxWorkspace};
use crate::views::{SessionList, SessionView, TerminalView};

/// One paired machine: the contract over its link, its catalog, and the views opened on it.
#[derive(uniffi::Object)]
pub struct Machine(Arc<client::Machine>);

impl Machine {
    pub(crate) fn wrap(machine: Arc<client::Machine>) -> Arc<Machine> {
        Arc::new(Machine(machine))
    }
}

#[uniffi::export]
impl Machine {
    pub fn id(&self) -> String {
        self.0.id()
    }

    /// The record as it stands, to persist after pairing and after every `RecordChanged`.
    pub fn record(&self) -> Arc<MachineRecord> {
        Arc::new(MachineRecord(self.0.record()))
    }

    pub fn status(&self) -> MachineStatus {
        self.0.status()
    }

    /// The next event; `None` once the machine has ended (forgotten, replaced or revoked) and
    /// everything was read. One reader at a time.
    pub async fn next_event(&self) -> Option<MachineEvent> {
        self.0.next_event().await
    }

    /// Any contract request but hello, attaches and detaches; the answer is the `….result` message,
    /// and the bridge's `error{…}` is `ClientError.Refused`.
    pub async fn request(&self, message: ClientMessage) -> Result<ServerMessage, ClientError> {
        self.0.request(message).await
    }

    /// A view of `session`, attached now or as soon as the bridge is ready.
    pub fn attach(&self, session: SessionRef) -> Result<Arc<SessionView>, ClientError> {
        Arc::clone(&self.0)
            .attach(session)
            .map(|view| Arc::new(SessionView(view)))
    }

    /// A view of the terminal `id`, from `term.open` or `term.list`.
    pub fn terminal(&self, id: TerminalId) -> Result<Arc<TerminalView>, ClientError> {
        Arc::clone(&self.0)
            .terminal(id)
            .map(|view| Arc::new(TerminalView(view)))
    }

    /// The capabilities the machine and this phone agreed on (`capMux()` and the other `CAP_*`
    /// bits); 0 before the first handshake, current from each `StatusChanged` on.
    pub fn caps(&self) -> u32 {
        self.0.caps()
    }

    /// Every provider's terminals on the machine, kept current.
    pub fn watch_terminals(&self) -> Result<Arc<MuxWorkspace>, ClientError> {
        Arc::clone(&self.0)
            .watch_terminals()
            .map(|workspace| Arc::new(MuxWorkspace(workspace)))
    }

    /// The terminal whose program runs `session`, for a chat's "Open live terminal"; known while
    /// the inbox follows the machine's terminals.
    pub fn live_terminal(&self, session: SessionRef) -> Option<String> {
        self.0.live_terminal(&session)
    }

    /// The conversation the program in `terminal` runs, for a terminal screen's "Reader".
    pub fn linked_session(&self, terminal: String) -> Option<SessionRef> {
        self.0.linked_session(&terminal)
    }

    /// A live view of `terminal` at the phone's grid and cell size; `Passive` watches at the size
    /// another screen sets until `claim` or the first keystroke.
    pub fn attach_terminal(
        &self,
        terminal: String,
        mode: AttachMode,
        cols: u16,
        rows: u16,
        cell_w: u16,
        cell_h: u16,
    ) -> Result<Arc<MuxTerminalView>, ClientError> {
        Arc::clone(&self.0)
            .attach_terminal(terminal, mode, cols, rows, cell_w, cell_h)
            .map(|view| Arc::new(MuxTerminalView(view)))
    }

    /// Opens a live remote screen view of this Mac over Broski Link.
    pub fn open_screen(
        &self,
        credentials: Option<ScreenCredentials>,
    ) -> Result<Arc<ScreenView>, ClientError> {
        Arc::clone(&self.0)
            .open_screen(credentials.map(ScreenCredentials::into_core))
            .map(|view| Arc::new(ScreenView(view)))
    }

    /// Active on-screen macOS system dialogs reported by this machine's daemon.
    pub fn mac_dialogs(&self) -> Vec<MacDialog> {
        self.0.mac_dialogs()
    }

    /// `backend`'s sessions newest first, kept current; `query.cwd` spelled as the bridge spells
    /// directories.
    pub fn session_list(
        &self,
        backend: BackendId,
        query: SessionQuery,
    ) -> Result<Arc<SessionList>, ClientError> {
        Arc::clone(&self.0)
            .session_list(backend, query)
            .map(|list| Arc::new(SessionList(list)))
    }

    pub async fn backends(&self) -> Result<Vec<BackendDescriptor>, ClientError> {
        self.0.backends().await
    }

    pub async fn backend_status(&self, backend: BackendId) -> Result<BackendStatus, ClientError> {
        self.0.backend_status(backend).await
    }

    pub async fn models(
        &self,
        backend: BackendId,
        cwd: Option<String>,
        include_unavailable: bool,
    ) -> Result<ModelsListResult, ClientError> {
        self.0.models(backend, cwd, include_unavailable).await
    }

    pub async fn commands(
        &self,
        backend: BackendId,
        cwd: Option<String>,
        session: Option<SessionRef>,
    ) -> Result<CommandsListResult, ClientError> {
        self.0.commands(backend, cwd, session).await
    }

    pub async fn modes(
        &self,
        backend: BackendId,
        cwd: Option<String>,
    ) -> Result<ModesListResult, ClientError> {
        self.0.modes(backend, cwd).await
    }

    /// Has the machine seal its alerts for this push token, on every connect until replaced.
    pub fn register_push(&self, platform: PushPlatform, token: String) {
        self.0.register_push(platform, token);
    }

    pub fn unregister_push(&self) {
        self.0.unregister_push();
    }

    /// Tells the machine which alerts to send this phone (and which sessions are muted), on every
    /// connect until replaced: a push the person turned off is never sent.
    pub fn set_notify_prefs(&self, prefs: NotifyPrefs) {
        self.0.set_notify_prefs(prefs);
    }

    /// Tells the machine whether this phone has opted into experimental Remote Mac Screen.
    pub fn set_remote_screen(&self, enabled: bool) {
        self.0.set_remote_screen(enabled);
    }

    /// Registers the active iOS Live Activity push token so the machine can update it while the app
    /// is in the background.
    pub fn register_live_activity(&self, token: String) {
        self.0.register_live_activity(token);
    }

    pub fn unregister_live_activity(&self) {
        self.0.unregister_live_activity();
    }

    /// `host:port` routes the platform's browse (`NWBrowser`, `NsdManager`) found for this machine,
    /// newest first.
    pub fn lan_discovered(&self, routes: Vec<String>) {
        self.0.lan_discovered(routes);
    }

    /// Asks the machine to restart its bridge.
    pub fn restart_bridge(&self) -> Result<(), ClientError> {
        self.0.restart_bridge()
    }
}
