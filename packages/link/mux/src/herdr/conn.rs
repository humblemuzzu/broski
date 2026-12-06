//! One framed connection to herdr-core: a writer task fed by a queue, a reader task that routes
//! every frame, and JSON-RPC calls on channel 0 matched to their answers by id. Replies come in
//! any order; a channel an answer opens (an attach, the event stream) is routed before the next
//! frame is read, so none of its frames can arrive unrouted. A terminal's output on an attach is
//! the only sign herdr-core gives that it printed, so it is told to the hub as `Printed`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use broski_mux_proto::{ErrorKind, ReplyError};
use serde_json::Value;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tracing::debug;

use super::rpc::{answer_of, cancel, channel_of, request, Answer, CallError};
use super::stream::Stream;
use super::wire::{self, Frame};
use crate::report::Printed;

/// How long a call waits for its answer: under the daemon's 15 s for the phone's request.
pub(super) const CALL_DEADLINE: Duration = Duration::from_secs(10);
/// Bytes waiting for the writer past which typing is refused: herdr-core stopped reading.
const MAX_QUEUED: usize = 4 << 20;

/// Where the frames of a channel go.
pub(super) enum Route {
    /// The event subscription's bytes, to the session that splits them into lines.
    Events(mpsc::UnboundedSender<Vec<u8>>),
    Stream(Arc<Stream>),
    /// Detached by us: its frames are dropped until herdr-core's empty CLOSE confirms it.
    Leaving,
}

enum Call {
    Waiting {
        answer: oneshot::Sender<Answer>,
        opens: Option<Route>,
    },
    /// Its caller gave up: a channel its answer opens is closed at once, since nobody reads it.
    Abandoned { opens: bool },
}

#[derive(Default)]
struct Routes {
    closed: bool,
    calls: HashMap<u64, Call>,
    channels: HashMap<u32, Route>,
}

#[derive(Clone)]
struct Outbox {
    frames: mpsc::UnboundedSender<Vec<u8>>,
    queued: Arc<AtomicUsize>,
}

pub(super) struct Conn {
    outbox: Outbox,
    routes: Arc<Mutex<Routes>>,
    next_id: AtomicU64,
    tasks: [JoinHandle<()>; 2],
}

/// A call on its way. Dropped before its answer, it is abandoned: herdr-core is asked to cancel it
/// (it gives up a send still waiting for the person; anything else runs on).
pub(super) struct Asked {
    conn: Arc<Conn>,
    id: u64,
    reply: oneshot::Receiver<Answer>,
    answered: bool,
}

impl Conn {
    /// Takes over a connection already in framed mode.
    pub(super) fn start(
        reader: BufReader<OwnedReadHalf>,
        writer: OwnedWriteHalf,
        printed: Printed,
    ) -> Arc<Conn> {
        let (frames, queue) = mpsc::unbounded_channel();
        let outbox = Outbox {
            frames,
            queued: Arc::new(AtomicUsize::new(0)),
        };
        let routes = Arc::new(Mutex::new(Routes::default()));
        let writing = tokio::spawn(write(writer, queue, Arc::clone(&outbox.queued)));
        let reading = tokio::spawn(read(reader, Arc::clone(&routes), outbox.clone(), printed));
        Arc::new(Conn {
            outbox,
            routes,
            next_id: AtomicU64::new(1),
            tasks: [writing, reading],
        })
    }

    pub(super) fn ask(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        opens: Option<Route>,
    ) -> Asked {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (answer, reply) = oneshot::channel();
        let mut routes = self.lock();
        if routes.closed {
            drop(routes);
            let _ = answer.send(Err(CallError::Lost));
        } else {
            routes.calls.insert(id, Call::Waiting { answer, opens });
            drop(routes);
            self.outbox.push(request(id, method, &params));
        }
        Asked {
            conn: Arc::clone(self),
            id,
            reply,
            answered: false,
        }
    }

    pub(super) async fn call(self: &Arc<Self>, method: &str, params: Value) -> Answer {
        self.ask(method, params, None).answer(CALL_DEADLINE).await
    }

    /// A frame that is not typing (credit, resize, focus): false once the connection is gone.
    pub(super) fn send(&self, channel: u32, kind: u8, payload: &[u8]) -> bool {
        self.outbox.push(wire::encode(channel, kind, payload))
    }

    /// Typing and what the emulator says, refused while herdr-core is not reading.
    pub(super) fn send_input(
        &self,
        channel: u32,
        kind: u8,
        payload: &[u8],
    ) -> Result<(), ReplyError> {
        if self.outbox.queued.load(Ordering::Relaxed) > MAX_QUEUED {
            return Err(ReplyError::new(
                ErrorKind::Capacity,
                "herdr-core is not reading what was typed",
            ));
        }
        if self.send(channel, kind, payload) {
            Ok(())
        } else {
            Err(CallError::Lost.reply())
        }
    }

    /// Detaches a channel: an empty CLOSE, then its frames dropped until herdr-core confirms.
    pub(super) fn leave(&self, channel: u32) {
        self.lock().leave(channel, &self.outbox);
    }

    /// The streams attached to `terminal` on this connection.
    pub(super) fn streams_of(&self, terminal: &str) -> Vec<Arc<Stream>> {
        let routes = self.lock();
        let streams = routes.channels.values().filter_map(|route| match route {
            Route::Stream(stream) if stream.terminal() == terminal => Some(Arc::clone(stream)),
            _ => None,
        });
        streams.collect()
    }

    /// Ends the connection: herdr-core detaches every viewer of ours, each stream is told its
    /// provider is gone, and every call waiting fails.
    pub(super) fn shutdown(&self) {
        self.tasks.iter().for_each(JoinHandle::abort);
        self.lock().close();
    }

    fn lock(&self) -> MutexGuard<'_, Routes> {
        lock(&self.routes)
    }

    fn abandon(&self, id: u64, reply: &mut oneshot::Receiver<Answer>) {
        let mut routes = self.lock();
        match routes.calls.remove(&id) {
            Some(Call::Waiting { opens, .. }) => {
                let opens = opens.is_some();
                routes.calls.insert(id, Call::Abandoned { opens });
                drop(routes);
                self.outbox.push(cancel(id));
            }
            Some(abandoned @ Call::Abandoned { .. }) => {
                routes.calls.insert(id, abandoned);
            }
            None => {
                // Answered as its caller left: a channel the answer opened has nobody to read it.
                if let Ok(Ok(result)) = reply.try_recv() {
                    if let Some(channel) = channel_of(&result) {
                        routes.leave(channel, &self.outbox);
                    }
                }
            }
        }
    }
}

impl Drop for Conn {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl Asked {
    pub(super) fn cancel(&self) {
        self.conn.outbox.push(cancel(self.id));
    }

    /// The answer, waited for at most `wait`; after a timeout it can be waited for again.
    pub(super) async fn answer(&mut self, wait: Duration) -> Answer {
        let answer = match tokio::time::timeout(wait, &mut self.reply).await {
            Ok(answer) => answer.unwrap_or(Err(CallError::Lost)),
            Err(_) => return Err(CallError::Timeout),
        };
        self.answered = true;
        answer
    }
}

impl Drop for Asked {
    fn drop(&mut self) {
        if !self.answered {
            self.conn.abandon(self.id, &mut self.reply);
        }
    }
}

impl Outbox {
    fn push(&self, frame: Vec<u8>) -> bool {
        let len = frame.len();
        self.queued.fetch_add(len, Ordering::Relaxed);
        if self.frames.send(frame).is_err() {
            self.queued.fetch_sub(len, Ordering::Relaxed);
            return false;
        }
        true
    }
}

impl Routes {
    fn answer(&mut self, payload: &[u8], outbox: &Outbox) {
        let Ok(message) = serde_json::from_slice::<Value>(payload) else {
            return;
        };
        let Some(call) = message
            .get("id")
            .and_then(Value::as_u64)
            .and_then(|id| self.calls.remove(&id))
        else {
            return;
        };
        let answer = answer_of(message);
        let channel = answer.as_ref().ok().and_then(channel_of);
        match (call, channel) {
            (
                Call::Waiting {
                    answer: to,
                    opens: Some(route),
                },
                Some(channel),
            ) => {
                if let (Route::Stream(stream), Ok(result)) = (&route, &answer) {
                    stream.opened(channel, result);
                }
                self.channels.insert(channel, route);
                let _ = to.send(answer);
            }
            (Call::Waiting { answer: to, .. }, _) => {
                let _ = to.send(answer);
            }
            (Call::Abandoned { opens: true }, Some(channel)) => self.leave(channel, outbox),
            (Call::Abandoned { .. }, _) => {}
        }
    }

    fn route(&mut self, frame: Frame, printed: &Printed) {
        let Some(route) = self.channels.get(&frame.channel) else {
            return;
        };
        let ends = match route {
            Route::Events(lines) => {
                frame.kind == wire::CLOSE
                    || (frame.kind == wire::DATA && lines.send(frame.payload).is_err())
            }
            Route::Stream(stream) => {
                if frame.kind == wire::DATA {
                    printed.mark(stream.terminal());
                }
                stream.receive(frame.kind, &frame.payload)
            }
            Route::Leaving => frame.kind == wire::CLOSE,
        };
        if ends {
            self.channels.remove(&frame.channel);
        }
    }

    fn leave(&mut self, channel: u32, outbox: &Outbox) {
        if self.closed || matches!(self.channels.get(&channel), Some(Route::Leaving)) {
            return;
        }
        self.channels.insert(channel, Route::Leaving);
        outbox.push(wire::encode(channel, wire::CLOSE, &[]));
    }

    fn close(&mut self) {
        if std::mem::replace(&mut self.closed, true) {
            return;
        }
        for (_, call) in self.calls.drain() {
            if let Call::Waiting { answer, .. } = call {
                let _ = answer.send(Err(CallError::Lost));
            }
        }
        for (_, route) in self.channels.drain() {
            if let Route::Stream(stream) = route {
                stream.lost();
            }
        }
    }
}

async fn write(
    mut writer: OwnedWriteHalf,
    mut queue: mpsc::UnboundedReceiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
) {
    while let Some(frame) = queue.recv().await {
        let written = writer.write_all(&frame).await;
        queued.fetch_sub(frame.len(), Ordering::Relaxed);
        if let Err(error) = written {
            debug!(%error, "herdr-core stopped taking frames");
            return;
        }
    }
}

async fn read(
    mut reader: BufReader<OwnedReadHalf>,
    routes: Arc<Mutex<Routes>>,
    outbox: Outbox,
    printed: Printed,
) {
    loop {
        match wire::read_frame(&mut reader).await {
            Ok(Some(frame)) if frame.channel == 0 => {
                if frame.kind == wire::DATA {
                    lock(&routes).answer(&frame.payload, &outbox);
                }
            }
            Ok(Some(frame)) => lock(&routes).route(frame, &printed),
            Ok(None) => break,
            Err(error) => {
                debug!(%error, "herdr-core's connection broke");
                break;
            }
        }
    }
    lock(&routes).close();
}

fn lock(routes: &Mutex<Routes>) -> MutexGuard<'_, Routes> {
    routes.lock().unwrap_or_else(PoisonError::into_inner)
}
