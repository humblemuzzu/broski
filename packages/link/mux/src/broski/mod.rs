//! Broski terminals: PTYs the daemon owns, for a Mac that runs no multiplexer. They outlive the
//! bridge and every phone, and end with the daemon.

mod login;
mod paste;
mod pty;
mod ring;
mod state;
mod terminal;
mod viewer;
mod writer;

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use broski_mux_proto::{
    Closed, ErrorKind, ProviderCaps, ProviderKind, ProviderState, ReplyError, CLOSE_PROVIDER_GONE,
};
use tokio::task::{JoinHandle, JoinSet};

use crate::connector::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, ProviderEvent, SendOutcome,
    SendRequest, Uploaded,
};
use crate::hub::ProviderSink;
pub use login::LoginShell;
use terminal::{Shared, Slot};

const ID: &str = "broski";
const LABEL: &str = "Broski";
/// Terminals held at once, ended ones included.
const MAX_HELD: usize = 20;
const CAPS: ProviderCaps = ProviderCaps {
    passive_attach: true,
    size_control: true,
    automatic_input: true,
    atomic_send: true,
    undo_close: false,
    native_upload: false,
    status: false,
    groups: false,
    create: true,
};

pub struct BroskiTerminals {
    shell: LoginShell,
    slots: Mutex<Slots>,
    report: Reporter,
}

#[derive(Default)]
struct Slots {
    list: Vec<Slot>,
    born: u64,
}

/// Where the provider reports while it is on. Locked after a terminal's own lock, never before.
#[derive(Clone, Default)]
struct Reporter(Arc<Mutex<Option<ProviderSink>>>);

impl Reporter {
    fn set(&self, sink: Option<ProviderSink>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = sink;
    }

    fn emit(&self, event: ProviderEvent) {
        if let Some(sink) = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
        {
            sink.emit(event);
        }
    }
}

/// A task that ends with its owner.
struct Task(JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl BroskiTerminals {
    pub fn new(shell: LoginShell) -> BroskiTerminals {
        BroskiTerminals {
            shell,
            slots: Mutex::new(Slots::default()),
            report: Reporter::default(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Slots> {
        self.slots.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn find(&self, id: &str) -> Result<Arc<Shared>, ReplyError> {
        self.lock()
            .list
            .iter()
            .find(|slot| slot.id == id)
            .map(|slot| Arc::clone(&slot.shared))
            .ok_or_else(|| ReplyError::new(ErrorKind::NotFound, format!("no terminal {ID}/{id}")))
    }

    fn open(&self, request: CreateRequest) -> Result<String, ReplyError> {
        if request.group.is_some() {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                "Broski terminals have no groups",
            ));
        }
        let mut slots = self.lock();
        self.make_room(&mut slots)?;
        let id = new_id()?;
        let cwd = self.shell.folder(&request.cwd);
        slots.born += 1;
        let slot = Slot::start(
            id.clone(),
            &self.shell,
            &cwd,
            request.argv.as_deref(),
            self.report.clone(),
            slots.born,
        )
        .map_err(|error| {
            ReplyError::new(
                ErrorKind::ProviderOffline,
                format!("the terminal could not start: {error}"),
            )
        })?;
        slot.shared.report();
        slots.list.push(slot);
        Ok(id)
    }

    /// At the cap, the oldest terminal that has ended gives up its place.
    fn make_room(&self, slots: &mut Slots) -> Result<(), ReplyError> {
        if slots.list.len() < MAX_HELD {
            return Ok(());
        }
        let oldest = slots
            .list
            .iter()
            .enumerate()
            .filter(|(_, slot)| slot.shared.ended())
            .min_by_key(|(_, slot)| slot.born)
            .map(|(index, _)| index)
            .ok_or_else(|| {
                ReplyError::new(
                    ErrorKind::Capacity,
                    format!("{MAX_HELD} terminals are running; close one first"),
                )
            })?;
        self.forget(slots.list.remove(oldest));
        Ok(())
    }

    fn remove(&self, id: &str) {
        let removed = {
            let mut slots = self.lock();
            let index = slots.list.iter().position(|slot| slot.id == id);
            index.map(|index| slots.list.remove(index))
        };
        if let Some(slot) = removed {
            self.forget(slot);
        }
    }

    fn forget(&self, slot: Slot) {
        slot.shared.gone();
        self.report.emit(ProviderEvent::Removed(slot.id));
    }
}

impl Connector for BroskiTerminals {
    fn id(&self) -> &str {
        ID
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::Broski
    }

    fn label(&self) -> &str {
        LABEL
    }

    fn caps(&self) -> ProviderCaps {
        CAPS
    }

    /// Reports each terminal under its own lock, so a change racing the start is never undone.
    fn start(&self, sink: ProviderSink) {
        let slots = self.lock();
        self.report.set(Some(sink));
        self.report.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
        });
        slots.list.iter().for_each(|slot| slot.shared.report());
    }

    fn stop(&self) {
        let slots = self.lock();
        self.report.set(None);
        let gone = Closed {
            reason: CLOSE_PROVIDER_GONE.to_owned(),
            exit_code: None,
            signal: None,
        };
        for slot in &slots.list {
            slot.shared.lock().close_viewers(&gone);
        }
    }

    fn shutdown(&self) -> BoxFuture<'_, ()> {
        self.stop();
        let slots = std::mem::take(&mut self.lock().list);
        Box::pin(async move {
            let mut ending = JoinSet::new();
            for slot in &slots {
                let shared = Arc::clone(&slot.shared);
                ending.spawn(async move { shared.terminate().await });
            }
            while ending.join_next().await.is_some() {}
        })
    }

    fn attach<'a>(
        &'a self,
        terminal: &'a str,
        request: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        let attached = self
            .find(terminal)
            .map(|shared| viewer::attach(&shared, &request));
        Box::pin(async move { attached })
    }

    fn send<'a>(
        &'a self,
        terminal: &'a str,
        request: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        Box::pin(async move { self.find(terminal)?.send(request).await })
    }

    fn read_screen<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<String, ReplyError>> {
        Box::pin(async { Err(unsupported("read their screen")) })
    }

    fn interrupt<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        let interrupted = self.find(terminal).and_then(|shared| shared.interrupt());
        Box::pin(async move { interrupted })
    }

    fn create(&self, request: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        let created = self.open(request);
        Box::pin(async move { created })
    }

    fn close<'a>(
        &'a self,
        terminal: &'a str,
        undo_secs: u32,
    ) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move {
            if undo_secs > 0 {
                return Err(unsupported("undo a close"));
            }
            self.find(terminal)?.terminate().await;
            self.remove(terminal);
            Ok(())
        })
    }

    fn undo_close<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async { Err(unsupported("undo a close")) })
    }

    fn upload<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: Vec<u8>,
    ) -> BoxFuture<'a, Result<Uploaded, ReplyError>> {
        Box::pin(async { Err(unsupported("take uploads")) })
    }
}

fn unsupported(what: &str) -> ReplyError {
    ReplyError::new(
        ErrorKind::Unsupported,
        format!("Broski terminals cannot {what}"),
    )
}

fn new_id() -> Result<String, ReplyError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|error| {
        ReplyError::new(
            ErrorKind::ProviderOffline,
            format!("no randomness for an id: {error}"),
        )
    })?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
