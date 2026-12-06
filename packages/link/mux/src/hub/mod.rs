//! `MuxHub`: one per daemon. It owns the providers its sources find, keeps their merged state,
//! fans its events out to every device session, and routes each call to the provider a terminal
//! id names. It never calls a connector while it holds its own lock, nor drops one there, so a
//! connector may report from inside any call and while holding any lock of its own.

mod log;
mod normalize;
mod previews;
mod records;
mod routing;
mod state;
mod terminals;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::task::{Context, Poll};
use std::time::Duration;

use broski_mux_proto::{ErrorKind, Event, FullState, LinkedSession, Provider, ReplyError};
use serde::Serialize;
use tokio::sync::{watch, Notify};
use tokio::task::JoinSet;

use crate::connector::{
    AttachRequest, Attached, Connector, CreateRequest, Discovery, ProviderEvent, SendOutcome,
    SendRequest,
};
pub use log::Next;
use routing::Switch;
pub use state::ProviderStatus;
use state::{Found, State};
pub use terminals::{TerminalChange, TerminalWatch};

/// How often the sources are asked again, beside `mux.rescan`.
const DISCOVERY_INTERVAL: Duration = Duration::from_secs(5);

/// Where the providers switched off on this machine are kept.
pub trait Settings: Send + Sync {
    fn load(&self) -> BTreeSet<String>;
    /// Reports its own failures: the switch holds for this run either way.
    fn save(&self, disabled: &BTreeSet<String>);
}

#[derive(Clone)]
pub struct MuxHub {
    inner: Arc<Inner>,
}

struct Inner {
    state: Mutex<State>,
    settings: Box<dyn Settings>,
    sources: Vec<Box<dyn Discovery>>,
    /// The person's home, where a terminal made with no folder starts.
    home: PathBuf,
    /// One scan at a time, so two cannot register the same provider twice.
    scanning: tokio::sync::Mutex<()>,
    /// One save at a time, so an older choice never lands after a newer one.
    saving: Mutex<()>,
    channels: Arc<AtomicUsize>,
    /// Wakes the preview reader when a subscription asks for previews.
    preview_watchers: Notify,
}

/// How a connector reports. It holds the hub weakly: a connector the hub dropped reports nowhere.
#[derive(Clone)]
pub struct ProviderSink {
    hub: Weak<Inner>,
    provider: Arc<str>,
    epoch: u64,
}

impl ProviderSink {
    pub fn emit(&self, event: ProviderEvent) {
        if let Some(inner) = self.hub.upgrade() {
            inner.lock().apply(&self.provider, self.epoch, event);
        }
    }
}

/// A device session's place in the hub's events; previews reach it only when it asked for them.
pub struct Subscription {
    hub: Arc<Inner>,
    next: u64,
    previews: bool,
}

impl Subscription {
    pub fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Next> {
        self.hub.lock().log.poll(&mut self.next, self.previews, cx)
    }

    /// The `resync` event for a subscription that lagged, encoded; it reads on from there. The
    /// previews it skipped are not in the state, so with previews every terminal is read and sent
    /// again.
    pub fn resync(&mut self) -> Vec<u8> {
        let mut state = self.hub.lock();
        self.next = state.log.end();
        if self.previews {
            state.previews.refresh();
        }
        Event::Resync(state.full()).encode()
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        if self.previews {
            self.hub.lock().previews.unwatch();
        }
    }
}

/// An attach the hub counts while it lives.
pub struct Attachment {
    pub attached: Attached,
    _counted: Counted,
}

struct Counted(Arc<AtomicUsize>);

impl Drop for Counted {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HubStatus {
    pub providers: Vec<ProviderStatus>,
    /// Terminal channels attached across every device session.
    pub channels: usize,
}

impl MuxHub {
    /// Scans every source once before it returns, so the first phone already sees what is there.
    /// `home` is the person's, where a terminal made with no folder starts.
    pub async fn start(
        settings: Box<dyn Settings>,
        sources: Vec<Box<dyn Discovery>>,
        home: PathBuf,
    ) -> MuxHub {
        let state = State::new(settings.load());
        let hub = MuxHub {
            inner: Arc::new(Inner {
                state: Mutex::new(state),
                settings,
                sources,
                home,
                scanning: tokio::sync::Mutex::new(()),
                saving: Mutex::new(()),
                channels: Arc::new(AtomicUsize::new(0)),
                preview_watchers: Notify::new(),
            }),
        };
        hub.rescan().await;
        hub
    }

    /// Asks the sources again every `DISCOVERY_INTERVAL` and reads the previews subscriptions ask
    /// for until shutdown, then shuts every provider down.
    pub async fn run(self, mut shutdown: watch::Receiver<bool>) {
        tokio::select! {
            _ = shutdown.wait_for(|stopped| *stopped) => {}
            () = self.rescan_forever() => {}
            () = self.read_previews_forever() => {}
        }
        self.shutdown().await;
    }

    async fn rescan_forever(&self) {
        loop {
            tokio::time::sleep(DISCOVERY_INTERVAL).await;
            self.rescan().await;
        }
    }

    /// A source whose every provider is switched off is not asked, so Broski touches no server
    /// the person switched off; its providers stay listed, to be switched on.
    pub async fn rescan(&self) {
        let _scan = self.inner.scanning.lock().await;
        for (source, discovery) in self.inner.sources.iter().enumerate() {
            if self.inner.lock().switched_off(source) {
                continue;
            }
            let found = discovery.discover().await;
            self.reconcile(source, found);
        }
    }

    pub fn providers(&self) -> Vec<Provider> {
        self.inner.lock().providers()
    }

    /// The state now, and the subscription that reads every event after it.
    pub fn subscribe(&self) -> (FullState, Subscription) {
        self.open(false)
    }

    /// As `subscribe`, with previews: while it lives the hub reads the screens that change.
    pub fn subscribe_previews(&self) -> (FullState, Subscription) {
        self.open(true)
    }

    fn open(&self, previews: bool) -> (FullState, Subscription) {
        let (full, next) = {
            let mut state = self.inner.lock();
            if previews {
                state.previews.watch();
            }
            (state.full(), state.log.end())
        };
        if previews {
            self.inner.preview_watchers.notify_one();
        }
        let subscription = Subscription {
            hub: Arc::clone(&self.inner),
            next,
            previews,
        };
        (full, subscription)
    }

    pub fn set_enabled(&self, provider: &str, enabled: bool) -> Result<(), ReplyError> {
        let _save = self
            .inner
            .saving
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let (switch, disabled) = {
            let mut state = self.inner.lock();
            let switch = state.set_enabled(provider, enabled)?;
            (switch, state.disabled.clone())
        };
        match switch {
            Switch::Same => return Ok(()),
            Switch::Stop(connector) => connector.stop(),
            Switch::Start(connector, epoch) => connector.start(self.sink(connector.id(), epoch)),
        }
        self.inner.settings.save(&disabled);
        Ok(())
    }

    pub async fn attach(
        &self,
        terminal: &str,
        request: AttachRequest,
    ) -> Result<Attachment, ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        let attached = connector.attach(&native, request).await?;
        self.inner.channels.fetch_add(1, Ordering::Relaxed);
        Ok(Attachment {
            attached,
            _counted: Counted(Arc::clone(&self.inner.channels)),
        })
    }

    /// An empty text is refused for every provider: Enter alone is a keystroke, which an attached
    /// channel types.
    pub async fn send(
        &self,
        terminal: &str,
        request: SendRequest,
    ) -> Result<SendOutcome, ReplyError> {
        if request.text.is_empty() {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                "there is no text to send",
            ));
        }
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.send(&native, request).await
    }

    pub async fn interrupt(&self, terminal: &str) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.interrupt(&native).await
    }

    pub async fn read_screen(&self, terminal: &str, lines: u32) -> Result<String, ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.read_screen(&native, lines).await
    }

    /// The new terminal's id. A group is named in the hub's ids and handed to its provider in
    /// that provider's own. A `cwd` that is not an absolute path to a folder (none at all, a
    /// relative one, one that is gone) starts the terminal in the person's home, whatever the
    /// provider would do with it.
    pub async fn create(
        &self,
        provider: Option<&str>,
        mut request: CreateRequest,
    ) -> Result<String, ReplyError> {
        let (connector, group) = self
            .inner
            .lock()
            .creator(provider, request.group.as_deref())?;
        request.group = group;
        let cwd = Path::new(&request.cwd);
        if !(cwd.is_absolute() && cwd.is_dir()) {
            request.cwd = self.inner.home.to_string_lossy().into_owned();
        }
        let native = connector.create(request).await?;
        Ok(format!("{}/{native}", connector.id()))
    }

    pub async fn close(&self, terminal: &str, undo_secs: u32) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.close(&native, undo_secs).await
    }

    pub async fn undo_close(&self, terminal: &str) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.undo_close(&native).await
    }

    /// Links `terminal` to the conversation the bridge says its program `pid` runs (`None`
    /// unlinks it), while `pid` is still the program in front. A provider's later reports keep the
    /// link until another program is in front. False when nothing changed.
    pub fn set_link(&self, terminal: &str, linked: Option<LinkedSession>, pid: u32) -> bool {
        self.inner.lock().set_link(terminal, linked, pid)
    }

    pub fn status(&self) -> HubStatus {
        HubStatus {
            providers: self.inner.lock().status(),
            channels: self.inner.channels.load(Ordering::Relaxed),
        }
    }

    /// Ends everything every provider runs for the daemon.
    pub async fn shutdown(&self) {
        let connectors: Vec<Arc<dyn Connector>> = {
            let mut state = self.inner.lock();
            let ids: Vec<String> = state
                .providers()
                .into_iter()
                .map(|provider| provider.id)
                .collect();
            ids.iter().filter_map(|id| state.unregister(id)).collect()
        };
        let mut stopping = JoinSet::new();
        for connector in connectors {
            stopping.spawn(async move { connector.shutdown().await });
        }
        while stopping.join_next().await.is_some() {}
    }

    /// `found` outlives the lock: a connector found again is a duplicate the hub lets go of, and
    /// its drop is a call into it.
    fn reconcile(&self, source: usize, found: Vec<Arc<dyn Connector>>) {
        let found: Vec<Found> = found.into_iter().map(Found::read).collect();
        let (gone, new) = {
            let mut state = self.inner.lock();
            let gone: Vec<Arc<dyn Connector>> = state
                .found_by(source)
                .iter()
                .filter(|id| !found.iter().any(|found| found.id == **id))
                .filter_map(|id| state.unregister(id))
                .collect();
            let new: Vec<(Arc<dyn Connector>, u64)> = found
                .iter()
                .filter_map(|found| {
                    let epoch = state.register(found, source)?;
                    Some((Arc::clone(&found.connector), epoch))
                })
                .collect();
            (gone, new)
        };
        gone.iter().for_each(|connector| connector.stop());
        for (connector, epoch) in new {
            connector.start(self.sink(connector.id(), epoch));
        }
    }

    fn sink(&self, provider: &str, epoch: u64) -> ProviderSink {
        ProviderSink {
            hub: Arc::downgrade(&self.inner),
            provider: provider.into(),
            epoch,
        }
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
