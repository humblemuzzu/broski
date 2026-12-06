//! Rex's control connection: one hello, then requests matched to their responses by id within a
//! deadline, and events handed on in the order they came. Dropping every handle sends a close
//! frame, so Rex ends the client at once instead of holding it a minute.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use broski_mux_proto::{ErrorKind, ReplyError};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tracing::debug;

use super::wire::{self, offline, Inbound, Response, Tagged, Welcome, CONTROL_SUBPROTOCOL};
use super::ws::{self, Socket};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
/// Rex sends at most its `max_message_bytes` (1 MiB on this server); anything past this is refused.
const MAX_INBOUND: usize = 4 * 1024 * 1024;

pub(super) struct Answer {
    pub seq: u64,
    pub payload: Value,
}

pub(super) struct Event {
    pub seq: u64,
    pub event: Tagged,
}

pub(super) struct Connected {
    pub control: Control,
    pub client_id: String,
    pub reconnect_token: String,
    pub resumed: bool,
    /// Ends when the connection does.
    pub events: mpsc::UnboundedReceiver<Event>,
}

type Waiter = oneshot::Sender<Result<Answer, ReplyError>>;

/// The requests waiting for an answer; `None` once the connection is over.
#[derive(Default)]
struct Pending(Mutex<Option<HashMap<u64, Waiter>>>);

impl Pending {
    fn insert(&self, id: u64, waiter: Waiter) -> bool {
        let mut map = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        map.as_mut().map(|map| map.insert(id, waiter)).is_some()
    }

    fn take(&self, id: u64) -> Option<Waiter> {
        let mut map = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        map.as_mut().and_then(|map| map.remove(&id))
    }

    fn close(&self) {
        let waiting = self.0.lock().unwrap_or_else(PoisonError::into_inner).take();
        for (_, waiter) in waiting.into_iter().flatten() {
            let _ = waiter.send(Err(offline("the connection to Rex closed")));
        }
    }
}

#[derive(Clone)]
pub(super) struct Control(Arc<Inner>);

struct Inner {
    outbox: mpsc::UnboundedSender<Message>,
    pending: Arc<Pending>,
    next_id: AtomicU64,
    max_message: usize,
}

pub(super) async fn connect(
    path: &Path,
    token: Option<&str>,
    within: Duration,
) -> Result<Connected, String> {
    tokio::time::timeout(within, open(path, token))
        .await
        .map_err(|_| "Rex did not answer the hello in time".to_owned())?
}

async fn open(path: &Path, token: Option<&str>) -> Result<Connected, String> {
    let mut socket = ws::dial(path, "/api/control", CONTROL_SUBPROTOCOL, MAX_INBOUND).await?;
    socket
        .send(Message::text(wire::hello(token)))
        .await
        .map_err(|error| format!("the hello was not sent: {error}"))?;
    let welcome = read_welcome(&mut socket).await?;
    if welcome.protocol != CONTROL_SUBPROTOCOL {
        return Err(format!("Rex speaks {}", welcome.protocol));
    }
    let client = welcome
        .client
        .ok_or("this Rex server cannot name or resume its clients")?;
    let (sink, stream) = socket.split();
    let (outbox, outbox_rx) = mpsc::unbounded_channel();
    let (events_tx, events) = mpsc::unbounded_channel();
    let pending = Arc::new(Pending(Mutex::new(Some(HashMap::new()))));
    tokio::spawn(write(sink, outbox_rx));
    tokio::spawn(read(stream, Arc::clone(&pending), events_tx));
    let control = Control(Arc::new(Inner {
        outbox,
        pending,
        next_id: AtomicU64::new(1),
        max_message: welcome.limits.max_message_bytes,
    }));
    Ok(Connected {
        control,
        client_id: client.id,
        reconnect_token: client.reconnect_token,
        resumed: client.resumed,
        events,
    })
}

async fn read_welcome(socket: &mut Socket) -> Result<Welcome, String> {
    loop {
        let message = socket
            .next()
            .await
            .ok_or("Rex closed the connection before its welcome")?
            .map_err(|error| format!("no welcome: {error}"))?;
        match message {
            Message::Text(text) => {
                return match serde_json::from_str(&text) {
                    Ok(Inbound::Welcome(welcome)) => Ok(welcome),
                    _ => Err("Rex's first message was not a welcome".to_owned()),
                }
            }
            Message::Close(frame) => {
                let reason = frame
                    .map(|frame| frame.reason.to_string())
                    .unwrap_or_default();
                return Err(format!("Rex refused the hello: {reason}"));
            }
            _ => {}
        }
    }
}

/// Tungstenite answers Rex's pings as the reading half reads, so this half only sends.
async fn write(mut sink: SplitSink<Socket, Message>, mut outbox: mpsc::UnboundedReceiver<Message>) {
    while let Some(message) = outbox.recv().await {
        if sink.send(message).await.is_err() {
            return;
        }
    }
    let _ = sink.close().await;
}

async fn read(
    mut stream: SplitStream<Socket>,
    pending: Arc<Pending>,
    events: mpsc::UnboundedSender<Event>,
) {
    while let Some(Ok(message)) = stream.next().await {
        let Message::Text(text) = message else {
            continue;
        };
        match serde_json::from_str(&text) {
            Ok(Inbound::Response(response)) => answer(&pending, response),
            Ok(Inbound::Event(message)) => {
                let _ = events.send(Event {
                    seq: message.seq,
                    event: message.payload,
                });
            }
            Ok(Inbound::Welcome(_) | Inbound::Unknown) => {}
            Err(error) => debug!(%error, "a message from Rex this client cannot read"),
        }
    }
    pending.close();
}

fn answer(pending: &Pending, response: Response) {
    let Some(waiter) = response.id.parse().ok().and_then(|id| pending.take(id)) else {
        return;
    };
    let answer = match response.error {
        Some(error) => Err(error.reply()),
        None => Ok(Answer {
            seq: response.seq,
            payload: response.payload,
        }),
    };
    let _ = waiter.send(answer);
}

impl Control {
    pub(super) async fn call(&self, method: &str, payload: Value) -> Result<Answer, ReplyError> {
        let id = self.0.next_id.fetch_add(1, Ordering::Relaxed);
        let request = serde_json::json!({
            "type": "request",
            "id": id.to_string(),
            "method": method,
            "payload": payload,
        })
        .to_string();
        if request.len() > self.0.max_message {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                format!(
                    "Rex takes at most {} bytes in one message",
                    self.0.max_message
                ),
            ));
        }
        let (waiter, answered) = oneshot::channel();
        if !self.0.pending.insert(id, waiter) || self.0.outbox.send(Message::text(request)).is_err()
        {
            self.0.pending.take(id);
            return Err(offline("the connection to Rex closed"));
        }
        match tokio::time::timeout(REQUEST_TIMEOUT, answered).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(offline("the connection to Rex closed")),
            Err(_) => {
                self.0.pending.take(id);
                Err(offline(format!("{method} was not answered in time")))
            }
        }
    }

    /// The answer's `seq` and its payload in `T`'s shape.
    pub(super) async fn call_as<T: DeserializeOwned>(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<(u64, T), ReplyError> {
        let answer = self.call(method, payload).await?;
        let value = serde_json::from_value(answer.payload).map_err(|error| {
            offline(format!(
                "{method} answered in a shape unknown here: {error}"
            ))
        })?;
        Ok((answer.seq, value))
    }

    pub(super) fn max_message(&self) -> usize {
        self.0.max_message
    }
}
