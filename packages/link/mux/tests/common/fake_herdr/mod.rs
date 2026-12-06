//! A herdr-core the tests script, on a real Unix socket laid out as herdr-core lays out a session
//! (`<state>/default/default.sock`): the plain-mode `hello`, then frames; streams credited as
//! herdr-core credits them (256 KiB at first, the backlog of a viewer 4 MiB behind replaced by a
//! repaint); every paint opening as herdr-core's do; and everything the client sends kept for the
//! test to read.

mod serve;

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use broski_mux::{Always, HerdrCore, MuxHub};
use broski_mux_proto::ProviderState;
use serde_json::{json, Value};
use tokio::net::UnixListener;
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;
use tokio::time::{timeout, Instant};

use super::{state_until, MemorySettings, WAIT};
use serve::{accept, encode};

pub const DATA: u8 = 0;
pub const CREDIT: u8 = 1;
pub const CLOSE: u8 = 2;
pub const RESIZE: u8 = 3;
pub const FOCUS: u8 = 4;
pub const FACTS: u8 = 5;
pub const AUTOMATIC_INPUT: u8 = 6;
pub const SIZE_CONTROL: u8 = 7;
const WINDOW: usize = 256 * 1024;
const MAX_PENDING: usize = 4 << 20;
const CHUNK: usize = 16 * 1024;
/// How every paint of herdr-core's opens: CAN, then a soft reset.
pub const PAINT: &[u8] = b"\x18\x1b[!p";
pub const REPAINT: &[u8] = b"\x18\x1b[!prepainted";

pub struct FakeCore {
    pub state: tempfile::TempDir,
    pub socket: PathBuf,
    fake: Arc<Mutex<Fake>>,
    changed: Arc<Notify>,
    accepting: JoinHandle<()>,
}

/// What the fake answers with, and what it was sent.
pub struct Fake {
    pub hello: Value,
    pub terminals: Vec<Value>,
    pub document: Value,
    /// Canned answers by method: `{"result": …}` or `{"error": …}`; `{}` when none.
    pub answers: HashMap<String, Value>,
    /// `terminal.send` goes unanswered until it is cancelled.
    pub hold_sends: bool,
    /// Event lines go out in DATA frames of at most this many bytes.
    pub event_chunk: usize,
    pub calls: Vec<(String, Value)>,
    /// Frames the client sent on channels other than 0: channel, kind, payload.
    pub frames: Vec<(u32, u8, Vec<u8>)>,
    pub connections: usize,
    conns: Vec<Conn>,
}

struct Conn {
    out: mpsc::UnboundedSender<Vec<u8>>,
    next_channel: u32,
    events: Option<u32>,
    streams: HashMap<u32, Stream>,
    held: Vec<u64>,
    task: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct Stream {
    credit: usize,
    pending: VecDeque<u8>,
    sent: usize,
}

pub fn terminal(address: &str, cols: u16, rows: u16) -> Value {
    json!({
        "address": address, "labels": {}, "argv": ["/bin/zsh"], "cwd": "/Users/me",
        "state": "live", "created_ms": 1, "screen": "", "cols": cols, "rows": rows, "title": "",
    })
}

pub fn hello(features: &[&str]) -> Value {
    json!({
        "generation": 1, "version": "0.1.23", "framed": true, "core": {"id": "c", "name": "studio"},
        "methods": ["hello", "terminal.attach", "terminal.send", "terminal.read", "terminal.run",
            "terminal.kill", "terminal.rm", "terminal.put", "terminal.put_begin",
            "terminal.put_chunk", "terminal.put_finish", "terminal.put_abort", "terminal.interrupt",
            "doc.get", "events.subscribe"],
        "features": features,
    })
}

impl FakeCore {
    pub async fn start(hello: Value, terminals: Vec<Value>) -> FakeCore {
        let state = tempfile::tempdir().expect("a state dir");
        let session = state.path().join("default");
        std::fs::create_dir(&session).expect("the session dir");
        let socket = session.join("default.sock");
        let listener = UnixListener::bind(&socket).expect("the socket");
        let fake = Arc::new(Mutex::new(Fake {
            hello,
            terminals,
            document: Value::Null,
            answers: HashMap::new(),
            hold_sends: false,
            event_chunk: usize::MAX,
            calls: Vec::new(),
            frames: Vec::new(),
            connections: 0,
            conns: Vec::new(),
        }));
        let changed = Arc::new(Notify::new());
        let accepting = tokio::spawn(accept(listener, Arc::clone(&fake), Arc::clone(&changed)));
        FakeCore {
            state,
            socket,
            fake,
            changed,
            accepting,
        }
    }

    /// A hub whose one provider is this core.
    pub async fn hub(&self) -> MuxHub {
        let core = HerdrCore::new("default", self.socket.clone());
        let sources: Vec<Box<dyn broski_mux::Discovery>> = vec![Box::new(Always(Arc::new(core)))];
        MuxHub::start(
            Box::new(MemorySettings::default()),
            super::unused_uploads(),
            sources,
            super::home(),
        )
        .await
    }

    /// A hub whose one provider is this core, once it lists the core's terminals.
    pub async fn connected(&self) -> MuxHub {
        let hub = self.hub().await;
        state_until(&hub, "connected", |state| {
            state.providers[0].state == ProviderState::Connected && !state.terminals.is_empty()
        })
        .await;
        hub
    }

    pub fn answer(&self, method: &str, result: Value) {
        self.lock()
            .answers
            .insert(method.to_owned(), json!({"result": result}));
    }

    pub fn refuse(&self, method: &str, kind: &str) {
        let error = json!({"code": -32000, "message": kind, "data": {"kind": kind}});
        self.lock()
            .answers
            .insert(method.to_owned(), json!({"error": error}));
    }

    pub fn lock(&self) -> MutexGuard<'_, Fake> {
        self.fake.lock().expect("the fake")
    }

    /// Waits until `done` holds of what the fake has seen.
    pub async fn until<T>(&self, what: &str, done: impl Fn(&Fake) -> Option<T>) -> T {
        let deadline = Instant::now() + WAIT;
        loop {
            let changed = self.changed.notified();
            if let Some(found) = done(&self.lock()) {
                return found;
            }
            timeout(deadline.saturating_duration_since(Instant::now()), changed)
                .await
                .unwrap_or_else(|_| panic!("the fake never saw {what}"));
        }
    }

    /// Every call of `method` so far, oldest first.
    pub fn calls(&self, method: &str) -> Vec<Value> {
        let fake = self.lock();
        let called = fake.calls.iter().filter(|(called, _)| called == method);
        called.map(|(_, params)| params.clone()).collect()
    }

    pub async fn call(&self, method: &str) -> Value {
        self.until(method, |fake| {
            fake.calls
                .iter()
                .rev()
                .find(|(called, _)| called == method)
                .map(|(_, params)| params.clone())
        })
        .await
    }

    /// One event line to every subscriber.
    pub fn event(&self, line: Value) {
        let mut fake = self.lock();
        let bytes = format!("{line}\n").into_bytes();
        let chunk = fake.event_chunk;
        for conn in &mut fake.conns {
            if let Some(channel) = conn.events {
                let stream = conn.streams.get_mut(&channel).expect("events");
                stream.pending.extend(&bytes);
                conn.flush(channel, chunk);
            }
        }
    }

    /// Program output on a stream of the newest connection.
    pub fn output(&self, channel: u32, bytes: &[u8]) {
        let mut fake = self.lock();
        let conn = fake.conns.last_mut().expect("a connection");
        let stream = conn.streams.get_mut(&channel).expect("the stream");
        if stream.pending.len() + bytes.len() > MAX_PENDING {
            stream.pending.clear();
            stream.pending.extend(REPAINT);
        } else {
            stream.pending.extend(bytes);
        }
        conn.flush(channel, CHUNK);
    }

    /// Bytes of DATA the fake has put on a stream of the newest connection.
    pub fn sent(&self, channel: u32) -> usize {
        let fake = self.lock();
        let conn = fake.conns.last().expect("a connection");
        conn.streams.get(&channel).map_or(0, |stream| stream.sent)
    }

    pub fn frame(&self, channel: u32, kind: u8, payload: &[u8]) {
        let fake = self.lock();
        let conn = fake.conns.last().expect("a connection");
        let _ = conn.out.send(encode(channel, kind, payload));
    }

    /// Ends every connection, as a core that stops does; it still accepts new ones.
    pub fn drop_connections(&self) {
        for conn in self.lock().conns.drain(..) {
            conn.task.iter().for_each(JoinHandle::abort);
        }
    }

    /// Stops listening and removes the socket, as a core that is gone.
    pub fn stop(&self) {
        self.accepting.abort();
        self.drop_connections();
        let _ = std::fs::remove_file(&self.socket);
    }
}

impl Drop for FakeCore {
    fn drop(&mut self) {
        self.stop();
    }
}
