//! Requests to the machine's terminal hub and their answers, by the id the client gave each. Apart
//! from the bridge's: the hub answers on channel 0 of `STREAM_MUX_CTRL` with its own errors, and
//! keeps nothing of a link session that started over, so every request still out then is lost.

use std::collections::BTreeMap;

use broski_mux_proto::limits::{MAX_CONTROL_BYTES, MAX_IN_FLIGHT, REQUEST_DEADLINE};
use broski_mux_proto::{control_frame, Outcome, Reply, Request};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::sync::oneshot;
use tokio::time::Instant;

use crate::error::ClientError;
use crate::machine::state::{Shared, State};
use crate::requests::LINK_GRACE;
use crate::wait;

/// Who an answer goes to.
pub(crate) enum MuxWaiter {
    Caller(oneshot::Sender<Result<Value, ClientError>>),
    Hello,
    Subscribe,
    /// The view `key` attaching.
    Attach(u64),
    /// Nobody waits: the request's effect is all that matters (giving up an upload).
    Ignored,
}

#[derive(Default)]
pub(crate) struct MuxRequests {
    next: u64,
    pending: BTreeMap<u64, MuxWaiter>,
}

impl MuxRequests {
    fn callers(&self) -> usize {
        self.pending
            .values()
            .filter(|waiter| matches!(waiter, MuxWaiter::Caller(_)))
            .count()
    }

    pub(crate) fn answered(&mut self, id: u64) -> Option<MuxWaiter> {
        self.pending.remove(&id)
    }

    /// No answer still owed will come: callers are told `error`; the client's own requests are sent
    /// again by whatever needs them.
    pub(crate) fn fail(&mut self, error: &ClientError) {
        for waiter in std::mem::take(&mut self.pending).into_values() {
            if let MuxWaiter::Caller(sender) = waiter {
                let _ = sender.send(Err(error.clone()));
            }
        }
    }
}

/// The `{}` a request answers when it has nothing more to say.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Done {}

/// The answer's outcome as the client reports it.
pub(crate) fn outcome(reply: Reply) -> Result<Value, ClientError> {
    match reply.outcome {
        Outcome::Result(value) => Ok(value),
        Outcome::Error(error) => Err(error.into()),
    }
}

pub(crate) fn typed<T: DeserializeOwned>(value: Value) -> Result<T, ClientError> {
    serde_json::from_value(value).map_err(|error| {
        tracing::debug!(%error, "a terminal hub answer of another shape");
        ClientError::UnexpectedAnswer {
            answer: "message of another shape".to_owned(),
        }
    })
}

impl Shared {
    /// Sends one request to the terminal hub, its answer going to `waiter`. A request past what
    /// the hub takes is refused here, since sending it could not help.
    pub(crate) fn mux_send(
        &self,
        state: &mut State,
        method: &str,
        params: impl Serialize,
        waiter: MuxWaiter,
    ) -> Result<u64, ClientError> {
        if let Some(error) = &state.ended {
            return Err(error.clone());
        }
        let requests = &mut state.mux.requests;
        if matches!(waiter, MuxWaiter::Caller(_)) && requests.callers() >= MAX_IN_FLIGHT {
            return Err(ClientError::Overloaded);
        }
        let id = requests.next + 1;
        let json = Request {
            id,
            method: method.to_owned(),
            params: object(params),
        }
        .encode();
        if json.len() > MAX_CONTROL_BYTES {
            return Err(ClientError::InvalidRequest {
                detail: format!(
                    "the request takes {} bytes, more than the {MAX_CONTROL_BYTES} the Mac reads",
                    json.len()
                ),
            });
        }
        self.session()
            .send_mux_ctrl(control_frame(&json))
            .map_err(|failure| ClientError::NotSent { failure })?;
        requests.next = id;
        requests.pending.insert(id, waiter);
        Ok(id)
    }

    /// A caller's request, sent under the lock the caller holds, so what it names (a channel) is
    /// what the machine holds when the request reaches it; its answer is awaited after.
    pub(crate) fn mux_ask(
        &self,
        state: &mut State,
        method: &str,
        params: impl Serialize,
    ) -> Result<Asked<'_>, ClientError> {
        let deadline = Instant::now() + REQUEST_DEADLINE + LINK_GRACE;
        let (sender, receiver) = oneshot::channel();
        let id = self.mux_send(state, method, params, MuxWaiter::Caller(sender))?;
        Ok(Asked {
            shared: self,
            id,
            receiver,
            deadline,
        })
    }

    /// One request and the result of its answer.
    pub(crate) async fn mux_call<T: DeserializeOwned>(
        &self,
        method: &str,
        params: impl Serialize,
    ) -> Result<T, ClientError> {
        let asked = self.mux_ask(&mut self.lock(), method, params)?;
        asked.answer().await
    }

    pub(crate) async fn mux_do(
        &self,
        method: &str,
        params: impl Serialize,
    ) -> Result<(), ClientError> {
        let asked = self.mux_ask(&mut self.lock(), method, params)?;
        asked.done().await
    }
}

/// A caller's request out; dropping it before the answer stops waiting for one.
pub(crate) struct Asked<'a> {
    shared: &'a Shared,
    id: u64,
    receiver: oneshot::Receiver<Result<Value, ClientError>>,
    deadline: Instant,
}

impl Asked<'_> {
    /// The result of the answer, within the hub's deadline and the link's grace.
    pub(crate) async fn answer<T: DeserializeOwned>(mut self) -> Result<T, ClientError> {
        let runtime = self.shared.runtime().clone();
        match wait::within(&runtime, self.deadline, &mut self.receiver).await {
            None => Err(ClientError::Timeout),
            Some(Err(_)) => Err(ClientError::Closed),
            Some(Ok(result)) => typed(result?),
        }
    }

    pub(crate) async fn done(self) -> Result<(), ClientError> {
        self.answer::<Done>().await.map(|Done {}| ())
    }
}

impl Drop for Asked<'_> {
    fn drop(&mut self) {
        self.shared.lock().mux.requests.answered(self.id);
    }
}

fn object(params: impl Serialize) -> Map<String, Value> {
    match serde_json::to_value(params) {
        Ok(Value::Object(params)) => params,
        _ => unreachable!("the params of every mux request are a struct"),
    }
}
