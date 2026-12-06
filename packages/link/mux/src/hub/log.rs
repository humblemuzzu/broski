//! The hub's recent events, encoded once for every subscriber. A subscriber reads at its own pace;
//! one that falls further behind than the log reaches is told so and resynchronised with the whole
//! state, so no subscriber ever holds an unbounded queue.

use std::collections::VecDeque;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use broski_mux_proto::limits::MAX_MACHINE_CONTROL_BYTES;

const CAPACITY: usize = 1024;
/// Encoded bytes kept: an event can be as large as a whole state, so the count alone could hold a
/// gigabyte. The newest event is always kept.
const CAPACITY_BYTES: usize = 4 * MAX_MACHINE_CONTROL_BYTES;

pub(super) struct Log {
    /// The seq of `events[0]`; events are numbered without gaps.
    first: u64,
    events: VecDeque<Arc<[u8]>>,
    bytes: usize,
    wakers: Vec<Waker>,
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
            first: 1,
            events: VecDeque::new(),
            bytes: 0,
            wakers: Vec::new(),
        }
    }

    pub(super) fn push(&mut self, seq: u64, json: Vec<u8>) {
        debug_assert_eq!(seq, self.first + self.events.len() as u64);
        self.bytes += json.len();
        self.events.push_back(json.into());
        while self.events.len() > CAPACITY || (self.bytes > CAPACITY_BYTES && self.events.len() > 1)
        {
            let oldest = self.events.pop_front().expect("more than one event");
            self.bytes -= oldest.len();
            self.first += 1;
        }
        self.wakers.drain(..).for_each(Waker::wake);
    }

    pub(super) fn poll(&mut self, next: u64, cx: &mut Context<'_>) -> Poll<Next> {
        if next < self.first {
            return Poll::Ready(Next::Lagged);
        }
        let index = usize::try_from(next - self.first).unwrap_or(usize::MAX);
        if let Some(event) = self.events.get(index) {
            return Poll::Ready(Next::Event(Arc::clone(event)));
        }
        if !self.wakers.iter().any(|waker| waker.will_wake(cx.waker())) {
            self.wakers.push(cx.waker().clone());
        }
        Poll::Pending
    }
}
