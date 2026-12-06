//! The merged state of every provider and the events that change it, numbered by one `seq`.

use std::collections::BTreeSet;
use std::sync::Arc;

use broski_mux_proto::limits::{MAX_CLIPBOARD_BYTES, MAX_LABEL_CHARS, MAX_PROVIDERS};
use broski_mux_proto::{
    Clipboard, Event, FullState, Group, GroupsChanged, LinkedSession, Provider, ProviderCaps,
    ProviderKind, ProviderState, ProvidersChanged, Status, Terminal, TerminalRemoved,
    TerminalStatus, TerminalUpserted,
};
use serde::Serialize;
use tracing::warn;

use super::log::{Audience, Log};
use super::normalize;
use super::previews::Tracker;
use super::records::Records;
use crate::connector::{Connector, ProviderEvent};

pub(super) struct State {
    seq: u64,
    pub(super) providers: Vec<Entry>,
    records: Records,
    pub(super) log: Log,
    pub(super) previews: Tracker,
    pub(super) disabled: BTreeSet<String>,
    /// Every registration and every switch takes the next epoch, so no sink handed out before
    /// either is ever current again.
    last_epoch: u64,
}

pub(super) struct Entry {
    pub(super) provider: Provider,
    pub(super) connector: Arc<dyn Connector>,
    /// The reports accepted are those through the sink handed out with this epoch.
    pub(super) epoch: u64,
    source: usize,
}

/// A provider a source found, with what the hub reads of it before it takes its own lock.
pub(super) struct Found {
    pub(super) connector: Arc<dyn Connector>,
    pub(super) id: String,
    kind: ProviderKind,
    label: String,
}

impl Found {
    pub(super) fn read(connector: Arc<dyn Connector>) -> Found {
        Found {
            id: connector.id().to_owned(),
            kind: connector.kind(),
            label: connector.label().to_owned(),
            connector,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ProviderStatus {
    pub id: String,
    pub state: ProviderState,
    pub enabled: bool,
    pub terminals: usize,
}

impl State {
    pub(super) fn new(disabled: BTreeSet<String>) -> State {
        State {
            seq: 0,
            providers: Vec::new(),
            records: Records::default(),
            log: Log::new(),
            previews: Tracker::default(),
            disabled,
            last_epoch: 0,
        }
    }

    pub(super) fn full(&self) -> FullState {
        FullState {
            seq: self.seq,
            providers: self.providers(),
            groups: self.records.groups(),
            terminals: self.records.terminals(),
        }
    }

    pub(super) fn providers(&self) -> Vec<Provider> {
        self.providers
            .iter()
            .map(|entry| entry.provider.clone())
            .collect()
    }

    pub(super) fn status(&self) -> Vec<ProviderStatus> {
        self.providers
            .iter()
            .map(|entry| ProviderStatus {
                id: entry.provider.id.clone(),
                state: entry.provider.state,
                enabled: entry.provider.enabled,
                terminals: self.records.count_terminals(&entry.provider.id),
            })
            .collect()
    }

    /// The source found providers and every one of them is switched off.
    pub(super) fn switched_off(&self, source: usize) -> bool {
        let mut found = self
            .providers
            .iter()
            .filter(|entry| entry.source == source)
            .peekable();
        found.peek().is_some() && found.all(|entry| !entry.provider.enabled)
    }

    pub(super) fn found_by(&self, source: usize) -> Vec<String> {
        self.providers
            .iter()
            .filter(|entry| entry.source == source)
            .map(|entry| entry.provider.id.clone())
            .collect()
    }

    /// Takes in a provider a source found. The epoch to start it with, when it is new and on.
    pub(super) fn register(&mut self, found: &Found, source: usize) -> Option<u64> {
        let id = &found.id;
        if self.entry(id).is_some() {
            return None;
        }
        let valid = !id.is_empty()
            && !id.contains('/')
            && id.chars().count() <= MAX_LABEL_CHARS
            && !id.chars().any(char::is_control);
        if !valid || self.providers.len() >= MAX_PROVIDERS {
            warn!(provider = %id, "provider left out: its id is not valid or the list is full");
            return None;
        }
        let enabled = !self.disabled.contains(id);
        let mut provider = Provider {
            id: id.clone(),
            kind: found.kind,
            label: found.label.clone(),
            state: idle_state(enabled),
            detail: None,
            enabled,
            caps: ProviderCaps::default(),
        };
        normalize::provider(&mut provider);
        let epoch = self.next_epoch();
        self.providers.push(Entry {
            provider,
            connector: Arc::clone(&found.connector),
            epoch,
            source,
        });
        self.providers_changed();
        enabled.then_some(epoch)
    }

    /// Forgets a provider its source no longer finds, with everything it reported.
    pub(super) fn unregister(&mut self, id: &str) -> Option<Arc<dyn Connector>> {
        let index = self
            .providers
            .iter()
            .position(|entry| entry.provider.id == id)?;
        self.clear(id);
        let entry = self.providers.remove(index);
        self.providers_changed();
        Some(entry.connector)
    }

    /// One report from a connector; one through a sink that is no longer current is dropped.
    pub(super) fn apply(&mut self, provider: &str, epoch: u64, event: ProviderEvent) {
        if !self
            .entry(provider)
            .is_some_and(|entry| entry.epoch == epoch && entry.provider.enabled)
        {
            return;
        }
        match event {
            ProviderEvent::State {
                state,
                detail,
                caps,
            } => self.set_state(provider, state, detail, caps),
            ProviderEvent::Snapshot { groups, terminals } => {
                self.replace_groups(provider, groups);
                self.snapshot(provider, terminals);
            }
            ProviderEvent::Groups(groups) => self.replace_groups(provider, groups),
            ProviderEvent::Upserted(terminal) => {
                if let Some(terminal) = normalize::terminal(provider, *terminal) {
                    self.upsert(terminal);
                }
            }
            ProviderEvent::Removed(native) => {
                if let Some(id) = normalize::scoped(provider, &native) {
                    self.remove(&id);
                }
            }
            ProviderEvent::Status { terminal, status } => {
                self.set_status(provider, &terminal, status)
            }
            ProviderEvent::Printed(native) => {
                if let Some(id) = normalize::scoped(provider, &native) {
                    if self.records.has_terminal(&id) {
                        self.previews.changed(&id);
                    }
                }
            }
            ProviderEvent::Clipboard { terminal, text } => self.copied(provider, &terminal, text),
        }
    }

    /// A copy in a terminal the state holds, for the subscribers attached to it; changes no state.
    fn copied(&mut self, provider: &str, native: &str, text: String) {
        let Some(terminal) = normalize::scoped(provider, native) else {
            return;
        };
        if text.is_empty()
            || text.len() > MAX_CLIPBOARD_BYTES
            || !self.records.has_terminal(&terminal)
        {
            return;
        }
        let audience = Audience::Attached(terminal.as_str().into());
        let event = Event::Clipboard(Clipboard { terminal, text });
        self.log.push(event.encode(), audience);
    }

    pub(super) fn has_terminal(&self, id: &str) -> bool {
        self.records.has_terminal(id)
    }

    pub(super) fn entry(&self, id: &str) -> Option<&Entry> {
        self.providers.iter().find(|entry| entry.provider.id == id)
    }

    pub(super) fn next_epoch(&mut self) -> u64 {
        self.last_epoch += 1;
        self.last_epoch
    }

    fn set_state(
        &mut self,
        id: &str,
        state: ProviderState,
        detail: Option<String>,
        caps: ProviderCaps,
    ) {
        let Some(entry) = self
            .providers
            .iter_mut()
            .find(|entry| entry.provider.id == id)
        else {
            return;
        };
        let mut provider = Provider {
            state,
            detail,
            caps,
            ..entry.provider.clone()
        };
        normalize::provider(&mut provider);
        if provider != entry.provider {
            entry.provider = provider;
            self.providers_changed();
        }
    }

    pub(super) fn clear(&mut self, provider: &str) {
        for id in self.records.terminal_ids(provider) {
            self.remove(&id);
        }
        self.replace_groups(provider, Vec::new());
    }

    fn snapshot(&mut self, provider: &str, terminals: Vec<Terminal>) {
        let terminals: Vec<Terminal> = terminals
            .into_iter()
            .filter_map(|terminal| normalize::terminal(provider, terminal))
            .collect();
        let kept: BTreeSet<&str> = terminals
            .iter()
            .map(|terminal| terminal.id.as_str())
            .collect();
        for id in self.records.terminal_ids(provider) {
            if !kept.contains(id.as_str()) {
                self.remove(&id);
            }
        }
        for terminal in terminals {
            self.upsert(terminal);
        }
    }

    fn replace_groups(&mut self, provider: &str, groups: Vec<Group>) {
        let groups = groups
            .into_iter()
            .filter_map(|group| normalize::group(provider, group))
            .collect();
        if let Some(groups) = self.records.replace_groups(provider, groups) {
            let provider = provider.to_owned();
            self.emit(|seq| {
                Event::GroupsChanged(GroupsChanged {
                    seq,
                    provider,
                    groups,
                })
            });
        }
    }

    fn upsert(&mut self, mut terminal: Terminal) {
        self.records.carry_link(&mut terminal);
        if let Some(terminal) = self.records.upsert_terminal(terminal) {
            self.previews.changed(&terminal.id);
            self.emit(|seq| Event::TerminalUpserted(Box::new(TerminalUpserted { seq, terminal })));
        }
    }

    /// Links `id` to the session the bridge says its program `pid` runs, or unlinks it with `None`;
    /// false when nothing changed, `pid` no longer being in front included.
    pub(super) fn set_link(&mut self, id: &str, linked: Option<LinkedSession>, pid: u32) -> bool {
        let Some(terminal) = self
            .records
            .set_link(id, linked.and_then(normalize::linked), pid)
        else {
            return false;
        };
        self.emit(|seq| Event::TerminalUpserted(Box::new(TerminalUpserted { seq, terminal })));
        true
    }

    fn remove(&mut self, id: &str) {
        if self.records.remove_terminal(id) {
            self.previews.forget(id);
            let terminal = id.to_owned();
            self.emit(|seq| Event::TerminalRemoved(TerminalRemoved { seq, terminal }));
        }
    }

    fn set_status(&mut self, provider: &str, native: &str, mut status: Option<Status>) {
        let Some(terminal) = normalize::scoped(provider, native) else {
            return;
        };
        if let Some(status) = &mut status {
            normalize::status(status);
        }
        if self.records.set_status(&terminal, status.clone()) {
            self.previews.changed(&terminal);
            self.emit(|seq| {
                Event::TerminalStatus(TerminalStatus {
                    seq,
                    terminal,
                    status,
                })
            });
        }
    }

    pub(super) fn providers_changed(&mut self) {
        let providers = self.providers();
        self.emit(|seq| Event::ProvidersChanged(ProvidersChanged { seq, providers }));
    }

    fn emit(&mut self, event: impl FnOnce(u64) -> Event) {
        self.seq += 1;
        let json = event(self.seq).encode();
        self.log.push(json, Audience::Everyone);
    }
}

/// What a provider shows until it reports: switched off, or not running yet.
pub(super) fn idle_state(enabled: bool) -> ProviderState {
    if enabled {
        ProviderState::NotRunning
    } else {
        ProviderState::Disabled
    }
}
