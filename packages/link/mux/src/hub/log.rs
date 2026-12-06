//! The hub's recent events, encoded once for every subscriber. A subscriber reads at its own pace;
//! one that falls further behind than the log reaches is told so and resynchronised with the whole
//! state, so no subscriber ever holds an unbounded queue. Previews share the log but reach only the
//! subscribers that asked for them, and a copy only the subscribers attached to its terminal, so
//! the log counts its own positions apart from the state's `seq`.

use std::collections::VecDeque;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use broski_mux_proto::limits::MAX_MACHINE_CONTROL_BYTES;

const CAPACITY: usize = 1024;
/// Encoded bytes kept: an event can be as large as a whole state, so the count alone could hold a
/// gigabyte. The newest event is always kept.
const CAPACITY_BYTES: usize = 4 * MAX_MACHINE_CONTROL_BYTES;

pub(super) struct Log {
    /// The position of `events[0]`; positions are numbered without gaps.
    first: u64,
    events: VecDeque<Logged>,
    bytes: usize,
    wakers: Vec<Waker>,
}

struct Logged {
    json: Arc<[u8]>,
    audience: Audience,
}

/// Who reads an event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Audience {
    Everyone,
    /// Subscribers that asked for previews.
    Previews,
    /// Subscribers attached to this terminal (its scoped id): a copy made in it.
    Attached(Arc<str>),
}

/// What a subscriber reads next.
pub enum Next {
    /// One encoded event.
    Event(Arc<[u8]>),
    /// Events it never read are gone: it needs the whole state again.
    Lagged,
}

impl Log {
    pub(super) fn new() -> Log {
        Log {
            first: 0,
            events: VecDeque::new(),
            bytes: 0,
            wakers: Vec::new(),
        }
    }

    /// The position the next event takes: a subscriber that starts here reads every event after
    /// the state it was handed.
    pub(super) fn end(&self) -> u64 {
        self.first + self.events.len() as u64
    }

    pub(super) fn push(&mut self, json: Vec<u8>, audience: Audience) {
        self.bytes += json.len();
        self.events.push_back(Logged {
            json: json.into(),
            audience,
        });
        while self.events.len() > CAPACITY || (self.bytes > CAPACITY_BYTES && self.events.len() > 1)
        {
            let oldest = self.events.pop_front().expect("more than one event");
            self.bytes -= oldest.json.len();
            self.first += 1;
        }
        self.wakers.drain(..).for_each(Waker::wake);
    }

    /// The event at `next` or after it, moving `next` past what it hands out and past the events
    /// that are not the subscriber's: previews it did not ask for, copies in terminals it is not
    /// `attached` to.
    pub(super) fn poll(
        &mut self,
        next: &mut u64,
        previews: bool,
        attached: &dyn Fn(&str) -> bool,
        cx: &mut Context<'_>,
    ) -> Poll<Next> {
        if *next < self.first {
            return Poll::Ready(Next::Lagged);
        }
        let start = usize::try_from(*next - self.first).unwrap_or(usize::MAX);
        for logged in self.events.iter().skip(start) {
            *next += 1;
            let reads = match &logged.audience {
                Audience::Everyone => true,
                Audience::Previews => previews,
                Audience::Attached(terminal) => attached(terminal),
            };
            if reads {
                return Poll::Ready(Next::Event(Arc::clone(&logged.json)));
            }
        }
        if !self.wakers.iter().any(|waker| waker.will_wake(cx.waker())) {
            self.wakers.push(cx.waker().clone());
        }
        Poll::Pending
    }
}
