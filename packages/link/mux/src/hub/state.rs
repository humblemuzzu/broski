//! The merged state of every provider and the events that change it, numbered by one `seq`.

use std::collections::BTreeSet;
use std::sync::Arc;

use broski_mux_proto::limits::{MAX_LABEL_CHARS, MAX_PROVIDERS};
use broski_mux_proto::{
    ErrorKind, Event, FullState, Group, GroupsChanged, Provider, ProviderKind, ProviderState,
    ProvidersChanged, ReplyError, Status, Terminal, TerminalRemoved, TerminalStatus,
    TerminalUpserted,
};
use serde::Serialize;
use tracing::warn;

use super::log::Log;
use super::normalize;
use super::records::Records;
use crate::connector::{Connector, ProviderEvent};

/// Which provider `mux.create` uses when the phone names none.
const CREATE_PREFERENCE: [ProviderKind; 4] = [
    ProviderKind::HerdrCore,
    ProviderKind::Rex,
    ProviderKind::Tmux,
    ProviderKind::Broski,
];

pub(super) struct State {
    seq: u64,
    providers: Vec<Entry>,
    records: Records,
    pub(super) log: Log,
    disabled: BTreeSet<String>,
}

struct Entry {
    provider: Provider,
    connector: Arc<dyn Connector>,
    /// Bumped whenever the provider is switched, so a report from before the switch is dropped.
    epoch: u64,
    source: usize,
}

pub(super) enum Switch {
    Same,
    Stop(Arc<dyn Connector>),
    Start(Arc<dyn Connector>, u64),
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
            disabled,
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

    pub(super) fn disabled(&self) -> BTreeSet<String> {
        self.disabled.clone()
    }

    pub(super) fn found_by(&self, source: usize) -> Vec<String> {
        self.providers
            .iter()
            .filter(|entry| entry.source == source)
            .map(|entry| entry.provider.id.clone())
            .collect()
    }

    /// Takes in a provider a source found. The epoch to start it with, when it is new and on.
    pub(super) fn register(&mut self, connector: Arc<dyn Connector>, source: usize) -> Option<u64> {
        let id = connector.id().to_owned();
        if self.entry(&id).is_some() {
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
        let enabled = !self.disabled.contains(&id);
        let mut provider = Provider {
            state: if enabled {
                ProviderState::NotRunning
            } else {
                ProviderState::Disabled
            },
            id,
            kind: connector.kind(),
            label: connector.label().to_owned(),
            detail: None,
            enabled,
            caps: connector.caps(),
        };
        normalize::provider(&mut provider);
        let epoch = 1;
        self.providers.push(Entry {
            provider,
            connector,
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

    pub(super) fn set_enabled(&mut self, id: &str, enabled: bool) -> Result<Switch, ReplyError> {
        let entry = self
            .providers
            .iter_mut()
            .find(|entry| entry.provider.id == id)
            .ok_or_else(|| no_provider(id))?;
        if entry.provider.enabled == enabled {
            return Ok(Switch::Same);
        }
        entry.epoch += 1;
        entry.provider.enabled = enabled;
        entry.provider.detail = None;
        entry.provider.state = if enabled {
            ProviderState::NotRunning
        } else {
            ProviderState::Disabled
        };
        let (connector, epoch) = (Arc::clone(&entry.connector), entry.epoch);
        if enabled {
            self.disabled.remove(id);
        } else {
            self.disabled.insert(id.to_owned());
            self.clear(id);
        }
        self.providers_changed();
        Ok(if enabled {
            Switch::Start(connector, epoch)
        } else {
            Switch::Stop(connector)
        })
    }

    /// One report from a connector; one from before its provider was last switched is dropped.
    pub(super) fn apply(&mut self, provider: &str, epoch: u64, event: ProviderEvent) {
        if !self
            .entry(provider)
            .is_some_and(|entry| entry.epoch == epoch && entry.provider.enabled)
        {
            return;
        }
        match event {
            ProviderEvent::State { state, detail } => self.set_state(provider, state, detail),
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
        }
    }

    /// The connector of a provider that is on and running.
    pub(super) fn connector(&self, provider: &str) -> Result<Arc<dyn Connector>, ReplyError> {
        let entry = self.entry(provider).ok_or_else(|| no_provider(provider))?;
        let offline =
            |why: &str| ReplyError::new(ErrorKind::ProviderOffline, format!("{provider} is {why}"));
        if !entry.provider.enabled {
            return Err(offline("switched off on this Mac"));
        }
        if entry.provider.state != ProviderState::Connected {
            return Err(offline("not running"));
        }
        Ok(Arc::clone(&entry.connector))
    }

    /// The connector a terminal id names, and the id its provider knows it by.
    pub(super) fn route(&self, terminal: &str) -> Result<(Arc<dyn Connector>, String), ReplyError> {
        let Some((provider, native)) = terminal
            .split_once('/')
            .filter(|(_, native)| !native.is_empty())
        else {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                format!("no terminal {terminal}"),
            ));
        };
        Ok((self.connector(provider)?, native.to_owned()))
    }

    /// The provider a new terminal opens in: the one named, else the first running one by
    /// `CREATE_PREFERENCE`.
    pub(super) fn creator(&self, provider: Option<&str>) -> Result<Arc<dyn Connector>, ReplyError> {
        let connector = match provider {
            Some(provider) => self.connector(provider)?,
            None => CREATE_PREFERENCE
                .iter()
                .flat_map(|kind| {
                    self.providers
                        .iter()
                        .filter(move |entry| entry.provider.kind == *kind)
                })
                .find_map(|entry| {
                    self.connector(&entry.provider.id)
                        .ok()
                        .filter(|connector| connector.caps().create)
                })
                .ok_or_else(|| {
                    ReplyError::new(
                        ErrorKind::ProviderOffline,
                        "no running provider can open a terminal",
                    )
                })?,
        };
        if !connector.caps().create {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                format!("{} cannot open terminals", connector.id()),
            ));
        }
        Ok(connector)
    }

    fn entry(&self, id: &str) -> Option<&Entry> {
        self.providers.iter().find(|entry| entry.provider.id == id)
    }

    /// Caps are read again with every state a provider reports: a connector that finds a method
    /// missing turns its capability off and reports its state.
    fn set_state(&mut self, id: &str, state: ProviderState, detail: Option<String>) {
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
            caps: entry.connector.caps(),
            ..entry.provider.clone()
        };
        normalize::provider(&mut provider);
        if provider != entry.provider {
            entry.provider = provider;
            self.providers_changed();
        }
    }

    fn clear(&mut self, provider: &str) {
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

    fn upsert(&mut self, terminal: Terminal) {
        if let Some(terminal) = self.records.upsert_terminal(terminal) {
            self.emit(|seq| Event::TerminalUpserted(Box::new(TerminalUpserted { seq, terminal })));
        }
    }

    fn remove(&mut self, id: &str) {
        if self.records.remove_terminal(id) {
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
            self.emit(|seq| {
                Event::TerminalStatus(TerminalStatus {
                    seq,
                    terminal,
                    status,
                })
            });
        }
    }

    fn providers_changed(&mut self) {
        let providers = self.providers();
        self.emit(|seq| Event::ProvidersChanged(ProvidersChanged { seq, providers }));
    }

    fn emit(&mut self, event: impl FnOnce(u64) -> Event) {
        self.seq += 1;
        let json = event(self.seq).encode();
        self.log.push(self.seq, json);
    }
}

fn no_provider(id: &str) -> ReplyError {
    ReplyError::new(ErrorKind::NotFound, format!("no provider {id}"))
}
