//! A bare Rex control client for the live test: it makes and destroys the test's own session, and
//! reads what the connector must leave alone, with every session event it hears kept.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::SEC_WEBSOCKET_PROTOCOL;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;

pub struct RawRex {
    outbox: mpsc::UnboundedSender<Message>,
    pending: Pending,
    events: Arc<Mutex<Vec<Value>>>,
    next: AtomicU64,
}

type Sink = SplitSink<WebSocketStream<UnixStream>, Message>;
type Source = SplitStream<WebSocketStream<UnixStream>>;

fn write(mut sink: Sink) -> mpsc::UnboundedSender<Message> {
    let (outbox, mut outgoing) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(message) = outgoing.recv().await {
            if sink.send(message).await.is_err() {
                return;
            }
        }
        let _ = sink.close().await;
    });
    outbox
}

async fn read(mut stream: Source, answers: Pending, heard: Arc<Mutex<Vec<Value>>>) {
    while let Some(Ok(Message::Text(text))) = stream.next().await {
        let message: Value = serde_json::from_str(&text).expect("JSON");
        match message["type"].as_str() {
            Some("response") => {
                let id = message["id"].as_str().unwrap_or_default().to_owned();
                if let Some(waiter) = answers.lock().expect("pending").remove(&id) {
                    let _ = waiter.send(message);
                }
            }
            Some("event") => heard.lock().expect("events").push(message),
            _ => {}
        }
    }
}

impl RawRex {
    pub async fn connect(socket: &Path) -> RawRex {
        let mut request = "ws://localhost/api/control"
            .into_client_request()
            .expect("a request");
        request.headers_mut().insert(
            SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static("rex.control.v1"),
        );
        let stream = UnixStream::connect(socket).await.expect("Rex's socket");
        let (mut socket, _) = tokio_tungstenite::client_async(request, stream)
            .await
            .expect("the upgrade");
        let hello = json!({"type": "hello", "api_revision": 24,
            "client": {"kind": "cli", "name": "broski-live-test", "version": "0"}});
        socket
            .send(Message::text(hello.to_string()))
            .await
            .expect("hello");
        let welcome = socket.next().await.expect("a welcome").expect("a message");
        assert!(welcome.to_text().expect("text").contains("welcome"));
        let (sink, stream) = socket.split();
        let pending = Pending::default();
        let events = Arc::new(Mutex::new(Vec::new()));
        tokio::spawn(read(stream, Arc::clone(&pending), Arc::clone(&events)));
        let rex = RawRex {
            outbox: write(sink),
            pending,
            events,
            next: AtomicU64::new(1),
        };
        rex.call(
            "session.bootstrap",
            json!({"event_scope": "session", "attach_session_ids": []}),
        )
        .await;
        rex
    }

    /// The method's result; a failure fails the test.
    pub async fn call(&self, method: &str, payload: Value) -> Value {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let (waiter, answered) = oneshot::channel();
        self.pending
            .lock()
            .expect("pending")
            .insert(id.clone(), waiter);
        let request = json!({"type": "request", "id": id, "method": method, "payload": payload});
        self.outbox
            .send(Message::text(request.to_string()))
            .expect("sent");
        let response = tokio::time::timeout(std::time::Duration::from_secs(10), answered)
            .await
            .expect("answered in time")
            .expect("an answer");
        assert!(
            response["error"].is_null(),
            "{method}: {}",
            response["error"]
        );
        response["payload"].clone()
    }

    /// The terminal's size, owner and the size each client last asked for.
    pub async fn terminal_size(&self, session: &str, block: &str) -> Value {
        let payload = json!({"session_id": session, "block_id": block, "args": {}});
        self.call("com.superlogical.terminal.size", payload).await
    }

    pub fn owner_changes(&self, block: &str) -> Vec<Value> {
        let events = self.events.lock().expect("events");
        events
            .iter()
            .map(|message| &message["payload"])
            .filter(|event| event["type"] == "session_event")
            .map(|event| &event["payload"]["event"])
            .filter(|inner| {
                inner["type"] == "block_owner_changed" && inner["payload"]["block_id"] == block
            })
            .cloned()
            .collect()
    }
}
