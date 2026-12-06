//! Copies, coalesced per terminal, so a program that copies in a loop cannot push the state's events
//! out of the log and every subscriber into a resync: the first copy after a quiet `WINDOW` is
//! logged at once, and of those that come within the window after it only the newest is kept,
//! logged when the window ends. A flood costs the log one entry per terminal per window.

use std::collections::BTreeMap;
use std::time::Duration;

use broski_mux_proto::limits::MAX_CLIPBOARD_BYTES;
use broski_mux_proto::{Clipboard, Event};
use tokio::time::Instant;

use super::log::Audience;
use super::normalize;
use super::state::State;

const WINDOW: Duration = Duration::from_millis(250);

/// Bounded by the terminals the state holds: a removed terminal is forgotten, and a window with
/// nothing waiting goes at the next flush.
#[derive(Default)]
pub(super) struct Copies {
    windows: BTreeMap<String, Window>,
    /// A flush is on its way, and schedules the next one itself while copies wait.
    flushing: bool,
}

struct Window {
    logged: Instant,
    newest: Option<String>,
}

impl Copies {
    /// The copy to log now, or `None` when it waits for its terminal's window to end.
    pub(super) fn take(&mut self, terminal: &str, text: String, now: Instant) -> Option<String> {
        if let Some(window) = self.windows.get_mut(terminal) {
            if now < window.logged + WINDOW {
                window.newest = Some(text);
                return None;
            }
        }
        let window = Window {
            logged: now,
            newest: None,
        };
        self.windows.insert(terminal.to_owned(), window);
        Some(text)
    }

    /// When the first flush is due, once a copy waits and no flush is on its way to it.
    pub(super) fn flush_due(&mut self) -> Option<Instant> {
        if self.flushing {
            return None;
        }
        let due = self.next_due()?;
        self.flushing = true;
        Some(due)
    }

    /// The copies whose window ended by `now`, each opening its terminal's window again, and when
    /// the next flush is due; `None` when nothing waits, which ends the flushes.
    pub(super) fn flush(&mut self, now: Instant) -> (Vec<(String, String)>, Option<Instant>) {
        let mut due = Vec::new();
        self.windows.retain(|terminal, window| {
            if now < window.logged + WINDOW {
                return true;
            }
            let Some(text) = window.newest.take() else {
                return false;
            };
            window.logged = now;
            due.push((terminal.clone(), text));
            true
        });
        let next = self.next_due();
        self.flushing = next.is_some();
        (due, next)
    }

    pub(super) fn forget(&mut self, terminal: &str) {
        self.windows.remove(terminal);
    }

    fn next_due(&self) -> Option<Instant> {
        self.windows
            .values()
            .filter(|window| window.newest.is_some())
            .map(|window| window.logged + WINDOW)
            .min()
    }
}

impl State {
    /// A copy in a terminal the state holds, for the subscribers attached to it, coalesced; it
    /// changes no state.
    pub(super) fn copied(&mut self, provider: &str, native: &str, text: String) {
        let Some(terminal) = normalize::scoped(provider, native) else {
            return;
        };
        if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES || !self.has_terminal(&terminal) {
            return;
        }
        if let Some(text) = self.copies.take(&terminal, text, Instant::now()) {
            self.log_copy(terminal, text);
        }
    }

    /// When the copies held back are first due, once one is and no flush is on its way to it.
    pub(super) fn copies_due(&mut self) -> Option<Instant> {
        self.copies.flush_due()
    }

    /// Logs the copies held back whose window ended, and says when the next are due while any
    /// wait. A removed terminal's copy was forgotten with it.
    pub(super) fn flush_copies(&mut self, now: Instant) -> Option<Instant> {
        let (due, next) = self.copies.flush(now);
        for (terminal, text) in due {
            self.log_copy(terminal, text);
        }
        next
    }

    fn log_copy(&mut self, terminal: String, text: String) {
        let audience = Audience::Attached(terminal.as_str().into());
        let event = Event::Clipboard(Clipboard { terminal, text });
        self.log.push(event.encode(), audience);
    }
}
