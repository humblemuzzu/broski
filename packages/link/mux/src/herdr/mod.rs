//! herdr-core, the terminal runtime under the Herdr app: one connector per session socket, one
//! framed connection each, carrying the event subscription and every attach. Doc:
//! `docs/architecture/terminals.md` §4.

mod attach;
mod calls;
mod conn;
mod discover;
mod events;
mod layout;
mod paint;
mod publish;
mod put;
mod record;
mod rpc;
mod session;
mod stream;
mod wire;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use broski_mux_proto::{ErrorKind, ProviderCaps, ProviderKind, ReplyError};
use tokio::task::JoinHandle;

use crate::connector::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, SendOutcome, SendRequest, Upload,
    UploadRequest,
};
use crate::hub::ProviderSink;
use conn::Conn;
pub use discover::HerdrSessions;
use events::Known;
use record::Record;

/// The session herdr-core runs when none is named.
const DEFAULT_SESSION: &str = "default";

pub struct HerdrCore {
    id: String,
    label: String,
    socket: PathBuf,
    shared: Arc<Shared>,
    session: Mutex<Option<JoinHandle<()>>>,
}

/// The connection while it is up, and what its core said it can do.
#[derive(Clone)]
struct Live {
    conn: Arc<Conn>,
    caps: ProviderCaps,
}

/// What the session task keeps and the connector's calls read.
#[derive(Default)]
struct Shared {
    live: Mutex<Option<Live>>,
    known: Mutex<Known>,
}

impl Shared {
    fn live(&self) -> Result<Live, ReplyError> {
        lock(&self.live).clone().ok_or_else(|| {
            ReplyError::new(ErrorKind::ProviderOffline, "herdr-core is not connected")
        })
    }

    /// The connection for a call about `terminal`: one of this machine's, as the list has them.
    fn live_for(&self, terminal: &str) -> Result<Live, ReplyError> {
        if Record::is_remote(terminal) {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                format!("{terminal} is on another machine"),
            ));
        }
        self.live()
    }

    fn known(&self) -> MutexGuard<'_, Known> {
        lock(&self.known)
    }

    fn connect(&self, live: Live) {
        *lock(&self.live) = Some(live);
    }

    fn disconnect(&self) {
        let live = lock(&self.live).take();
        if let Some(live) = live {
            live.conn.shutdown();
        }
    }
}

impl HerdrCore {
    /// The core of `session`, reached at `socket`.
    pub fn new(session: &str, socket: PathBuf) -> HerdrCore {
        let label = if session == DEFAULT_SESSION {
            "Herdr".to_owned()
        } else {
            format!("Herdr ({session})")
        };
        HerdrCore {
            id: format!("herdr-core:{session}"),
            label,
            socket,
            shared: Arc::default(),
            session: Mutex::new(None),
        }
    }
}

impl Drop for HerdrCore {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Connector for HerdrCore {
    fn id(&self) -> &str {
        &self.id
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::HerdrCore
    }

    fn label(&self) -> &str {
        &self.label
    }

    fn start(&self, sink: ProviderSink) {
        let shared = Arc::clone(&self.shared);
        let socket = self.socket.clone();
        let task = tokio::spawn(async move { session::run(shared, &socket, sink).await });
        if let Some(old) = lock(&self.session).replace(task) {
            old.abort();
        }
    }

    /// herdr-core's terminals outlive the daemon: stopping only lets go of them.
    fn stop(&self) {
        if let Some(task) = lock(&self.session).take() {
            task.abort();
        }
        self.shared.disconnect();
    }

    fn attach<'a>(
        &'a self,
        terminal: &'a str,
        request: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        Box::pin(async move {
            let live = self.shared.live_for(terminal)?;
            let host = self.shared.known().grid(terminal);
            attach::open(&live, terminal, &request, host).await
        })
    }

    fn send<'a>(
        &'a self,
        terminal: &'a str,
        request: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        Box::pin(async move {
            calls::send(&self.shared.live_for(terminal)?.conn, terminal, request).await
        })
    }

    fn read_screen<'a>(
        &'a self,
        terminal: &'a str,
        lines: u32,
    ) -> BoxFuture<'a, Result<String, ReplyError>> {
        Box::pin(async move {
            calls::read_screen(&self.shared.live_for(terminal)?.conn, terminal, lines).await
        })
    }

    fn interrupt<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(
            async move { calls::interrupt(&self.shared.live_for(terminal)?.conn, terminal).await },
        )
    }

    fn create(&self, request: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        Box::pin(async move {
            let live = self.shared.live()?;
            let labels = match &request.group {
                Some(group) => Some(self.shared.known().grouping().labels(group).ok_or_else(
                    || ReplyError::new(ErrorKind::NotFound, format!("no group {group}")),
                )?),
                None => None,
            };
            calls::create(&live.conn, request, labels).await
        })
    }

    fn close<'a>(
        &'a self,
        terminal: &'a str,
        undo_secs: u32,
    ) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move {
            calls::close(&self.shared.live_for(terminal)?.conn, terminal, undo_secs).await
        })
    }

    fn undo_close<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async { Err(calls::unsupported("undo a close")) })
    }

    fn upload<'a>(
        &'a self,
        terminal: &'a str,
        request: UploadRequest,
    ) -> BoxFuture<'a, Result<Box<dyn Upload>, ReplyError>> {
        Box::pin(async move {
            put::begin(&self.shared.live_for(terminal)?.conn, terminal, request).await
        })
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
