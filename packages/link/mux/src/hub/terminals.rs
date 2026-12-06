//! The hub's terminals for a task in the daemon itself: the state at the start, then each change to
//! a terminal as the record before and after it. It reads the events every device session reads,
//! in order, and closes a gap the way a phone does, from the whole state.
//!
//! A provider that is not connected lists nothing (herdr-core while its core restarts, its
//! terminals living on in their holders), so a terminal that goes then was lost sight of, not
//! closed: when its provider lists it again, the change is from the record it went with. What a
//! provider lost sight of is forgotten when it is switched off, its source no longer finds it, or it
//! loses sight again, so a terminal it lists after any of those is new.

use std::collections::{BTreeMap, BTreeSet};
use std::future::poll_fn;

use broski_mux_proto::{Event, FullState, Provider, ProviderState, Terminal};

use super::{MuxHub, Next, Subscription};

pub struct TerminalWatch {
    subscription: Subscription,
    terminals: BTreeMap<String, Terminal>,
    /// The state of every provider that is switched on.
    providers: BTreeMap<String, ProviderState>,
    /// The terminals providers lost sight of, as they went.
    lost: BTreeMap<String, Terminal>,
}

/// One terminal's record before and after a change; `None` when it was not there. A terminal its
/// provider lost sight of and lists again changes from the record it went with, even to the same.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalChange {
    pub before: Option<Terminal>,
    pub after: Option<Terminal>,
}

impl MuxHub {
    pub fn watch_terminals(&self) -> TerminalWatch {
        let (state, subscription) = self.subscribe();
        let mut watch = TerminalWatch {
            subscription,
            terminals: BTreeMap::new(),
            providers: BTreeMap::new(),
            lost: BTreeMap::new(),
        };
        watch.set_providers(&state.providers);
        watch.terminals = state
            .terminals
            .into_iter()
            .map(|terminal| (terminal.id.clone(), terminal))
            .collect();
        watch
    }
}

impl TerminalWatch {
    /// Every terminal as of the last change handed out.
    pub fn terminals(&self) -> impl Iterator<Item = &Terminal> {
        self.terminals.values()
    }

    pub fn terminal(&self, id: &str) -> Option<&Terminal> {
        self.terminals.get(id)
    }

    /// The next changes to terminals, waiting for an event that makes one.
    pub async fn changes(&mut self) -> Vec<TerminalChange> {
        loop {
            let changes = match poll_fn(|cx| self.subscription.poll_next(cx, |_| false)).await {
                Next::Event(json) => self.apply(decode(&json)),
                Next::Lagged => {
                    let resync = self.subscription.resync();
                    self.apply(decode(&resync))
                }
            };
            if !changes.is_empty() {
                return changes;
            }
        }
    }

    fn apply(&mut self, event: Event) -> Vec<TerminalChange> {
        match event {
            Event::TerminalUpserted(upserted) => self.arrive(upserted.terminal),
            Event::TerminalRemoved(removed) => self
                .terminals
                .remove(&removed.terminal)
                .map(|gone| vec![self.depart(gone)])
                .unwrap_or_default(),
            Event::TerminalStatus(status) => {
                let Some(known) = self.terminals.get_mut(&status.terminal) else {
                    return Vec::new();
                };
                let before = known.clone();
                known.status = status.status;
                changed(Some(before), Some(known.clone()))
            }
            Event::ProvidersChanged(providers) => {
                self.set_providers(&providers.providers);
                Vec::new()
            }
            Event::Resync(state) => self.replace(state),
            Event::GroupsChanged(_) | Event::Previews(_) | Event::Clipboard(_) => Vec::new(),
        }
    }

    fn arrive(&mut self, after: Terminal) -> Vec<TerminalChange> {
        let before = self.terminals.insert(after.id.clone(), after.clone());
        if before.is_some() {
            return changed(before, Some(after));
        }
        vec![TerminalChange {
            before: self.lost.remove(&after.id),
            after: Some(after),
        }]
    }

    fn depart(&mut self, gone: Terminal) -> TerminalChange {
        let state = self.providers.get(provider_of(&gone.id));
        if state.is_some_and(|state| *state != ProviderState::Connected) {
            self.lost.insert(gone.id.clone(), gone.clone());
        }
        TerminalChange {
            before: Some(gone),
            after: None,
        }
    }

    /// Forgets what a provider lost sight of once it is off, gone, or losing sight again.
    fn set_providers(&mut self, providers: &[Provider]) {
        let now: BTreeMap<String, ProviderState> = providers
            .iter()
            .filter(|provider| provider.enabled)
            .map(|provider| (provider.id.clone(), provider.state))
            .collect();
        let forgotten: BTreeSet<&str> = (self.providers.iter())
            .filter(|(id, was)| {
                now.get(*id).is_none_or(|state| {
                    **was == ProviderState::Connected && *state != ProviderState::Connected
                })
            })
            .map(|(id, _)| id.as_str())
            .collect();
        self.lost
            .retain(|id, _| !forgotten.contains(provider_of(id)));
        self.providers = now;
    }

    fn replace(&mut self, state: FullState) -> Vec<TerminalChange> {
        self.set_providers(&state.providers);
        let listed: BTreeSet<&str> = state.terminals.iter().map(|t| t.id.as_str()).collect();
        let gone: Vec<String> = (self.terminals.keys())
            .filter(|id| !listed.contains(id.as_str()))
            .cloned()
            .collect();
        let mut changes = Vec::new();
        for id in gone {
            if let Some(terminal) = self.terminals.remove(&id) {
                changes.push(self.depart(terminal));
            }
        }
        for after in state.terminals {
            changes.extend(self.arrive(after));
        }
        changes
    }
}

/// The provider of a terminal id, `<provider>/<its own id>`.
fn provider_of(terminal: &str) -> &str {
    terminal
        .split_once('/')
        .map_or(terminal, |(provider, _)| provider)
}

fn changed(before: Option<Terminal>, after: Option<Terminal>) -> Vec<TerminalChange> {
    if before == after {
        return Vec::new();
    }
    vec![TerminalChange { before, after }]
}

fn decode(json: &[u8]) -> Event {
    serde_json::from_slice(json).expect("the hub's own events decode")
}
