use std::collections::VecDeque;

use broski_link_core::proto;
use broski_link_core::Error as LinkError;
use broski_link_core::{
    STREAM_BRIDGE, STREAM_CONTROL, STREAM_MUX_CTRL, STREAM_MUX_DATA, STREAM_SCREEN,
};

/// Bytes the bulk tier (bridge, screen and mux data) holds before it refuses a send.
///
/// The phone's own budget, inside the link's ceiling (`Config.max_unacked_bytes` 16 MiB,
/// `max_message` 32 MiB). A message that fits here can still be refused on the far side: the
/// daemon drops a bridge message over 8 MiB (`LINK_MAX_MESSAGE_BYTES`), which is why a refusal is
/// reported with its tag instead of being assumed impossible.
pub const OUTBOUND_QUEUE_MAX: usize = 8 * 1024 * 1024;

/// Bytes the control and interactive tiers hold together. A budget of their own, so a bulk
/// backlog can never make a keystroke `QueueFull`.
const PRIORITY_QUEUE_MAX: usize = 1024 * 1024;

/// Unacked bytes the bulk streams may keep in the link. Whatever was sent before a keystroke and
/// is not yet acknowledged is ahead of it on the wire, so this bounds the bulk a keystroke waits
/// behind, and keeps most of the 16 MiB window free for it; bulk moves at most this much per round
/// trip. A bulk message larger than this goes alone, once no bulk is in flight. Control and
/// keystrokes in flight never hold bulk back: typing keeps some unacked over every round trip.
const BULK_WINDOW: usize = 1024 * 1024;

/// Every stream the session sends on besides control and interactive.
const BULK_STREAMS: [u32; 3] = [STREAM_BRIDGE, STREAM_MUX_DATA, STREAM_SCREEN];

/// Why the session did not send a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SendFailure {
    /// The outbound queue is at its byte bound.
    #[error("the outbound queue is full")]
    QueueFull,
    /// Larger than the queue bound, so it could never be carried.
    #[error("the message is larger than the outbound queue")]
    TooLarge,
    /// The link refused this message; the ones behind it still go out.
    #[error("the link refused the message")]
    Rejected,
    /// The machine started a new session, so everything queued for the old one is gone.
    #[error("the machine started a new session")]
    SessionReset,
    /// The session is over (revoked or closed).
    #[error("the session is over")]
    Closed,
    /// The machine did not negotiate the capability this stream needs (or no handshake has
    /// completed yet), so it would drop the message unread.
    #[error("the machine does not support this")]
    Unsupported,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tier {
    Control,
    Interactive,
    Bulk,
}

/// The order a pump tries the tiers in.
const TIERS: [Tier; 3] = [Tier::Control, Tier::Interactive, Tier::Bulk];

impl Tier {
    fn of(stream: u32) -> Tier {
        match stream {
            STREAM_CONTROL => Tier::Control,
            STREAM_MUX_CTRL => Tier::Interactive,
            _ => Tier::Bulk,
        }
    }

    fn budget(self) -> usize {
        match self {
            Tier::Control | Tier::Interactive => PRIORITY_QUEUE_MAX,
            Tier::Bulk => OUTBOUND_QUEUE_MAX,
        }
    }
}

/// `len` is the message before the link compresses and frames it: a few header bytes per 64 KiB
/// either way, nothing against the window.
fn takes_bulk(in_flight: usize, len: usize) -> bool {
    in_flight == 0 || in_flight + len <= BULK_WINDOW
}

/// The link as the queue pumps into it.
pub(crate) trait Sink {
    fn send(&mut self, stream: u32, bytes: &[u8]) -> Result<(), LinkError>;
    /// Bytes of `stream` in the link, sent and not yet acknowledged.
    fn unacked_on(&self, stream: u32) -> usize;
}

fn bulk_in_flight(sink: &impl Sink) -> usize {
    BULK_STREAMS
        .iter()
        .map(|stream| sink.unacked_on(*stream))
        .sum()
}

struct Queued {
    stream: u32,
    bytes: Vec<u8>,
    tag: Option<String>,
}

/// The session's outbound messages in three tiers, each in order: control (stream 0),
/// interactive (`STREAM_MUX_CTRL`: keystrokes and terminal control) and bulk (bridge, mux data,
/// screen). A pump hands the link the head of the highest tier it will take; nothing overtakes a
/// message inside its tier, so a stream's order never changes. The tiers order first sends only:
/// a resume retransmits the link's unacked frames in seq order.
///
/// A message the link cannot take yet stays at its tier's head and is retried on every pump (an
/// ACK frees the window), so a burst survives backpressure. Bulk waits, unreported, while the bulk
/// streams hold `BULK_WINDOW` unacked. While no handshake has completed nothing leaves at all: a
/// message handed to a detached link would sit in its session, which a new session drops without a
/// word, while this queue reports what it drops.
#[derive(Default)]
pub(crate) struct OutboundQueue {
    tiers: [VecDeque<Queued>; 3],
    bytes: [usize; 3],
    ready: bool,
    closed: bool,
}

impl OutboundQueue {
    pub(crate) fn push(
        &mut self,
        stream: u32,
        bytes: Vec<u8>,
        tag: Option<String>,
    ) -> Result<(), SendFailure> {
        if self.closed {
            return Err(SendFailure::Closed);
        }
        let tier = Tier::of(stream);
        debug_assert!(tier != Tier::Bulk || BULK_STREAMS.contains(&stream));
        if bytes.len() > tier.budget() {
            return Err(SendFailure::TooLarge);
        }
        if self.held(tier) + bytes.len() > tier.budget() {
            return Err(SendFailure::QueueFull);
        }
        self.bytes[tier as usize] += bytes.len();
        self.tiers[tier as usize].push_back(Queued { stream, bytes, tag });
        Ok(())
    }

    /// Puts the link's own control messages ahead of everything queued. They are a few hundred
    /// bytes, one per kind per connect, so they are never refused.
    pub(crate) fn push_front(&mut self, stream: u32, bytes: Vec<u8>) {
        let tier = Tier::of(stream);
        self.bytes[tier as usize] += bytes.len();
        self.tiers[tier as usize].push_front(Queued {
            stream,
            bytes,
            tag: None,
        });
    }

    pub(crate) fn set_ready(&mut self, ready: bool) {
        self.ready = ready;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.tiers.iter().all(VecDeque::is_empty)
    }

    /// Bytes the bulk tier holds that the link has not taken; `None` once the queue closed.
    pub(crate) fn bulk_queued(&self) -> Option<usize> {
        (!self.closed).then_some(self.bytes[Tier::Bulk as usize])
    }

    /// Sends until no tier's head can move, always from the highest tier that can. Returns the
    /// tags of the messages the link refused outright.
    pub(crate) fn pump(&mut self, sink: &mut impl Sink) -> Vec<Option<String>> {
        let mut rejected = Vec::new();
        while self.ready {
            let moved = TIERS
                .into_iter()
                .any(|tier| self.send_head(tier, sink, &mut rejected));
            if !moved {
                break;
            }
        }
        rejected
    }

    /// Forgets everything queued for a session that no longer exists and returns one tag per
    /// dropped message, control first, then interactive, then bulk, so the next session is never
    /// fed stale frames.
    pub(crate) fn reset(&mut self) -> Vec<Option<String>> {
        self.bytes = [0; 3];
        self.tiers
            .iter_mut()
            .flat_map(|tier| tier.drain(..).map(|queued| queued.tag))
            .collect()
    }

    /// The session is over: what is queued is dropped and every later push refused.
    pub(crate) fn close(&mut self) -> Vec<Option<String>> {
        self.closed = true;
        self.ready = false;
        self.reset()
    }

    /// Whether the head of `tier` left the queue, sent or refused.
    fn send_head(
        &mut self,
        tier: Tier,
        sink: &mut impl Sink,
        rejected: &mut Vec<Option<String>>,
    ) -> bool {
        let Some(head) = self.tiers[tier as usize].front() else {
            return false;
        };
        if tier == Tier::Bulk && !takes_bulk(bulk_in_flight(sink), head.bytes.len()) {
            return false;
        }
        match sink.send(head.stream, &head.bytes) {
            Ok(()) => {
                self.release(tier);
                true
            }
            Err(error) if waits(&error) => false,
            Err(_) => {
                rejected.push(self.release(tier).tag);
                true
            }
        }
    }

    fn held(&self, tier: Tier) -> usize {
        match tier {
            Tier::Control | Tier::Interactive => {
                self.bytes[Tier::Control as usize] + self.bytes[Tier::Interactive as usize]
            }
            Tier::Bulk => self.bytes[Tier::Bulk as usize],
        }
    }

    fn release(&mut self, tier: Tier) -> Queued {
        let queued = self.tiers[tier as usize]
            .pop_front()
            .expect("pump releases the head it sent");
        self.bytes[tier as usize] -= queued.bytes.len();
        queued
    }
}

/// Backpressure and a link with no session yet leave the message waiting at the head.
fn waits(error: &LinkError) -> bool {
    matches!(
        error,
        LinkError::Proto(proto::Error::Backpressure { .. })
            | LinkError::NoSession
            | LinkError::NotConnected
    )
}

#[cfg(test)]
#[path = "outbound_tests.rs"]
mod tests;
