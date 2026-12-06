//! Switching providers off and on, and finding the connector a call goes to. Everything here reads
//! what providers reported, never the connectors themselves: it runs under the hub's lock.

use std::sync::Arc;

use broski_mux_proto::{ErrorKind, ProviderCaps, ProviderKind, ProviderState, ReplyError};

use super::state::{idle_state, Entry, State};
use crate::connector::Connector;

/// Which provider `mux.create` uses when the phone names none.
const CREATE_PREFERENCE: [ProviderKind; 4] = [
    ProviderKind::HerdrCore,
    ProviderKind::Rex,
    ProviderKind::Tmux,
    ProviderKind::Broski,
];

pub(super) enum Switch {
    Same,
    Stop(Arc<dyn Connector>),
    Start(Arc<dyn Connector>, u64),
}

impl State {
    /// A switched provider starts again from nothing: what it reported before is gone, and so is
    /// the sink it reported through.
    pub(super) fn set_enabled(&mut self, id: &str, enabled: bool) -> Result<Switch, ReplyError> {
        let index = self
            .providers
            .iter()
            .position(|entry| entry.provider.id == id)
            .ok_or_else(|| no_provider(id))?;
        if self.providers[index].provider.enabled == enabled {
            return Ok(Switch::Same);
        }
        let epoch = self.next_epoch();
        let entry = &mut self.providers[index];
        entry.epoch = epoch;
        entry.provider.enabled = enabled;
        entry.provider.state = idle_state(enabled);
        entry.provider.detail = None;
        entry.provider.caps = ProviderCaps::default();
        let connector = Arc::clone(&entry.connector);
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
        let entry = self.entry(provider).ok_or_else(|| no_provider(provider))?;
        Ok((running(entry)?, native.to_owned()))
    }

    /// The provider a new terminal opens in and the group it opens in as that provider knows it:
    /// the group's provider, else the one named, else the first running one by
    /// `CREATE_PREFERENCE` that can.
    pub(super) fn creator(
        &self,
        provider: Option<&str>,
        group: Option<&str>,
    ) -> Result<(Arc<dyn Connector>, Option<String>), ReplyError> {
        let Some(group) = group else {
            return Ok((self.provider_for_create(provider)?, None));
        };
        let (owner, native) = group
            .split_once('/')
            .filter(|(_, native)| !native.is_empty())
            .ok_or_else(|| ReplyError::new(ErrorKind::NotFound, format!("no group {group}")))?;
        if provider.is_some_and(|provider| provider != owner) {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                format!(
                    "group {group} is not of provider {}",
                    provider.unwrap_or_default()
                ),
            ));
        }
        Ok((
            self.provider_for_create(Some(owner))?,
            Some(native.to_owned()),
        ))
    }

    fn provider_for_create(
        &self,
        provider: Option<&str>,
    ) -> Result<Arc<dyn Connector>, ReplyError> {
        let entry = match provider {
            Some(provider) => self.entry(provider).ok_or_else(|| no_provider(provider))?,
            None => CREATE_PREFERENCE
                .iter()
                .flat_map(|kind| {
                    self.providers
                        .iter()
                        .filter(move |entry| entry.provider.kind == *kind)
                })
                .find(|entry| running(entry).is_ok() && entry.provider.caps.create)
                .ok_or_else(|| {
                    ReplyError::new(
                        ErrorKind::ProviderOffline,
                        "no running provider can open a terminal",
                    )
                })?,
        };
        let connector = running(entry)?;
        if !entry.provider.caps.create {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                format!("{} cannot open terminals", entry.provider.id),
            ));
        }
        Ok(connector)
    }
}

/// The connector of a provider that is on and running.
fn running(entry: &Entry) -> Result<Arc<dyn Connector>, ReplyError> {
    let provider = &entry.provider;
    let offline = |why: &str| {
        ReplyError::new(
            ErrorKind::ProviderOffline,
            format!("{} is {why}", provider.id),
        )
    };
    if !provider.enabled {
        return Err(offline("switched off on this Mac"));
    }
    if provider.state != ProviderState::Connected {
        return Err(offline("not running"));
    }
    Ok(Arc::clone(&entry.connector))
}

fn no_provider(id: &str) -> ReplyError {
    ReplyError::new(ErrorKind::NotFound, format!("no provider {id}"))
}
