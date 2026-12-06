use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;

use broski_link_core::crypto::PublicBundle;
use broski_link_core::{
    CAP_MUX, STREAM_BRIDGE, STREAM_CONTROL, STREAM_MUX_CTRL, STREAM_MUX_DATA, STREAM_SCREEN,
};
use tokio::sync::mpsc;

use crate::control::{self, PushPlatform};
use crate::engine::{Command, Engine, LiveActivityIntent, Pairing, Parts, PushIntent};
use crate::error::Error;
use crate::events::{locked, Event, Shared};
use crate::identity::DeviceIdentity;
use crate::notify::NotifyPrefs;
use crate::options::SessionOptions;
use crate::outbound::SendFailure;
use crate::record::MachineRecord;
use crate::runtime::LinkRuntime;
use crate::status::Status;

/// The link to one paired machine. Sessions are independent: an app holds one per machine, all on
/// one `LinkRuntime`.
///
/// Every method returns at once; the work happens on the runtime. Dropping the session stops it
/// quietly and the machine keeps its side for a later resume; `close` ends it on the machine too.
pub struct Session {
    shared: Arc<Shared>,
    commands: mpsc::UnboundedSender<Command>,
    machine_id: String,
    remote_screen: AtomicU8,
    _runtime: LinkRuntime,
}

impl Session {
    /// Starts dialling the machine of a stored record.
    pub fn start(
        runtime: &LinkRuntime,
        identity: &DeviceIdentity,
        record: MachineRecord,
        options: SessionOptions,
    ) -> Result<Session, Error> {
        let server = record.validate()?;
        if record.device_id != identity.id() {
            return Err(Error::Record(
                "the record belongs to another device identity",
            ));
        }
        Ok(Session::spawn(
            runtime, identity, server, record, None, options,
        ))
    }

    pub(crate) fn spawn(
        runtime: &LinkRuntime,
        identity: &DeviceIdentity,
        server: PublicBundle,
        record: MachineRecord,
        pairing: Option<Pairing>,
        options: SessionOptions,
    ) -> Session {
        let shared = Arc::new(Shared::new());
        let (commands, receiver) = mpsc::unbounded_channel();
        let machine_id = record.id.clone();
        let engine = Engine::new(Parts {
            shared: Arc::clone(&shared),
            commands: receiver,
            identity: identity.clone(),
            server,
            record,
            pairing,
            options,
        });
        runtime.handle().spawn(engine.run());
        Session {
            shared,
            commands,
            machine_id,
            remote_screen: AtomicU8::new(0),
            _runtime: runtime.clone(),
        }
    }

    pub fn machine_id(&self) -> &str {
        &self.machine_id
    }

    pub fn status(&self) -> Status {
        self.shared.status()
    }

    /// The capabilities (`CAP_*`) the machine and this phone negotiated in the last handshake;
    /// 0 before the first one completes.
    pub fn caps(&self) -> u32 {
        self.shared.caps()
    }

    /// The next event, in order; `None` once the session has ended and every event was read.
    /// One reader at a time.
    pub async fn next_event(&self) -> Option<Event> {
        self.shared.next_event().await
    }

    /// Queues one bridge message. A refusal known now comes back now; one decided later comes as
    /// `Event::SendFailed` with `tag`.
    pub fn send_bridge(&self, frame: Vec<u8>, tag: Option<String>) -> Result<(), SendFailure> {
        self.queue(STREAM_BRIDGE, frame, tag)
    }

    /// Queues one screen tunnel frame on `STREAM_SCREEN`.
    pub fn send_screen(&self, frame: Vec<u8>) -> Result<(), SendFailure> {
        self.queue(STREAM_SCREEN, frame, None)
    }

    /// Queues one mux frame on `STREAM_MUX_CTRL`, ahead of every bridge, screen and mux data
    /// message. `Unsupported` unless the machine negotiated `CAP_MUX`.
    pub fn send_mux_ctrl(&self, frame: Vec<u8>) -> Result<(), SendFailure> {
        self.queue_mux(STREAM_MUX_CTRL, frame)
    }

    /// Queues one mux frame on `STREAM_MUX_DATA`. `Unsupported` unless the machine negotiated
    /// `CAP_MUX`.
    pub fn send_mux_data(&self, frame: Vec<u8>) -> Result<(), SendFailure> {
        self.queue_mux(STREAM_MUX_DATA, frame)
    }

    /// Resolves once the bulk tier (bridge, screen and mux data) holds at most `max` bytes the link
    /// has not taken, so a sender of many messages (an upload) keeps the tier's budget for the
    /// others; `Closed` once the session is over. While the link is down it waits for it to return.
    pub async fn bulk_drained(&self, max: usize) -> Result<(), SendFailure> {
        loop {
            let moved = self.shared.outbound_moved.notified();
            tokio::pin!(moved);
            moved.as_mut().enable();
            match locked(&self.shared.outbound).bulk_queued() {
                None => return Err(SendFailure::Closed),
                Some(queued) if queued <= max => return Ok(()),
                Some(_) => {}
            }
            moved.await;
        }
    }

    /// Asks the machine to restart its bridge.
    pub fn restart_bridge(&self) -> Result<(), SendFailure> {
        self.queue(STREAM_CONTROL, control::bridge_restart(), None)
    }

    /// Has the machine seal its alerts for this push token with the record's push key; repeated on
    /// every connect until replaced.
    pub fn register_push(&self, platform: PushPlatform, token: String) {
        self.command(Command::Push(Some(PushIntent::Register {
            platform,
            token,
        })));
    }

    pub fn unregister_push(&self) {
        self.command(Command::Push(Some(PushIntent::Unregister)));
    }

    /// Tells the machine which alerts to send this phone; repeated on every connect, so a machine
    /// that restarted has it again.
    pub fn set_notify_prefs(&self, prefs: NotifyPrefs) {
        self.command(Command::Notify(prefs));
    }

    /// Tells the machine whether this phone has opted into experimental Remote Mac Screen.
    pub fn set_remote_screen(&self, enabled: bool) {
        let next = if enabled { 2 } else { 1 };
        if self.remote_screen.swap(next, Ordering::AcqRel) == next {
            return;
        }
        let queued = matches!(self.status().state, crate::LinkState::Connected { .. })
            && self
                .queue(STREAM_CONTROL, control::screen_pref(enabled), None)
                .is_ok();
        self.command(Command::RemoteScreen { enabled, queued });
    }

    /// Registers the active iOS Live Activity push token with the machine; repeated on connect.
    pub fn register_live_activity(&self, token: String) {
        self.command(Command::LiveActivity(Some(LiveActivityIntent::Register {
            token,
        })));
    }

    pub fn unregister_live_activity(&self) {
        self.command(Command::LiveActivity(Some(LiveActivityIntent::Unregister)));
    }

    /// The app went to the background.
    pub fn pause(&self) {
        self.command(Command::Pause);
    }

    pub fn resume(&self) {
        self.command(Command::Resume);
    }

    /// The phone's network changed: every route is raced again and the session resumes.
    pub fn network_changed(&self) {
        self.command(Command::NetworkChanged);
    }

    /// `host:port` routes the platform's browse (`NWBrowser`, `NsdManager`) found for this
    /// machine, newest first.
    pub fn lan_discovered(&self, routes: Vec<String>) {
        self.command(Command::LanDiscovered(routes));
    }

    /// Ends the session here and on the machine.
    pub fn close(&self) {
        self.command(Command::Close);
    }

    fn queue(&self, stream: u32, bytes: Vec<u8>, tag: Option<String>) -> Result<(), SendFailure> {
        locked(&self.shared.outbound).push(stream, bytes, tag)?;
        self.shared.outbound_ready.notify_one();
        Ok(())
    }

    fn queue_mux(&self, stream: u32, frame: Vec<u8>) -> Result<(), SendFailure> {
        if self.caps() & CAP_MUX == 0 {
            return Err(SendFailure::Unsupported);
        }
        self.queue(stream, frame, None)
    }

    /// A command to an engine that has finished goes nowhere, which is what it asks for anyway.
    fn command(&self, command: Command) {
        let _ = self.commands.send(command);
    }
}
