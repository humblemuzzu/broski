//! Driving the `Link`: wire units in, sealed frames and outbound messages out, link events to the
//! app (`link_session_io.dart`).

use broski_link_core::{
    Error as LinkError, Link, LinkEvent, STREAM_BRIDGE, STREAM_CONTROL, STREAM_MUX_CTRL,
    STREAM_MUX_DATA, STREAM_SCREEN,
};
use tokio::sync::mpsc::error::TrySendError;
use tracing::debug;

use super::{Engine, Handshake, LiveActivityIntent, PushIntent};
use crate::control::{self, FromMachine, Malformed};
use crate::events::{locked, Event};
use crate::outbound::{SendFailure, Sink};
use crate::status::LinkState;
use crate::transport::Socket;

impl Engine {
    /// One whole wire unit: msg2 first, then one sealed frame each.
    pub(super) fn handle_wire(&mut self, bytes: &[u8]) {
        if let Err(error) = self.link.handle_wire(bytes, self.now_ms()) {
            debug!(%error, "wire unit rejected");
            self.on_failure();
            return;
        }
        self.drain_link();
    }

    /// Messages received before a close or a dead peer are still delivered: they arrived.
    pub(super) fn drain_link(&mut self) {
        while let Some(event) = self.link.poll_event() {
            match event {
                LinkEvent::Connected { resumed } => self.on_connected(resumed),
                LinkEvent::Message { stream, bytes } => self.deliver(stream, bytes),
                LinkEvent::PeerClosed(code) => self.on_peer_closed(code),
                LinkEvent::Dead => self.on_failure(),
            }
            if self.finished {
                return;
            }
        }
    }

    /// `resumed = false` after an earlier session means the machine started a new one: every
    /// message queued for the old one is dropped and reported, and the status says so.
    fn on_connected(&mut self, resumed: bool) {
        self.shared.set_caps(self.link.negotiated_caps());
        let reset = !resumed && self.has_session;
        self.has_session = true;
        if let Some(pairing) = self.pairing.as_mut() {
            pairing.secret = None;
        }
        let dropped = self.ready_outbound(reset);
        for tag in dropped {
            self.emit_failure(tag, SendFailure::SessionReset);
        }
        self.handshake = Handshake {
            sent: true,
            ..Handshake::default()
        };
        self.retry.reset();
        self.refusals.reset();
        let session_reset = self.close.take_resync(reset);
        self.set_state(LinkState::Connected {
            resumed,
            session_reset,
        });
    }

    /// Opens the outbound queue with this phone's `hello` and push registration in front.
    fn ready_outbound(&mut self, reset: bool) -> Vec<Option<String>> {
        let push = match &self.push {
            Some(PushIntent::Register { platform, token }) => match self.record.push_key() {
                Ok(key) => Some(control::push_register(*platform, token, &key)),
                Err(_) => None,
            },
            Some(PushIntent::Unregister) => Some(control::push_unregister()),
            None => None,
        };
        let live_activity = match &self.live_activity {
            Some(LiveActivityIntent::Register { token }) => {
                Some(control::live_activity_register(token))
            }
            Some(LiveActivityIntent::Unregister) => Some(control::live_activity_unregister()),
            None => None,
        };
        let notify = self.notify.as_ref().map(control::notify_prefs);
        let screen_pref = self.remote_screen.map(control::screen_pref);
        let hello = control::hello(&self.options.device_name, self.options.platform);
        let mut outbound = locked(&self.shared.outbound);
        let dropped = if reset { outbound.reset() } else { Vec::new() };
        if let Some(screen_pref) = screen_pref {
            outbound.push_front(STREAM_CONTROL, screen_pref);
        }
        if let Some(notify) = notify {
            outbound.push_front(STREAM_CONTROL, notify);
        }
        if let Some(live_activity) = live_activity {
            outbound.push_front(STREAM_CONTROL, live_activity);
        }
        if let Some(push) = push {
            outbound.push_front(STREAM_CONTROL, push);
        }
        outbound.push_front(STREAM_CONTROL, hello);
        outbound.set_ready(true);
        dropped
    }

    fn deliver(&mut self, stream: u32, bytes: Vec<u8>) {
        match stream {
            STREAM_BRIDGE => self.shared.emit(Event::Bridge(bytes)),
            STREAM_SCREEN => self.shared.emit(Event::Screen(bytes)),
            STREAM_MUX_CTRL => self.shared.emit(Event::MuxCtrl(bytes)),
            STREAM_MUX_DATA => self.shared.emit(Event::MuxData(bytes)),
            STREAM_CONTROL => match control::parse(&bytes) {
                Ok(Some(FromMachine::Paired(paired))) => self.on_paired(paired),
                Ok(Some(FromMachine::Routes(routes))) => self.on_routes(routes),
                Ok(Some(FromMachine::Bridge(status))) => {
                    self.shared.emit(Event::BridgeStatus(status))
                }
                Ok(Some(FromMachine::MacDialogs(dialogs))) => {
                    self.shared.emit(Event::MacDialogs(dialogs))
                }
                Ok(None) => {}
                Err(Malformed(reason)) => debug!(reason, "control message refused"),
            },
            _ => debug!(stream, "message on an unknown stream"),
        }
    }

    /// Pumps the outbound queue into the link while it has a transport, then hands every sealed
    /// frame to the current socket's writer.
    pub(super) fn flush(&mut self) {
        if self.link.is_connected() {
            let mut sink = LinkSink {
                now_ms: self.now_ms(),
                link: &mut self.link,
            };
            let rejected = locked(&self.shared.outbound).pump(&mut sink);
            for tag in rejected {
                self.emit_failure(tag, SendFailure::Rejected);
            }
            self.shared.outbound_moved.notify_waiters();
        }
        self.transmit();
    }

    /// A frame the writer has no room for waits in `pending_wire`: it is already sealed, so it
    /// must go out next and cannot be dropped.
    pub(super) fn transmit(&mut self) {
        let Some(writer) = self.current.as_ref().and_then(Socket::out).cloned() else {
            return;
        };
        loop {
            let frame = match self.pending_wire.take() {
                Some(frame) => frame,
                None => match self.link.poll_transmit() {
                    Ok(Some(frame)) => frame,
                    Ok(None) => return,
                    Err(error) => {
                        debug!(%error, "frame could not be sealed");
                        self.on_failure();
                        return;
                    }
                },
            };
            match writer.try_send(frame) {
                Ok(()) => {}
                Err(TrySendError::Full(frame)) => {
                    self.pending_wire = Some(frame);
                    return;
                }
                // The writer is gone; the reader reports the socket closed.
                Err(TrySendError::Closed(_)) => return,
            }
        }
    }

    /// The connection is gone; the link keeps its session for the next resume, and the outbound
    /// queue holds everything until a handshake completes.
    pub(super) fn detach_link(&mut self) {
        self.link.disconnect();
        self.pending_wire = None;
        locked(&self.shared.outbound).set_ready(false);
    }

    pub(super) fn emit_failure(&self, tag: Option<String>, reason: SendFailure) {
        self.shared.emit(Event::SendFailed { tag, reason });
    }
}

struct LinkSink<'a> {
    link: &'a mut Link,
    now_ms: u64,
}

impl Sink for LinkSink<'_> {
    fn send(&mut self, stream: u32, bytes: &[u8]) -> Result<(), LinkError> {
        self.link.send(stream, bytes, self.now_ms)
    }

    fn unacked_on(&self, stream: u32) -> usize {
        self.link.unacked_bytes_on(stream)
    }
}
