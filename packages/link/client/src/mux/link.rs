//! The machine's terminals across link sessions: what goes out when the link connects or starts
//! over and when a workspace or view opens, and what each answer, event and channel frame from the
//! machine does.

use std::sync::Arc;

use broski_link_session::{LinkState, SendFailure, CAP_MUX};
use broski_mux_proto::limits::MAX_LABEL_CHARS;
use broski_mux_proto::{
    Event, Frame, FullState, HelloAnswer, HelloParams, Kind, Reply, SubscribeParams,
};
use tokio::time::Instant;
use tracing::debug;

use super::model::Applied;
use super::requests::{outcome, typed, MuxWaiter};
use super::views::Effect;
use super::{Incoming, Mux};
use crate::attach::backoff;
use crate::error::ClientError;
use crate::machine::state::{Shared, State};

impl Shared {
    /// The link connected. The machine keeps nothing of a link session that started over, so every
    /// view attaches again and the subscription is made again; a resumed one keeps everything, and
    /// only `mux.hello` asks whether the terminal hub is still the one the channels live on. The
    /// first link session loses nothing: what was sent before it, or before this machine saw it
    /// connect, goes out on it.
    pub(crate) fn mux_connected(self: &Arc<Self>, state: &mut State, fresh: bool) {
        if fresh && state.mux.linked {
            mux_lost(&mut state.mux);
        }
        state.mux.linked = true;
        state.mux.greeted = false;
        self.mux_start(state);
    }

    /// Sends whatever the machine should be working on and is not: `mux.hello` once a connection,
    /// the subscription a workspace or a view needs, and the attach of every detached view.
    pub(crate) fn mux_start(self: &Arc<Self>, state: &mut State) {
        let connected = matches!(state.link.state, LinkState::Connected { .. });
        let capable = self.session().caps() & CAP_MUX != 0;
        if !state.mux.in_use() || !connected || !capable || state.ended.is_some() {
            return;
        }
        let sent = self
            .mux_greet(state)
            .and_then(|()| self.mux_subscribe(state))
            .and_then(|()| self.mux_attach_all(state));
        match sent {
            Ok(()) => state.mux.unsent = 0,
            Err(failure) => self.mux_retry(state, failure),
        }
    }

    fn mux_greet(&self, state: &mut State) -> Result<(), SendFailure> {
        if state.mux.greeted {
            return Ok(());
        }
        let hello = HelloParams {
            client: self.client().name.chars().take(MAX_LABEL_CHARS).collect(),
            features: Vec::new(),
        };
        unsent(self.mux_send(state, "mux.hello", hello, MuxWaiter::Hello))?;
        state.mux.greeted = true;
        Ok(())
    }

    fn mux_subscribe(&self, state: &mut State) -> Result<(), SendFailure> {
        if !state.mux.model.needs_subscribe() {
            return Ok(());
        }
        let previews = state.mux.model.previews_wanted();
        let params = SubscribeParams { previews };
        let id = unsent(self.mux_send(state, "mux.subscribe", params, MuxWaiter::Subscribe))?;
        state.mux.model.asking(id, previews);
        Ok(())
    }

    /// A view whose attach cannot be made at all fails; one the link would not take now waits for
    /// the retry.
    fn mux_attach_all(&self, state: &mut State) -> Result<(), SendFailure> {
        for key in state.mux.views.keys() {
            let Some(view) = state
                .mux
                .views
                .get_mut(key)
                .filter(|view| view.needs_attach())
            else {
                continue;
            };
            let params = view.attach_params();
            let sent = self.mux_send(state, "mux.attach", params, MuxWaiter::Attach(key));
            let Some(view) = state.mux.views.get_mut(key) else {
                continue;
            };
            match sent {
                Ok(request) => view.attaching(request),
                Err(ClientError::NotSent { failure }) => return Err(failure),
                Err(error) => view.fail(error.to_string()),
            }
        }
        Ok(())
    }

    /// What the link would not take goes again after a pause that grows with each refusal in a
    /// row; a link session that is over takes nothing more.
    fn mux_retry(self: &Arc<Self>, state: &mut State, failure: SendFailure) {
        if state.mux.retrying || matches!(failure, SendFailure::Closed) {
            return;
        }
        debug!(%failure, "a mux request was not sent; it goes again");
        state.mux.retrying = true;
        let pause = backoff(state.mux.unsent);
        state.mux.unsent += 1;
        self.later(pause, |shared, state| {
            state.mux.retrying = false;
            shared.mux_start(state);
        });
    }

    pub(crate) fn on_mux(self: &Arc<Self>, state: &mut State, incoming: Incoming) {
        match incoming {
            Incoming::Reply(reply) => self.mux_answer(state, reply),
            Incoming::Event(Event::Clipboard(copy)) => {
                for view in state.mux.views.of_terminal(&copy.terminal) {
                    view.copied(copy.text.clone());
                }
            }
            Incoming::Event(event) => match state.mux.model.apply(event) {
                Applied::Terminals(ids) => describe(&mut state.mux, &ids),
                Applied::Other => {}
                Applied::Gap => self.mux_start(state),
            },
            Incoming::Channel(channel, item) => {
                let effect = state.mux.views.on_channel(channel, item, Instant::now());
                self.mux_effect(effect);
            }
        }
    }

    fn mux_answer(self: &Arc<Self>, state: &mut State, reply: Reply) {
        let id = reply.id;
        let Some(waiter) = state.mux.requests.answered(id) else {
            return;
        };
        let outcome = outcome(reply);
        match waiter {
            MuxWaiter::Caller(sender) => {
                let _ = sender.send(outcome);
            }
            MuxWaiter::Hello => match outcome.and_then(typed::<HelloAnswer>) {
                Ok(hello) => self.mux_hello(state, hello),
                Err(error) => debug!(%error, "mux.hello was refused"),
            },
            MuxWaiter::Ignored => {}
            MuxWaiter::Subscribe => match outcome.and_then(typed::<FullState>) {
                Ok(full) => {
                    if let Some(terminals) = state.mux.model.answered(id, full) {
                        describe(&mut state.mux, &terminals);
                    }
                }
                Err(error) => {
                    debug!(%error, "mux.subscribe was refused");
                    state.mux.model.refused(id);
                }
            },
            MuxWaiter::Attach(key) => {
                let mux = &mut state.mux;
                let provider_up = mux
                    .views
                    .get_mut(key)
                    .is_some_and(|view| mux.model.runs_provider_of(view.terminal()));
                let answer = outcome.and_then(typed);
                let effect = mux
                    .views
                    .attached(key, id, answer, provider_up, Instant::now());
                self.mux_effect(effect);
            }
        }
    }

    /// A terminal hub other than the one this link session started with has every channel gone,
    /// as a link session that started over has.
    fn mux_hello(self: &Arc<Self>, state: &mut State, hello: HelloAnswer) {
        let instance = hello.instance_id;
        let changed = state
            .mux
            .instance
            .as_ref()
            .is_some_and(|old| *old != instance);
        if changed {
            mux_lost(&mut state.mux);
        }
        state.mux.instance = Some(instance);
        state.mux.features = hello.features;
        if changed {
            self.mux_start(state);
        }
    }

    pub(crate) fn mux_effect(self: &Arc<Self>, effect: Effect) {
        match effect {
            Effect::Nothing => {}
            Effect::Release(channel) => self.mux_release(channel),
            Effect::AttachAfter(key, pause) => self.later(pause, move |shared, state| {
                if state.mux.views.wake(key) {
                    shared.mux_start(state);
                }
            }),
        }
    }

    /// A CLOSE from the phone lets the machine's end of the channel go; nothing answers it.
    pub(crate) fn mux_release(&self, channel: u32) {
        let close = Frame {
            channel,
            kind: Kind::Close,
            payload: &[],
        };
        if let Err(failure) = self.session().send_mux_ctrl(close.encode()) {
            debug!(%failure, channel, "a terminal channel was not let go");
        }
    }

    /// The machine is closed or revoked: every caller is told, every view fails, every workspace
    /// stops.
    pub(crate) fn mux_end(&self, state: &mut State, error: &ClientError) {
        state.mux.requests.fail(error);
        state.mux.views.end(error);
        state.mux.model.end();
    }
}

/// The machine holds nothing this phone set up: no request is answered, no channel open, no
/// subscription.
fn mux_lost(mux: &mut Mux) {
    mux.requests.fail(&ClientError::LinkReset);
    mux.instance = None;
    mux.epoch += 1;
    mux.views.lost();
    let views = !mux.views.is_empty();
    mux.model.lost(views);
}

/// A new view starts from the title and status the workspace knows for its terminal.
pub(super) fn describe_view(mux: &mut Mux, key: u64) {
    let Some(view) = mux.views.get_mut(key) else {
        return;
    };
    if let Some(terminal) = mux.model.terminal(view.terminal()) {
        view.describe(terminal);
    }
}

/// Hands each view of the terminals the title and status the workspace reports for it.
fn describe(mux: &mut Mux, terminals: &[String]) {
    for id in terminals {
        if let Some(terminal) = mux.model.terminal(id) {
            for view in mux.views.of_terminal(id) {
                view.describe(terminal);
            }
        }
    }
}

fn unsent(sent: Result<u64, ClientError>) -> Result<u64, SendFailure> {
    sent.map_err(|error| match error {
        ClientError::NotSent { failure } => failure,
        other => unreachable!("the client's own mux requests are bounded: {other}"),
    })
}
