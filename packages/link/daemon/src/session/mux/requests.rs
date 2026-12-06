//! Every control request is answered exactly once: at once when the pump holds the answer, else by
//! a task bounded by `REQUEST_DEADLINE`, whose answer comes back through the pump even when it
//! panics. The task is the session's, and goes with it, unless the request is a change the person
//! asked of the Mac: that runs among the daemon's `Operations` to its end, and only its answer
//! goes with the session.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use broski_mux::{
    AttachRequest, Attachment, CreateRequest, MuxHub, SendOutcome, SendRequest, Upload,
};
use broski_mux_proto::limits::{MAX_IN_FLIGHT, REQUEST_DEADLINE};
use broski_mux_proto::{
    control_frame, AttachParams, ChannelParams, ClaimParams, CloseParams, ControlError,
    CreateAnswer, CreateParams, ErrorKind, HandoffParams, HelloParams, Outcome, ProviderSetParams,
    ReadAnswer, ReadParams, Reply, ReplyError, Request, Resize, SendParams, SubscribeParams,
    TerminalParams, UploadParams,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::task::{Id, JoinError};
use tracing::debug;

use super::operations::Slot;
use super::{handoff, MuxPump};

/// A request whose answer a task is working out.
pub(super) struct Asked {
    id: u64,
    /// What the request holds while it works, let go when it fails.
    held: Option<Held>,
    _slot: Arc<Slot>,
}

#[derive(Clone, Copy)]
pub(super) enum Held {
    /// The channel an attach holds.
    Channel(u32),
    /// The upload a begin opens.
    Upload(u32),
}

pub(in crate::session) type Work = Result<Answer, ReplyError>;

pub(in crate::session) enum Answer {
    Value(Value),
    Attached(u32, Attachment),
    /// Upload `id` opened where the hub sends it.
    Uploading(u32, Box<dyn Upload>),
}

pub(super) type Job = Pin<Box<dyn Future<Output = Result<Value, ReplyError>> + Send>>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NoParams {}

impl MuxPump {
    /// A request that names its id is answered, however malformed, deep or large it is; one
    /// past its bound is `invalid` rather than `capacity`, since sending it again cannot help.
    pub(super) fn control(&mut self, payload: &[u8]) -> Option<Vec<u8>> {
        let reply = match Request::decode(payload) {
            Ok(request) => self.answer(request)?,
            Err(error) => {
                let Some(id) = error.id() else {
                    debug!(%error, "mux control message dropped");
                    return None;
                };
                debug!(id, %error, "mux request refused");
                let message = match error {
                    ControlError::TooLarge { .. } => error.to_string(),
                    // serde's detail can quote the request back, at any length.
                    ControlError::Malformed { .. } => {
                        "the request is not {id, method, params}".to_owned()
                    }
                };
                Reply::error(id, ErrorKind::Invalid, message)
            }
        };
        Some(control_frame(&reply.encode()))
    }

    pub(super) fn answered(&mut self, joined: Result<(Id, Work), JoinError>) -> Option<Reply> {
        let (task, work) = match joined {
            Ok(done) => done,
            Err(error) => {
                debug!(%error, "a mux request failed");
                (error.id(), Err(failed()))
            }
        };
        let asked = self.asked.remove(&task)?;
        let outcome = match work {
            Ok(Answer::Value(value)) => Ok(value),
            Ok(Answer::Attached(channel, attachment)) => {
                Ok(json(&self.channels.fill(channel, attachment)))
            }
            Ok(Answer::Uploading(upload, opened)) => self.opened(upload, opened),
            Err(error) => {
                self.let_go(asked.held);
                Err(error)
            }
        };
        Some(reply(asked.id, outcome))
    }

    /// The answer now, or `None` when a task will give it.
    fn answer(&mut self, request: Request) -> Option<Reply> {
        let Request { id, method, params } = request;
        let outcome = match method.as_str() {
            "mux.hello" => parse::<HelloParams>(params).map(|_| json(&self.hello())),
            "mux.subscribe" => {
                parse::<SubscribeParams>(params).map(|params| self.subscribe(params))
            }
            "mux.detach" => parse::<ChannelParams>(params)
                .and_then(|params| self.channels.detach(params.channel))
                .map(|()| empty()),
            "mux.claim" => parse::<ClaimParams>(params)
                .and_then(|params| self.channels.claim(params.channel, params.take))
                .map(|()| empty()),
            "mux.attach" => return self.attach(id, params),
            "mux.upload_begin" => return self.upload_begin(id, params),
            "mux.upload_finish" => return self.upload_finish(id, params),
            "mux.upload_abort" => parse::<UploadParams>(params)
                .and_then(|params| self.uploads.abort(params.upload))
                .map(|()| empty()),
            method => match self.job(method, params) {
                Ok(job) => {
                    return self.spawn(
                        id,
                        method,
                        None,
                        async move { job.await.map(Answer::Value) },
                    )
                }
                Err(error) => Err(error),
            },
        };
        Some(reply(id, outcome))
    }

    fn subscribe(&mut self, params: SubscribeParams) -> Value {
        let (state, subscription) = match params.previews {
            true => self.hub.subscribe_previews(),
            false => self.hub.subscribe(),
        };
        self.subscription = Some(subscription);
        json(&state)
    }

    fn attach(&mut self, id: u64, params: Map<String, Value>) -> Option<Reply> {
        let params = match parse::<AttachParams>(params) {
            Ok(params) => params,
            Err(error) => return Some(reply(id, Err(error))),
        };
        let channel = match self.channels.reserve(params.terminal.clone(), params.mode) {
            Ok(channel) => channel,
            Err(error) => return Some(reply(id, Err(error))),
        };
        let request = AttachRequest {
            mode: params.mode,
            size: Resize {
                cols: params.cols,
                rows: params.rows,
                cell_w_px: params.cell_w,
                cell_h_px: params.cell_h,
            },
            facts: params
                .facts
                .map(|facts| Value::Object(facts).to_string().into_bytes()),
        };
        let hub = self.hub.clone();
        self.spawn(id, "mux.attach", Some(Held::Channel(channel)), async move {
            let attachment = hub.attach(&params.terminal, request).await?;
            Ok(Answer::Attached(channel, attachment))
        })
    }

    /// The work of a request the hub answers in its own time; `Err` answers it at once.
    fn job(&self, method: &str, params: Map<String, Value>) -> Result<Job, ReplyError> {
        let hub = self.hub.clone();
        match method {
            "mux.provider_set" => job(params, move |params: ProviderSetParams| async move {
                hub.set_enabled(&params.provider, params.enabled)
                    .map(|()| empty())
            }),
            "mux.rescan" => job(params, move |_: NoParams| async move {
                hub.rescan().await;
                Ok(empty())
            }),
            "mux.create" => job(params, move |params: CreateParams| create(hub, params)),
            "mux.clipboard_set" => self.clipboard_set(params),
            "mux.handoff" => {
                let feed = self.feed.clone();
                job(params, move |params: HandoffParams| async move {
                    Ok(json(&handoff::handoff(feed, hub, params).await?))
                })
            }
            method => terminal_job(hub, method, params),
        }
    }

    /// The device's `MAX_IN_FLIGHT` counts every request whose work runs or whose answer is owed,
    /// in all its sessions, so a reconnect loop cannot pile changes up on the Mac.
    pub(super) fn spawn(
        &mut self,
        id: u64,
        method: &str,
        held: Option<Held>,
        work: impl Future<Output = Work> + Send + 'static,
    ) -> Option<Reply> {
        let Some(slot) = self.operations.admit(&self.device) else {
            self.let_go(held);
            let busy = ReplyError::new(
                ErrorKind::Capacity,
                format!("{MAX_IN_FLIGHT} requests are in flight"),
            );
            return Some(reply(id, Err(busy)));
        };
        let work = bounded(work);
        let task = if changes_the_mac(method) {
            let change = self
                .operations
                .run(method.to_owned(), Arc::clone(&slot), work);
            self.requests
                .spawn(async move { change.await.unwrap_or_else(|_| Err(failed())) })
        } else {
            self.requests.spawn(work)
        };
        self.asked.insert(
            task.id(),
            Asked {
                id,
                held,
                _slot: slot,
            },
        );
        None
    }

    /// What a request held, given back when it failed.
    fn let_go(&mut self, held: Option<Held>) {
        match held {
            Some(Held::Channel(channel)) => self.channels.release(channel),
            Some(Held::Upload(upload)) => self.uploads.release(upload),
            None => {}
        }
    }
}

/// Whether a request's work is a change the person asked of the Mac, which runs to its end even
/// when the session that asked is gone. What only reads, or makes what only the session uses (an
/// attach's channel, an upload's open file), goes with the session; any other request with work
/// is a change.
fn changes_the_mac(method: &str) -> bool {
    !matches!(
        method,
        "mux.read" | "mux.rescan" | "mux.attach" | "mux.upload_begin"
    )
}

async fn bounded(work: impl Future<Output = Work>) -> Work {
    tokio::time::timeout(REQUEST_DEADLINE, work)
        .await
        .unwrap_or_else(|_| {
            Err(ReplyError::new(
                ErrorKind::ProviderOffline,
                "the provider did not answer in time",
            ))
        })
}

/// The answer of a task that ended without one: it panicked, or the daemon is shutting down.
fn failed() -> ReplyError {
    ReplyError::new(
        ErrorKind::ProviderOffline,
        "the provider failed while answering",
    )
}

pub(super) fn job<P, F, Fut>(params: Map<String, Value>, run: F) -> Result<Job, ReplyError>
where
    P: DeserializeOwned,
    F: FnOnce(P) -> Fut,
    Fut: Future<Output = Result<Value, ReplyError>> + Send + 'static,
{
    Ok(Box::pin(run(parse(params)?)))
}

/// The work of a request about one terminal.
fn terminal_job(hub: MuxHub, method: &str, params: Map<String, Value>) -> Result<Job, ReplyError> {
    match method {
        "mux.send" => job(params, move |params: SendParams| async move {
            let request = SendRequest {
                text: params.text,
                submit: params.submit,
                gate: params.gate,
            };
            sent(hub.send(&params.terminal, request).await?)
        }),
        "mux.interrupt" => job(params, move |params: TerminalParams| async move {
            hub.interrupt(&params.terminal).await.map(|()| empty())
        }),
        "mux.read" => job(params, move |params: ReadParams| async move {
            let text = hub.read_screen(&params.terminal, params.lines).await?;
            Ok(json(&ReadAnswer { text }))
        }),
        "mux.close" => job(params, move |params: CloseParams| async move {
            hub.close(&params.terminal, params.undo_secs)
                .await
                .map(|()| empty())
        }),
        "mux.undo_close" => job(params, move |params: TerminalParams| async move {
            hub.undo_close(&params.terminal).await.map(|()| empty())
        }),
        _ => Err(ReplyError::new(
            ErrorKind::Unsupported,
            "this Mac does not offer that method",
        )),
    }
}

async fn create(hub: MuxHub, params: CreateParams) -> Result<Value, ReplyError> {
    if let Some(why) = params.out_of_bounds() {
        return Err(ReplyError::new(ErrorKind::Invalid, why));
    }
    let CreateParams {
        provider,
        cwd,
        argv,
        group,
    } = params;
    let request = CreateRequest {
        cwd: cwd.unwrap_or_default(),
        argv,
        group,
    };
    let terminal = hub.create(provider.as_deref(), request).await?;
    Ok(json(&CreateAnswer { terminal }))
}

pub(super) fn parse<P: DeserializeOwned>(params: Map<String, Value>) -> Result<P, ReplyError> {
    serde_json::from_value(Value::Object(params))
        .map_err(|error| ReplyError::new(ErrorKind::Invalid, format!("params: {error}")))
}

/// A refused send is an error of its own kind, so the phone can tell why.
fn sent(outcome: SendOutcome) -> Result<Value, ReplyError> {
    let (kind, message) = match outcome {
        SendOutcome::Sent => return Ok(empty()),
        SendOutcome::HumanTyping => (ErrorKind::HumanTyping, "someone is typing in the terminal"),
        SendOutcome::Busy => (ErrorKind::AgentBusy, "the agent is working"),
        SendOutcome::Blocked => (
            ErrorKind::AgentBlocked,
            "the agent is waiting for an answer",
        ),
        SendOutcome::Unsupported => (ErrorKind::Unsupported, "the terminal cannot keep that gate"),
    };
    Err(ReplyError::new(kind, message))
}

pub(super) fn reply(id: u64, outcome: Result<Value, ReplyError>) -> Reply {
    Reply {
        id,
        outcome: match outcome {
            Ok(value) => Outcome::Result(value),
            Err(error) => Outcome::Error(error),
        },
    }
}

pub(super) fn empty() -> Value {
    Value::Object(Map::new())
}

pub(super) fn json<T: Serialize>(answer: &T) -> Value {
    serde_json::to_value(answer).expect("a mux answer is plain data and always serializes")
}
