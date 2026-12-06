use std::sync::Arc;
use std::time::Duration;

use broski_link_core::{Link, CONFIG, STREAM_CONTROL, STREAM_MUX_CTRL};
use tokio::sync::mpsc;
use tokio::time::{timeout, Instant};
use tracing::debug;

use crate::bridge::BridgeIn;
use crate::clock;
use crate::conn::ConnSender;
use crate::device::{short, DeviceRecord};
use crate::registry::SessionState;

use super::bridge::BridgePump;
use super::screen::{ScreenIn, ScreenPump};
use super::{close_codes, Actor, Backlog, Input, MuxPump, SessionCommand, SessionDeps};

/// Which of the session's sources may be read this turn.
struct Gates {
    bridge: bool,
    screen: bool,
    mux: super::mux::MuxGates,
}

/// How long the session keeps trying to hand its CLOSE frame to a connection whose out queue is
/// full, and how long it then waits for the phone to acknowledge it.
const CLOSE_FLUSH: Duration = Duration::from_secs(1);
const CLOSE_ACK: Duration = Duration::from_secs(1);
/// A frame parked on a full out queue is retried this often, and one pass of the close waits this
/// long for an ack to arrive.
const OUT_RETRY: Duration = Duration::from_millis(5);
const CLOSE_FLUSH_STEP: Duration = Duration::from_millis(5);

impl Actor {
    pub(super) fn new(
        device: DeviceRecord,
        state: Arc<SessionState>,
        deps: Arc<SessionDeps>,
        commands: mpsc::Receiver<SessionCommand>,
    ) -> Actor {
        let bridge = BridgePump::new(
            deps.bridge_socket.clone(),
            deps.link_key.clone(),
            device.id.clone(),
            deps.monitor.clone(),
            device.name.clone(),
            deps.dial_timeout,
        );
        // `device` and `deps` go last: the fields before them are made from them.
        Actor {
            state,
            commands,
            status_rx: deps.monitor.subscribe(),
            routes_rx: deps.routes.subscribe(),
            dialogs_rx: deps.dialogs.clone(),
            shutdown: deps.shutdown.clone(),
            link: Link::client(CONFIG),
            sender: None,
            paired: None,
            pairing_revoke: None,
            pending_revoke: None,
            bridge,
            screen: ScreenPump::new(deps.screen_port),
            mux: MuxPump::new(deps.instance_id.clone(), deps.hub.clone()),
            last_bridge: None,
            pending_device: None,
            pending_screen: None,
            pending_control: Backlog::new(STREAM_CONTROL),
            pending_mux_ctrl: Backlog::new(STREAM_MUX_CTRL),
            pending_mux_data: None,
            read_open: true,
            screen_read_open: true,
            mux_read_open: true,
            pending_out: None,
            detached_at: Some(Instant::now()),
            close: None,
            device,
            deps,
        }
    }

    pub(super) async fn run(mut self) {
        loop {
            self.pump().await;
            if self.close.is_some() || self.idle_expired() || self.state.is_revoked() {
                self.revoked();
                break;
            }
            match self.next().await {
                Input::Command(command) => {
                    if !self.on_command(command).await {
                        break;
                    }
                }
                Input::Bridge(BridgeIn::Ready) => self.bridge_ready(),
                Input::Bridge(BridgeIn::Message(bytes)) => self.queue_for_device(bytes),
                Input::Bridge(BridgeIn::Closed { unsent }) => self.bridge_closed(unsent),
                Input::Screen(ScreenIn::Message(bytes)) => self.queue_screen_for_device(bytes),
                Input::Screen(ScreenIn::Ended(id)) => self.screen.ended(id),
                Input::Mux(input) => self.on_mux(input),
                Input::BridgeStatus => self.send_bridge_status(false),
                Input::Routes => self.send_routes(),
                Input::Dialogs => self.send_dialogs(),
                Input::Revoked => {
                    self.revoked();
                    break;
                }
                Input::Timer => {
                    self.link.handle_timeout(clock::now_ms());
                    self.bridge.retry();
                }
                Input::Shutdown => {
                    self.fail(close_codes::SHUTDOWN);
                    break;
                }
            }
        }
        self.finish().await;
    }

    fn revoked(&mut self) {
        if self.state.is_revoked() {
            self.fail(close_codes::REVOKED);
        }
    }

    async fn finish(mut self) {
        let code = self.close.unwrap_or(close_codes::IDLE_EXPIRED);
        if self.sender.is_some() {
            self.link.close(code);
            if self.flush_close().await {
                self.await_ack().await;
            }
        }
        if let Some(sender) = &self.sender {
            sender.close();
        }
        self.state.detached();
        debug!(device = short(&self.device.id), code, "session closed");
    }

    /// Sends what the session still holds, the CLOSE frame included, and gives up on a connection
    /// that cannot take it in `CLOSE_FLUSH`: the phone must be told why the session ended even
    /// when its out queue is full.
    async fn flush_close(&mut self) -> bool {
        let deadline = Instant::now() + CLOSE_FLUSH;
        loop {
            self.drain_events().await;
            if self.transmit() {
                return true;
            }
            if self.sender.is_none() || Instant::now() >= deadline {
                debug!(
                    device = short(&self.device.id),
                    "the close frame never went out"
                );
                return false;
            }
            self.take_acks().await;
        }
    }

    /// Waits for the phone to acknowledge everything, the CLOSE included, before the connection is
    /// torn down: a socket closed over data the phone has not read yet is reset, and the phone
    /// would lose the very frame that says why the session ended.
    async fn await_ack(&mut self) {
        let deadline = Instant::now() + CLOSE_ACK;
        while self.link.unacked_bytes() > 0 && self.sender.is_some() {
            if Instant::now() >= deadline {
                debug!(
                    device = short(&self.device.id),
                    "the phone never acknowledged the close"
                );
                return;
            }
            self.take_acks().await;
        }
    }

    /// Only acks still reach the link while the close is on its way out: the window they free is
    /// what lets the connection take the frames queued in front of it.
    async fn take_acks(&mut self) {
        let Ok(Some(SessionCommand::Wire { conn, bytes })) =
            timeout(CLOSE_FLUSH_STEP, self.commands.recv()).await
        else {
            return;
        };
        if self.sender.as_ref().map(ConnSender::id) != Some(conn) {
            return;
        }
        if let Err(error) = self.link.handle_wire(&bytes, clock::now_ms()) {
            debug!(error = %error, device = short(&self.device.id), "wire unit rejected while closing");
            self.sender = None;
        }
    }

    async fn next(&mut self) -> Input {
        let deadline = self.deadline();
        let gates = Gates {
            bridge: self.gate_open(),
            screen: self.screen_gate_open(),
            mux: self.mux_gates(),
        };
        // Shutdown is the one arm that keeps its priority; the rest are polled in a random order,
        // so a phone that never stops sending cannot starve the bridge's direction.
        let mut shutdown = self.shutdown.clone();
        tokio::select! {
            biased;
            _ = shutdown.wait_for(|stopped| *stopped) => Input::Shutdown,
            input = self.wait(deadline, gates) => input,
        }
    }

    async fn wait(&mut self, deadline: Instant, gates: Gates) -> Input {
        tokio::select! {
            command = self.commands.recv() => match command {
                Some(command) => Input::Command(command),
                None => Input::Shutdown,
            },
            incoming = super::bridge::input(&mut self.bridge, gates.bridge) => incoming,
            screen = super::screen::input(&mut self.screen, gates.screen) => screen,
            mux = super::mux::input(&mut self.mux, gates.mux) => mux,
            _ = self.status_rx.changed() => Input::BridgeStatus,
            _ = self.routes_rx.changed() => Input::Routes,
            _ = watch_changed(&mut self.dialogs_rx) => Input::Dialogs,
            _ = self.state.revoked() => Input::Revoked,
            _ = tokio::time::sleep_until(deadline) => Input::Timer,
        }
    }

    fn deadline(&self) -> Instant {
        let mut at = Instant::now() + Duration::from_secs(3600);
        // A frame parked because the connection's out queue was full is retried on its own, so a
        // quiet phone cannot leave the session holding data until the next thing it sends.
        if self.pending_out.is_some() {
            at = at.min(Instant::now() + OUT_RETRY);
        }
        if let Some(deadline) = self.link.poll_timeout() {
            at = at.min(clock::instant(deadline));
        }
        if let Some(retry) = self.bridge.deadline() {
            at = at.min(retry);
        }
        if let Some(detached) = self.detached_at {
            at = at.min(detached + self.deps.idle_limit);
        }
        at
    }

    fn idle_expired(&self) -> bool {
        self.detached_at
            .is_some_and(|detached| detached.elapsed() >= self.deps.idle_limit)
    }

    pub(super) fn fail(&mut self, code: u16) {
        if self.close.is_none() {
            self.close = Some(code);
        }
    }

    async fn on_command(&mut self, command: SessionCommand) -> bool {
        match command {
            SessionCommand::Accept {
                accepted,
                sender,
                paired,
                pairing_revoke,
                reply,
            } => {
                self.accept(*accepted, sender, paired, pairing_revoke);
                let _ = reply.send(());
                true
            }
            SessionCommand::Wire { conn, bytes } => {
                if self.sender.as_ref().map(ConnSender::id) != Some(conn) {
                    return true;
                }
                if let Err(error) = self.link.handle_wire(&bytes, clock::now_ms()) {
                    debug!(error = %error, device = short(&self.device.id), "wire unit rejected");
                    self.lose_connection();
                }
                true
            }
            SessionCommand::BridgeLetter { bytes, reply } => {
                let queued = self.bridge.queue(bytes);
                if queued {
                    self.bridge.ensure();
                    self.bridge.flush();
                }
                let _ = reply.send(queued);
                true
            }
            SessionCommand::Lost { conn } => {
                if self.sender.as_ref().map(ConnSender::id) == Some(conn) {
                    self.lose_connection();
                }
                true
            }
        }
    }
}

async fn watch_changed<T>(rx: &mut tokio::sync::watch::Receiver<T>) {
    if rx.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}
