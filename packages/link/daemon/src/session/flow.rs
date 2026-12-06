use std::collections::VecDeque;

use broski_link_core::{Error, Link, CAP_MUX, STREAM_BRIDGE, STREAM_MUX_DATA, STREAM_SCREEN};
use tracing::{debug, warn};

use crate::clock;
use crate::device::short;
use crate::limits::{
    BRIDGE_READ_HIGH, BRIDGE_READ_LOW, MUX_DATA_READ_HIGH, MUX_DATA_READ_LOW, SCREEN_READ_HIGH,
    SCREEN_READ_LOW,
};

use super::mux::MuxGates;
use super::{close_codes, Actor};

const BACKLOG: usize = 64;

/// The small messages of one stream the link would not take yet, in the order they were produced.
/// Each one is an answer or a report the phone is owed, so it waits rather than being dropped.
pub(super) struct Backlog {
    stream: u32,
    queued: VecDeque<Vec<u8>>,
}

impl Backlog {
    pub(super) fn new(stream: u32) -> Backlog {
        Backlog {
            stream,
            queued: VecDeque::new(),
        }
    }

    /// Queues one message behind everything already waiting, so the stream keeps its order. False
    /// when it was dropped, which is the caller's sign not to record it as sent.
    fn push(&mut self, link: &mut Link, device: &str, bytes: Vec<u8>) -> bool {
        if !self.queued.is_empty() {
            return self.park(device, bytes);
        }
        match try_send(link, device, self.stream, bytes) {
            Ok(()) => true,
            Err(bytes) => self.park(device, bytes),
        }
    }

    fn retry(&mut self, link: &mut Link, device: &str) {
        while let Some(bytes) = self.queued.pop_front() {
            if let Err(bytes) = try_send(link, device, self.stream, bytes) {
                self.queued.push_front(bytes);
                break;
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.queued.is_empty()
    }

    fn park(&mut self, device: &str, bytes: Vec<u8>) -> bool {
        if self.queued.len() >= BACKLOG {
            warn!(
                device = short(device),
                stream = self.stream,
                len = bytes.len(),
                "backlog is full; a message is lost"
            );
            return false;
        }
        self.queued.push_back(bytes);
        true
    }
}

impl Actor {
    /// Hysteresis over the link's unacked window. Not polling the bridge socket is what pushes the
    /// slowness back at the bridge: the reader blocks on a full queue, then the socket buffer fills.
    pub(super) fn gate_open(&mut self) -> bool {
        let unacked = self.link.unacked_bytes();
        if self.read_open && unacked >= BRIDGE_READ_HIGH {
            self.read_open = false;
            debug!(
                device = short(&self.device.id),
                unacked, "bridge read gate shut"
            );
        } else if !self.read_open && unacked < BRIDGE_READ_LOW {
            self.read_open = true;
            debug!(
                device = short(&self.device.id),
                unacked, "bridge read gate open"
            );
        }
        self.read_open && self.pending_device.is_none()
    }

    pub(super) fn screen_gate_open(&mut self) -> bool {
        let unacked = self.link.unacked_bytes();
        if self.screen_read_open && unacked >= SCREEN_READ_HIGH {
            self.screen_read_open = false;
        } else if !self.screen_read_open && unacked < SCREEN_READ_LOW {
            self.screen_read_open = true;
        }
        self.screen_read_open && self.pending_screen.is_none()
    }

    /// Terminal output is read only while stream 4 holds under its own high mark and the whole
    /// window under the bridge's, so a keystroke's echo never waits behind much output.
    fn mux_data_gate_open(&mut self) -> bool {
        let unacked = self.link.unacked_bytes_on(STREAM_MUX_DATA);
        if self.mux_read_open && unacked >= MUX_DATA_READ_HIGH {
            self.mux_read_open = false;
        } else if !self.mux_read_open && unacked < MUX_DATA_READ_LOW {
            self.mux_read_open = true;
        }
        self.mux_read_open
            && self.pending_mux_data.is_none()
            && self.link.unacked_bytes() < BRIDGE_READ_HIGH
    }

    pub(super) fn mux_gates(&mut self) -> MuxGates {
        MuxGates {
            control: self.pending_mux_ctrl.is_empty(),
            data: self.mux_data_gate_open(),
        }
    }

    /// Read on demand: a fresh session replaces `link`, and with it what was negotiated.
    pub(super) fn mux_enabled(&self) -> bool {
        self.link.negotiated_caps() & CAP_MUX != 0
    }

    pub(super) fn queue_for_device(&mut self, bytes: Vec<u8>) {
        if let Err(bytes) = try_send(&mut self.link, &self.device.id, STREAM_BRIDGE, bytes) {
            self.pending_device = Some(bytes);
        }
    }

    pub(super) fn queue_screen_for_device(&mut self, bytes: Vec<u8>) {
        if let Err(bytes) = try_send(&mut self.link, &self.device.id, STREAM_SCREEN, bytes) {
            self.pending_screen = Some(bytes);
        }
    }

    pub(super) fn queue_mux_ctrl_for_device(&mut self, bytes: Vec<u8>) {
        self.pending_mux_ctrl
            .push(&mut self.link, &self.device.id, bytes);
    }

    pub(super) fn queue_mux_data_for_device(&mut self, bytes: Vec<u8>) {
        if let Err(bytes) = try_send(&mut self.link, &self.device.id, STREAM_MUX_DATA, bytes) {
            self.pending_mux_data = Some(bytes);
        }
    }

    /// False when the message was dropped, which is the caller's sign not to record it as sent.
    pub(super) fn push_control(&mut self, bytes: Vec<u8>) -> bool {
        self.pending_control
            .push(&mut self.link, &self.device.id, bytes)
    }

    pub(super) fn drop_pending(&mut self) {
        self.pending_device = None;
        self.pending_screen = None;
        self.pending_mux_data = None;
        self.pending_control.queued.clear();
        self.pending_mux_ctrl.queued.clear();
    }

    /// Hands the link everything it would not take earlier, oldest first: control, then the mux
    /// answers a keystroke waits on, then the bridge, then terminal output, then the screen.
    pub(super) fn retry_pending(&mut self) {
        let device = &self.device.id;
        self.pending_control.retry(&mut self.link, device);
        self.pending_mux_ctrl.retry(&mut self.link, device);
        if let Some(bytes) = self.pending_device.take() {
            self.pending_device = try_send(&mut self.link, device, STREAM_BRIDGE, bytes).err();
        }
        if let Some(bytes) = self.pending_mux_data.take() {
            self.pending_mux_data = try_send(&mut self.link, device, STREAM_MUX_DATA, bytes).err();
        }
        if let Some(bytes) = self.pending_screen.take() {
            self.pending_screen = try_send(&mut self.link, device, STREAM_SCREEN, bytes).err();
        }
    }

    pub(super) fn queue_for_bridge(&mut self, bytes: Vec<u8>) {
        if !self.bridge.queue(bytes) {
            warn!(
                device = short(&self.device.id),
                "the bridge is not draining; ending the session"
            );
            self.fail(close_codes::BRIDGE_OVERFLOW);
        }
    }
}

/// One message to the link. `Err` hands the bytes back: they fit later. A message that can never
/// go out on this session is dropped here, with its size.
fn try_send(link: &mut Link, device: &str, stream: u32, bytes: Vec<u8>) -> Result<(), Vec<u8>> {
    match link.send(stream, &bytes, clock::now_ms()) {
        Ok(()) => Ok(()),
        Err(error) if retriable(&error) => Err(bytes),
        Err(error) => {
            warn!(
                error = %error,
                device = short(device),
                len = bytes.len(),
                stream,
                "message dropped"
            );
            Ok(())
        }
    }
}

/// Backpressure and a session that does not exist yet both pass: the message waits and goes out
/// later. `Closed` does not — nothing can go out on a session that is over.
fn retriable(error: &Error) -> bool {
    matches!(
        error,
        Error::NoSession | Error::Proto(broski_link_proto::Error::Backpressure { .. })
    )
}
