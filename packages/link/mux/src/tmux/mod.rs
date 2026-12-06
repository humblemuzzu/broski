//! tmux: every pane of the person's tmux server, watched and typed into through one control-mode
//! client per session that has a channel attached, and listed by `list-panes` every 2 s and on
//! every structure change those clients see. Doc: `docs/architecture/terminals.md` §6.

mod actions;
mod client;
mod control;
mod foreground;
mod listing;
mod paint;
mod protocol;
mod server;
mod source;
mod structure;
mod viewers;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use broski_mux_proto::{
    Closed, ErrorKind, Group, ProviderCaps, ProviderKind, ProviderState, ReplyError, Terminal,
    CLOSE_PROVIDER_GONE,
};
use tokio::sync::Notify;

use crate::connector::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, ProviderEvent, SendOutcome,
    SendRequest, Uploaded,
};
use crate::hub::ProviderSink;
use crate::report::{Reporter, Task};
use client::Client;
use server::{Cmd, Server};
pub use source::{TmuxDiscovery, TmuxServer};
use structure::Pane;

const ID: &str = "tmux:default";
const LABEL: &str = "tmux";
/// tmux answers the programs' terminal queries itself, so the phone's emulator replies are
/// dropped; and it reports no agent status (OSC 7501 is only bytes in a pane's output).
const CAPS: ProviderCaps = ProviderCaps {
    passive_attach: true,
    size_control: true,
    size_release: true,
    automatic_input: false,
    atomic_send: true,
    undo_close: false,
    native_upload: false,
    status: false,
    groups: true,
    create: true,
    read_screen: true,
};

pub(crate) struct TmuxTerminals {
    inner: Arc<Inner>,
}

struct Inner {
    server: Server,
    /// Why this tmux cannot serve, when it cannot.
    problem: Option<String>,
    report: Reporter,
    /// Lists the panes now rather than at the next poll.
    nudge: Arc<Notify>,
    /// One listing at a time, so an older one never lands after a newer one.
    listing: tokio::sync::Mutex<()>,
    /// One `create` at a time, so two never both open the `broski` session.
    creating: tokio::sync::Mutex<()>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    panes: BTreeMap<u32, Pane>,
    reported: Option<(Vec<Group>, Vec<Terminal>)>,
    reported_state: Option<(ProviderState, Option<String>)>,
    /// Control clients by session, held by their channels.
    clients: BTreeMap<u32, Weak<Client>>,
    /// Panes `close` killed: their channels end as closed, not exited.
    closing: BTreeSet<u32>,
    poller: Option<Task>,
    buffers: u64,
}

impl TmuxTerminals {
    fn new(server: Server, problem: Option<String>) -> TmuxTerminals {
        TmuxTerminals {
            inner: Arc::new(Inner {
                server,
                problem,
                report: Reporter::default(),
                nudge: Arc::new(Notify::new()),
                listing: tokio::sync::Mutex::new(()),
                creating: tokio::sync::Mutex::new(()),
                state: Mutex::new(State::default()),
            }),
        }
    }

    /// Whether the server runs with at least one session.
    async fn serves(&self) -> bool {
        let sessions = Cmd::new(["list-sessions", "-F", "#{session_id}"]);
        let listed = self.inner.server.run(&[sessions]).await;
        listed.is_ok_and(|lines| !lines.is_empty())
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Reports the provider's state when it changed; only a connected one can do anything.
    fn set_state(&self, state: &mut State, now: ProviderState, detail: Option<String>) {
        if state.reported_state.as_ref() == Some(&(now, detail.clone())) {
            return;
        }
        state.reported_state = Some((now, detail.clone()));
        let caps = match now {
            ProviderState::Connected => CAPS,
            _ => ProviderCaps::default(),
        };
        self.report.emit(ProviderEvent::State {
            state: now,
            detail,
            caps,
        });
    }

    /// Every channel ends as `provider_gone`, and their clients with them.
    fn close_clients(&self, state: &mut State) {
        let gone = Closed {
            reason: CLOSE_PROVIDER_GONE.to_owned(),
            exit_code: None,
            signal: None,
        };
        for client in std::mem::take(&mut state.clients)
            .values()
            .filter_map(Weak::upgrade)
        {
            client.viewers.close_all(&gone);
        }
    }
}

impl Connector for TmuxTerminals {
    fn id(&self) -> &str {
        ID
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::Tmux
    }

    fn label(&self) -> &str {
        LABEL
    }

    fn start(&self, sink: ProviderSink) {
        let inner = &self.inner;
        let mut state = inner.lock();
        inner.report.set(Some(sink));
        state.reported = None;
        state.reported_state = None;
        if let Some(problem) = &inner.problem {
            inner.set_state(&mut state, ProviderState::Error, Some(problem.clone()));
            return;
        }
        inner.set_state(&mut state, ProviderState::Connected, None);
        state.poller = Some(Task(tokio::spawn(listing::poll(Arc::downgrade(inner)))));
    }

    fn stop(&self) {
        let mut state = self.inner.lock();
        self.inner.report.set(None);
        state.poller = None;
        state.panes.clear();
        self.inner.close_clients(&mut state);
    }

    fn attach<'a>(
        &'a self,
        terminal: &'a str,
        request: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        Box::pin(self.inner.attach(terminal, request))
    }

    fn send<'a>(
        &'a self,
        terminal: &'a str,
        request: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        Box::pin(self.inner.send(terminal, request))
    }

    fn read_screen<'a>(
        &'a self,
        terminal: &'a str,
        lines: u32,
    ) -> BoxFuture<'a, Result<String, ReplyError>> {
        Box::pin(self.inner.read_screen(terminal, lines))
    }

    fn interrupt<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(self.inner.interrupt(terminal))
    }

    fn create(&self, request: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        Box::pin(self.inner.create(request))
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
            self.inner.close(terminal).await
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
    ReplyError::new(ErrorKind::Unsupported, format!("tmux cannot {what}"))
}
