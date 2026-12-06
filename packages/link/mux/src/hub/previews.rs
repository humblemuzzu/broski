//! Previews: the last lines of terminals' screens as text, for the subscriptions that asked. They
//! are read only while one has, only from providers whose caps say they can read a screen, only
//! for terminals that changed since their last read (an upsert, a status, or output their provider
//! reported) or whose last read failed, at most once a second each, and outside the hub's lock. A
//! text the same as the last one sent is not sent again.

use std::collections::hash_map::DefaultHasher;
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::limits::MAX_PREVIEWS_PER_EVENT;
use broski_mux_proto::{Event, Preview, Previews};
use tokio::task::JoinSet;
use tokio::time::MissedTickBehavior;
use tracing::debug;

use super::log::Audience;
use super::routing::running;
use super::state::State;
use super::{normalize, MuxHub};
use crate::connector::Connector;

/// How often the changed terminals are read, and so how often one terminal can be.
const INTERVAL: Duration = Duration::from_secs(1);
/// A read that takes longer is given up, and tried again on a later round.
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// No history: a preview reads the screen alone. A history read can move what the person sees
/// (herdr-core reads a full-screen program's history by scrolling it with the mouse wheel), and the
/// poller reads every second.
const READ_LINES: u32 = 0;

/// What the hub knows of each terminal's preview. Bounded by the terminals the state holds: a
/// terminal removed from it is forgotten here too.
#[derive(Default)]
pub(super) struct Tracker {
    /// Subscriptions that asked for previews.
    watchers: usize,
    terminals: BTreeMap<String, Tracked>,
    /// Counts the rounds of reads, so the terminals read longest ago go first when more changed
    /// than one event carries.
    rounds: u64,
}

#[derive(Default)]
struct Tracked {
    dirty: bool,
    /// The round it was last read in; 0 before its first read.
    read: u64,
    /// The text last sent, hashed.
    sent: Option<u64>,
}

/// A terminal to read: its scoped id, its provider's connector and the id the provider knows it by.
pub(super) type Due = (String, Arc<dyn Connector>, String);

impl Tracker {
    pub(super) fn watched(&self) -> bool {
        self.watchers > 0
    }

    pub(super) fn watch(&mut self) {
        self.watchers += 1;
        self.refresh();
    }

    /// A subscriber has seen no preview yet, or lagged past some: every terminal is read and sent
    /// again.
    pub(super) fn refresh(&mut self) {
        for tracked in self.terminals.values_mut() {
            tracked.dirty = true;
            tracked.sent = None;
        }
    }

    pub(super) fn unwatch(&mut self) {
        self.watchers = self.watchers.saturating_sub(1);
    }

    pub(super) fn changed(&mut self, terminal: &str) {
        match self.terminals.get_mut(terminal) {
            Some(tracked) => tracked.dirty = true,
            None => {
                let tracked = Tracked {
                    dirty: true,
                    ..Tracked::default()
                };
                self.terminals.insert(terminal.to_owned(), tracked);
            }
        }
    }

    pub(super) fn forget(&mut self, terminal: &str) {
        self.terminals.remove(terminal);
    }

    /// A read that failed: the terminal is read again on a later round, unless it is gone.
    fn retry(&mut self, terminal: &str) {
        if let Some(tracked) = self.terminals.get_mut(terminal) {
            tracked.dirty = true;
        }
    }

    /// The changed terminals `readable` lets through, read longest ago first, no more than one
    /// event carries. Each is clean from now, so output while it is read marks it again.
    pub(super) fn due(&mut self, readable: impl Fn(&str) -> bool) -> Vec<String> {
        let mut due: Vec<(&String, &mut Tracked)> = self
            .terminals
            .iter_mut()
            .filter(|(id, tracked)| tracked.dirty && readable(id))
            .collect();
        due.sort_by_key(|(_, tracked)| tracked.read);
        due.truncate(MAX_PREVIEWS_PER_EVENT);
        self.rounds += 1;
        due.into_iter()
            .map(|(id, tracked)| {
                tracked.dirty = false;
                tracked.read = self.rounds;
                id.clone()
            })
            .collect()
    }

    /// The previews of terminals still held whose text differs from the one last sent.
    pub(super) fn fresh(&mut self, previews: Vec<Preview>) -> Vec<Preview> {
        previews
            .into_iter()
            .filter(|preview| {
                let Some(tracked) = self.terminals.get_mut(&preview.terminal) else {
                    return false;
                };
                let mut hasher = DefaultHasher::new();
                preview.text.hash(&mut hasher);
                let hash = Some(hasher.finish());
                let fresh = tracked.sent != hash;
                tracked.sent = hash;
                fresh
            })
            .collect()
    }
}

impl State {
    /// The changed terminals to read now, of providers that are running and can read a screen;
    /// none once the last subscription that asked has left.
    pub(super) fn previews_due(&mut self) -> Vec<Due> {
        if !self.previews.watched() {
            return Vec::new();
        }
        let readable: Vec<&str> = self
            .providers
            .iter()
            .filter(|entry| entry.provider.caps.read_screen && running(entry).is_ok())
            .map(|entry| entry.provider.id.as_str())
            .collect();
        let due = self.previews.due(|terminal| {
            terminal
                .split_once('/')
                .is_some_and(|(provider, _)| readable.contains(&provider))
        });
        due.into_iter()
            .filter_map(|terminal| {
                let (connector, native) = self.route(&terminal).ok()?;
                Some((terminal, connector, native))
            })
            .collect()
    }

    pub(super) fn emit_previews(&mut self, previews: Vec<Preview>) {
        let previews = self.previews.fresh(previews);
        if !previews.is_empty() {
            self.log.push(
                Event::Previews(Previews { previews }).encode(),
                Audience::Previews,
            );
        }
    }
}

impl MuxHub {
    /// Reads the changed terminals once a second while a subscription asks for previews, and
    /// sleeps while none does.
    pub(super) async fn read_previews_forever(&self) {
        let mut tick = tokio::time::interval(INTERVAL);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            if !self.inner.lock().previews.watched() {
                self.inner.preview_watchers.notified().await;
                continue;
            }
            tick.tick().await;
            self.read_previews().await;
        }
    }

    async fn read_previews(&self) {
        let due = self.inner.lock().previews_due();
        if due.is_empty() {
            return;
        }
        let mut reads = JoinSet::new();
        for (terminal, connector, native) in due {
            reads.spawn(async move {
                let read = connector.read_screen(&native, READ_LINES);
                (terminal, tokio::time::timeout(READ_TIMEOUT, read).await)
            });
        }
        let mut previews = Vec::new();
        let mut failed = Vec::new();
        while let Some(joined) = reads.join_next().await {
            match joined {
                Ok((terminal, Ok(Ok(screen)))) => previews.push(Preview {
                    text: normalize::preview(&screen),
                    terminal,
                }),
                Ok((terminal, Ok(Err(error)))) => {
                    debug!(%terminal, kind = ?error.kind, "a preview was not read");
                    failed.push(terminal);
                }
                Ok((terminal, Err(_))) => {
                    debug!(%terminal, "a preview read timed out");
                    failed.push(terminal);
                }
                Err(error) => debug!(%error, "a preview read failed"),
            }
        }
        let mut state = self.inner.lock();
        failed
            .iter()
            .for_each(|terminal| state.previews.retry(terminal));
        state.emit_previews(previews);
    }
}
