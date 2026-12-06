//! A Rex server on a private Unix socket, speaking as much of `rex.control.v1` and
//! `rex.data.terminal.v1`/`rex.data.bytes.v1` as the connector uses, with every request kept so a
//! test can say what was, and was not, asked.

mod control;
mod data;
pub mod world;

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use broski_mux::{MuxHub, RexDiscovery};
use broski_mux_proto::ProviderState;
use serde_json::{json, Value};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::WebSocketStream;

use world::World;

pub struct FakeRex {
    pub socket: PathBuf,
    world: Arc<Mutex<World>>,
    accept: JoinHandle<()>,
    _dir: tempfile::TempDir,
}

impl Drop for FakeRex {
    fn drop(&mut self) {
        self.accept.abort();
    }
}

impl FakeRex {
    /// A server with one session (`session:s1`), one window (`window:w1`) and one terminal
    /// (`block:b1`).
    pub async fn start() -> FakeRex {
        let dir = tempfile::tempdir().expect("a private folder");
        let socket = dir.path().join("server.sock");
        let listener = UnixListener::bind(&socket).expect("the socket");
        let world = Arc::new(Mutex::new(World::new()));
        let accept = tokio::spawn(accept(listener, Arc::clone(&world)));
        FakeRex {
            socket,
            world,
            accept,
            _dir: dir,
        }
    }

    pub fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().expect("world")
    }

    /// Every request with this method, in arrival order.
    pub fn calls(&self, method: &str) -> Vec<Value> {
        let world = self.world();
        world
            .calls
            .iter()
            .filter(|(name, _)| name == method)
            .map(|(_, payload)| payload.clone())
            .collect()
    }

    pub fn methods(&self) -> Vec<String> {
        self.world()
            .calls
            .iter()
            .map(|(name, _)| name.clone())
            .collect()
    }

    /// The terminal program prints `bytes`.
    pub fn output(&self, block: &str, bytes: &[u8]) {
        self.world().output(block, bytes);
    }

    pub fn block_event(&self, block: &str, name: &str, payload: Value) {
        let event = json!({"block_id": block, "creator_name": "com.superlogical.terminal",
            "name": name, "payload": payload});
        self.world()
            .session_event("session:s1", "block_event", event);
    }

    /// Drops the block's data connection without a close frame: the stream waits for a resume.
    pub fn drop_stream(&self, block: &str) {
        self.world().end_stream(block, None);
    }

    pub fn close_stream(&self, block: &str, code: u16) {
        self.world().end_stream(block, Some(code));
    }

    /// Drops every control connection without a close frame.
    pub fn drop_control(&self) {
        let mut world = self.world();
        for (_, conn) in std::mem::take(&mut world.controls) {
            conn.kill.notify_one();
        }
    }

    /// A hub whose one source is Rex at this socket, once Rex is connected.
    pub async fn hub(&self) -> (MuxHub, RexDiscovery) {
        let rex = RexDiscovery::at(Some(self.socket.clone()));
        let settings = Box::new(super::MemorySettings::default());
        let hub = MuxHub::start(
            settings,
            super::unused_uploads(),
            vec![Box::new(rex.clone())],
            super::home(),
        )
        .await;
        let deadline = tokio::time::Instant::now() + super::WAIT;
        while !hub
            .providers()
            .iter()
            .any(|p| p.state == ProviderState::Connected)
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "Rex never connected"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        (hub, rex)
    }

    pub async fn until(&self, what: &str, test: impl Fn(&World) -> bool) {
        let deadline = tokio::time::Instant::now() + super::WAIT;
        while !test(&self.world()) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the fake never saw: {what}"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }
}

async fn accept(listener: UnixListener, world: Arc<Mutex<World>>) {
    while let Ok((stream, _)) = listener.accept().await {
        let world = Arc::clone(&world);
        tokio::spawn(async move {
            let Some((path, protocol, socket)) = upgrade(stream).await else {
                return;
            };
            match path.as_str() {
                "/api/control" => control::serve(socket, world).await,
                "/api/data" => data::serve(socket, world, &protocol).await,
                _ => {}
            }
        });
    }
}

/// The upgrade with the path asked for and the subprotocol, echoed as Rex does.
#[expect(
    clippy::result_large_err,
    reason = "the upgrade callback signature is fixed by tungstenite"
)]
async fn upgrade(stream: UnixStream) -> Option<(String, String, WebSocketStream<UnixStream>)> {
    let asked = Arc::new(Mutex::new((String::new(), String::new())));
    let seen = Arc::clone(&asked);
    let socket = tokio_tungstenite::accept_hdr_async(
        stream,
        move |request: &Request, mut response: Response| {
            let protocol = request
                .headers()
                .get("sec-websocket-protocol")
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            if let Ok(value) = HeaderValue::from_str(&protocol) {
                response
                    .headers_mut()
                    .insert("sec-websocket-protocol", value);
            }
            *seen.lock().expect("asked") = (request.uri().path().to_owned(), protocol);
            Ok(response)
        },
    )
    .await
    .ok()?;
    let (path, protocol) = asked.lock().expect("asked").clone();
    Some((path, protocol, socket))
}
