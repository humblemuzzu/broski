//! The machine's terminals as its hub reports them. One subscription per machine serves every
//! workspace the app opens and every terminal view (which takes its title and status from it): it
//! is made when the first of them opens and kept for the link session, and the hub's events keep it
//! current in `seq` order.

use std::collections::BTreeMap;
use std::sync::Arc;

use broski_mux_proto::{
    Event, FullState, Group, LinkedSession, Preview, Provider, ProviderState, Status, Terminal,
};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::workspace::MuxSnapshot;
use crate::view::queue::BATCH_INTERVAL;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum Phase {
    /// No subscription on the machine, or the one it had is no longer followed.
    #[default]
    Idle,
    /// The `mux.subscribe` with this id is out; events until its answer belong to an older one.
    Asking(u64),
    Live,
}

struct Watcher {
    notify: Arc<Notify>,
    changed: bool,
    last_batch: Option<Instant>,
    previews: bool,
}

/// What an event did.
pub(crate) enum Applied {
    /// These terminals were reported anew: their views' titles and statuses may have changed.
    Terminals(Vec<String>),
    /// Nothing for the views: applied to the rest of the state, or dropped as old.
    Other,
    /// The subscription missed an event: it is made again.
    Gap,
}

pub(crate) enum TakeSnapshot {
    Snapshot(MuxSnapshot),
    Wait(Arc<Notify>, Option<Instant>),
    Stopped,
}

/// What the inbox reads of a terminal: one with an agent's status, or linked to a conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct InboxTerminal {
    pub(crate) id: String,
    pub(crate) provider: String,
    pub(crate) title: String,
    pub(crate) agent: Option<String>,
    pub(crate) status: Option<Status>,
    pub(crate) linked: Option<LinkedSession>,
}

#[derive(Default)]
pub(crate) struct Model {
    /// A workspace or a view needs the subscription.
    wanted: bool,
    /// The inbox keeps the subscription for as long as it runs.
    kept: bool,
    phase: Phase,
    /// The machine answered a subscription in this link session.
    live: bool,
    /// The subscription last asked for previews.
    previews_on: bool,
    seq: u64,
    providers: Vec<Provider>,
    groups: Vec<Group>,
    terminals: Vec<Terminal>,
    previews: BTreeMap<String, String>,
    watchers: BTreeMap<u64, Watcher>,
    next_watcher: u64,
}

impl Model {
    pub(crate) fn watch(&mut self) -> u64 {
        self.wanted = true;
        self.next_watcher += 1;
        let watcher = Watcher {
            notify: Arc::new(Notify::new()),
            changed: true,
            last_batch: None,
            previews: false,
        };
        self.watchers.insert(self.next_watcher, watcher);
        self.next_watcher
    }

    /// The watcher goes; true when the subscription must be made again to stop previews.
    pub(crate) fn unwatch(&mut self, watcher: u64) -> bool {
        if let Some(gone) = self.watchers.remove(&watcher) {
            gone.notify.notify_one();
        }
        self.previews_differ()
    }

    /// True when the subscription must be made again to start or stop previews.
    pub(crate) fn set_previews(&mut self, watcher: u64, on: bool) -> bool {
        if let Some(watcher) = self.watchers.get_mut(&watcher) {
            watcher.previews = on;
            watcher.changed = true;
            watcher.notify.notify_one();
        }
        self.previews_differ()
    }

    fn previews_differ(&mut self) -> bool {
        let differ = self.phase != Phase::Idle && self.previews_wanted() != self.previews_on;
        if differ {
            self.phase = Phase::Idle;
        }
        differ
    }

    pub(crate) fn previews_wanted(&self) -> bool {
        self.watchers.values().any(|watcher| watcher.previews)
    }

    pub(crate) fn wanted(&self) -> bool {
        self.wanted
    }

    pub(crate) fn want(&mut self) {
        self.wanted = true;
    }

    pub(crate) fn keep(&mut self) {
        self.kept = true;
        self.wanted = true;
    }

    pub(crate) fn needs_subscribe(&self) -> bool {
        self.wanted && self.phase == Phase::Idle
    }

    pub(crate) fn asking(&mut self, request: u64, previews: bool) {
        self.phase = Phase::Asking(request);
        self.previews_on = previews;
    }

    /// The answer to the subscription `request`; every terminal when it is the current one.
    pub(crate) fn answered(&mut self, request: u64, state: FullState) -> Option<Vec<String>> {
        (self.phase == Phase::Asking(request)).then(|| {
            self.phase = Phase::Live;
            self.live = true;
            let terminals = self.replace(state);
            self.changed();
            terminals
        })
    }

    pub(crate) fn refused(&mut self, request: u64) {
        if self.phase == Phase::Asking(request) {
            self.phase = Phase::Idle;
            self.wanted = false;
        }
    }

    /// The link session started over: the machine holds no subscription for this phone. What was
    /// known stays shown, not live, until the machine answers again.
    pub(crate) fn lost(&mut self, views: bool) {
        self.phase = Phase::Idle;
        self.live = false;
        self.wanted = self.kept || views || !self.watchers.is_empty();
        self.changed();
    }

    pub(crate) fn terminal(&self, id: &str) -> Option<&Terminal> {
        self.terminals.iter().find(|terminal| terminal.id == id)
    }

    /// The terminal whose program runs the session, while the machine answers in this link session.
    pub(crate) fn linked_terminal(&self, backend: &str, session_id: &str) -> Option<&Terminal> {
        let runs =
            |linked: &LinkedSession| linked.backend == backend && linked.session_id == session_id;
        (self.terminals.iter())
            .filter(|_| self.live)
            .find(|terminal| terminal.linked.as_ref().is_some_and(runs))
    }

    /// The conversation the program in `terminal` runs, while the machine answers in this link session.
    pub(crate) fn linked_session(&self, terminal: &str) -> Option<&LinkedSession> {
        self.terminal(terminal)
            .filter(|_| self.live)
            .and_then(|terminal| terminal.linked.as_ref())
    }

    /// The terminals the inbox shows or links from, while the machine answers in this link session.
    pub(crate) fn inbox_terminals(&self) -> Vec<InboxTerminal> {
        if !self.live {
            return Vec::new();
        }
        (self.terminals.iter())
            .filter(|terminal| terminal.status.is_some() || terminal.linked.is_some())
            .map(|terminal| InboxTerminal {
                id: terminal.id.clone(),
                provider: terminal.provider.clone(),
                title: terminal.title.clone(),
                agent: terminal.agent.clone(),
                status: terminal.status.clone(),
                linked: terminal.linked.clone(),
            })
            .collect()
    }

    /// The hub, as last heard in this link session, runs the provider `terminal` belongs to.
    pub(crate) fn runs_provider_of(&self, terminal: &str) -> bool {
        let provider = terminal.split_once('/').map_or(terminal, |(id, _)| id);
        self.live
            && self
                .providers
                .iter()
                .any(|known| known.id == provider && known.state == ProviderState::Connected)
    }

    pub(crate) fn apply(&mut self, event: Event) -> Applied {
        if self.phase != Phase::Live {
            return Applied::Other;
        }
        if let Event::Previews(previews) = event {
            self.previewed(previews.previews);
            return Applied::Other;
        }
        if !matches!(event, Event::Resync(_)) {
            let seq = event.seq().unwrap_or_default();
            if seq <= self.seq {
                return Applied::Other;
            }
            if seq != self.seq + 1 {
                self.phase = Phase::Idle;
                return Applied::Gap;
            }
            self.seq = seq;
        }
        let applied = self.change(event);
        self.changed();
        applied
    }

    fn change(&mut self, event: Event) -> Applied {
        match event {
            Event::ProvidersChanged(changed) => self.providers = changed.providers,
            Event::GroupsChanged(changed) => {
                let at = self
                    .groups
                    .iter()
                    .position(|group| group.provider == changed.provider);
                self.groups
                    .retain(|group| group.provider != changed.provider);
                let at = at.unwrap_or(self.groups.len());
                self.groups.splice(at..at, changed.groups);
            }
            Event::TerminalUpserted(upserted) => {
                let id = upserted.terminal.id.clone();
                match self.terminals.iter_mut().find(|known| known.id == id) {
                    Some(known) => *known = upserted.terminal,
                    None => self.terminals.push(upserted.terminal),
                }
                return Applied::Terminals(vec![id]);
            }
            Event::TerminalRemoved(removed) => {
                self.terminals.retain(|known| known.id != removed.terminal);
                self.previews.remove(&removed.terminal);
            }
            Event::TerminalStatus(status) => {
                if let Some(known) = self
                    .terminals
                    .iter_mut()
                    .find(|known| known.id == status.terminal)
                {
                    known.status = status.status;
                }
                return Applied::Terminals(vec![status.terminal]);
            }
            Event::Resync(state) => return Applied::Terminals(self.replace(state)),
            Event::Previews(_) | Event::Clipboard(_) => {}
        }
        Applied::Other
    }

    fn replace(&mut self, state: FullState) -> Vec<String> {
        self.seq = state.seq;
        self.providers = state.providers;
        self.groups = state.groups;
        self.terminals = state.terminals;
        let (on, terminals) = (self.previews_on, &self.terminals);
        self.previews
            .retain(|id, _| on && terminals.iter().any(|known| &known.id == id));
        self.terminals
            .iter()
            .map(|terminal| terminal.id.clone())
            .collect()
    }

    fn previewed(&mut self, previews: Vec<Preview>) {
        if !self.previews_on {
            return;
        }
        for preview in previews {
            if self.terminal(&preview.terminal).is_some() {
                self.previews.insert(preview.terminal, preview.text);
            }
        }
        for watcher in self
            .watchers
            .values_mut()
            .filter(|watcher| watcher.previews)
        {
            watcher.changed = true;
            watcher.notify.notify_one();
        }
    }

    fn changed(&mut self) {
        for watcher in self.watchers.values_mut() {
            watcher.changed = true;
            watcher.notify.notify_one();
        }
    }

    pub(crate) fn snapshot(&self, watcher: u64) -> MuxSnapshot {
        let previews = self
            .watchers
            .get(&watcher)
            .is_some_and(|watcher| watcher.previews);
        MuxSnapshot {
            live: self.live,
            providers: self.providers.clone(),
            groups: self.groups.clone(),
            terminals: self.terminals.clone(),
            previews: if previews {
                self.terminals
                    .iter()
                    .filter_map(|terminal| {
                        let text = self.previews.get(&terminal.id)?;
                        Some(Preview {
                            terminal: terminal.id.clone(),
                            text: text.clone(),
                        })
                    })
                    .collect()
            } else {
                Vec::new()
            },
        }
    }

    /// The watcher's next snapshot, at most every `BATCH_INTERVAL`.
    pub(crate) fn take(&mut self, watcher: u64, now: Instant) -> TakeSnapshot {
        let Some(entry) = self.watchers.get_mut(&watcher) else {
            return TakeSnapshot::Stopped;
        };
        if !entry.changed {
            return TakeSnapshot::Wait(Arc::clone(&entry.notify), None);
        }
        if let Some(next) = entry.last_batch.map(|last| last + BATCH_INTERVAL) {
            if now < next {
                return TakeSnapshot::Wait(Arc::clone(&entry.notify), Some(next));
            }
        }
        entry.changed = false;
        entry.last_batch = Some(now);
        TakeSnapshot::Snapshot(self.snapshot(watcher))
    }

    /// The machine ended: every watcher stops.
    pub(crate) fn end(&mut self) {
        for watcher in std::mem::take(&mut self.watchers).into_values() {
            watcher.notify.notify_one();
        }
    }
}
