//! What the fake Rex holds: sessions, windows and terminal blocks, the control connections it
//! sends events to, and each block's terminal stream with every byte it sent.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::Message;

/// The channel nonce of every stream this fake opens.
pub const NONCE: u64 = 4_242_424_242;

pub struct Block {
    pub session: String,
    pub window: Option<String>,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub owner: Option<String>,
    pub status: Value,
    /// What `format {format: "text"}` reads.
    pub screen: String,
}

pub struct ControlConn {
    pub tx: mpsc::UnboundedSender<Message>,
    pub seq: u64,
    pub kill: Arc<Notify>,
}

pub enum StreamCmd {
    Bytes(Vec<u8>),
    /// A close frame with this code, or `None` to drop the connection.
    End(Option<u16>),
}

pub struct Stream {
    pub token: [u8; 16],
    pub sent: Vec<u8>,
    pub conn: Option<mpsc::UnboundedSender<StreamCmd>>,
}

pub enum Ticket {
    Terminal(String),
    Upload {
        block: String,
        name: String,
        size: u64,
    },
}

pub struct World {
    pub calls: Vec<(String, Value)>,
    pub sessions: Vec<(String, String)>,
    /// Window id, its session, its label.
    pub windows: Vec<(String, String, String)>,
    pub blocks: BTreeMap<String, Block>,
    pub revision: u64,
    /// Typed text and pastes, in the order they arrived.
    pub writes: Vec<String>,
    pub in_flight: usize,
    pub max_in_flight: usize,
    pub uploads: Vec<(String, Vec<u8>)>,
    /// Copies too large for their event, by id, as `clipboard_read` and `blob_read` serve them.
    pub copies: HashMap<u64, String>,
    pub held: Vec<String>,
    pub controls: BTreeMap<u64, ControlConn>,
    pub streams: HashMap<String, Stream>,
    pub tickets: HashMap<Vec<u8>, Ticket>,
    /// The token of the last welcome, and the client it continues.
    pub token: String,
    pub client: String,
    pub resumed: usize,
    /// Methods answered with an error, as a server that fails them.
    pub refused: Vec<&'static str>,
    next: u64,
}

impl World {
    pub fn new() -> World {
        let mut blocks = BTreeMap::new();
        blocks.insert(
            "block:b1".to_owned(),
            Block {
                session: "session:s1".to_owned(),
                window: Some("window:w1".to_owned()),
                title: "vim".to_owned(),
                cols: 120,
                rows: 40,
                owner: Some("client:mac".to_owned()),
                status: json!([{"state": "working", "app": "claude",
                    "updated_at": "2026-12-06T10:00:00Z"}]),
                screen: "one\ntwo\nthree\nfour".to_owned(),
            },
        );
        World {
            calls: Vec::new(),
            sessions: vec![("session:s1".to_owned(), "work".to_owned())],
            windows: vec![(
                "window:w1".to_owned(),
                "session:s1".to_owned(),
                "editor".to_owned(),
            )],
            blocks,
            revision: 1,
            writes: Vec::new(),
            in_flight: 0,
            max_in_flight: 0,
            uploads: Vec::new(),
            copies: HashMap::new(),
            held: Vec::new(),
            controls: BTreeMap::new(),
            streams: HashMap::new(),
            tickets: HashMap::new(),
            token: String::new(),
            client: String::new(),
            resumed: 0,
            refused: Vec::new(),
            next: 1,
        }
    }

    pub fn id(&mut self, prefix: &str) -> String {
        self.next += 1;
        format!("{prefix}:{}", self.next)
    }

    pub fn next_conn(&mut self) -> u64 {
        self.next += 1;
        self.next
    }

    pub fn random16(&mut self) -> [u8; 16] {
        self.next += 1;
        let mut bytes = [0u8; 16];
        bytes[..8].copy_from_slice(&self.next.to_le_bytes());
        bytes[8..].copy_from_slice(&NONCE.to_le_bytes());
        bytes
    }

    fn send_event(&mut self, payload: Value) {
        for conn in self.controls.values_mut() {
            conn.seq += 1;
            let event = json!({"type": "event", "seq": conn.seq, "payload": payload});
            let _ = conn.tx.send(Message::text(event.to_string()));
        }
    }

    pub fn event(&mut self, kind: &str, payload: Value) {
        self.send_event(json!({"type": kind, "payload": payload}));
    }

    pub fn session_event(&mut self, session: &str, kind: &str, payload: Value) {
        let event = json!({"session_id": session, "event": {"type": kind, "payload": payload}});
        self.event("session_event", event);
    }

    pub fn view_changed(&mut self, session: &str) {
        self.revision += 1;
        let revision = self.revision;
        self.session_event(
            session,
            "session_view_changed",
            json!({"revision": revision}),
        );
    }

    pub fn view(&self, session: &str) -> Value {
        let label = self
            .sessions
            .iter()
            .find(|(id, _)| id == session)
            .map(|(_, label)| label.clone());
        let windows: Vec<Value> = self
            .windows
            .iter()
            .filter(|(_, owner, _)| owner == session)
            .map(|(window, _, label)| {
                let blocks: Vec<Value> = self
                    .blocks
                    .iter()
                    .filter(|(_, block)| block.window.as_ref() == Some(window))
                    .map(|(id, block)| {
                        json!({"block_id": id, "label": "shell", "owner": block.owner,
                            "creator_name": "com.superlogical.terminal",
                            "flavor": "com.superlogical.terminal.shell"})
                    })
                    .collect();
                json!({"window_id": window, "label": label,
                    "layers": [{"layer_id": "layer:1", "kind": "tiled", "blocks": blocks}]})
            })
            .collect();
        json!({"revision": self.revision, "session_id": session, "label": label,
            "windows": windows})
    }

    pub fn output(&mut self, block: &str, bytes: &[u8]) {
        if let Some(stream) = self.streams.get_mut(block) {
            stream.sent.extend_from_slice(bytes);
            if let Some(conn) = &stream.conn {
                let _ = conn.send(StreamCmd::Bytes(bytes.to_vec()));
            }
        }
    }

    pub fn record(&mut self, block: &str, json: &Value) {
        let record = format!("\x1b_rex1;{NONCE};{json}\x1b\\");
        self.output(block, record.as_bytes());
    }

    pub fn resize_record(&mut self, block: &str) {
        let Some(found) = self.blocks.get(block) else {
            return;
        };
        let record = json!({"type": "resize", "cols": found.cols, "rows": found.rows,
            "cell_width_px": 8, "cell_height_px": 16, "owner": found.owner});
        self.record(block, &record);
    }

    pub fn end_stream(&mut self, block: &str, code: Option<u16>) {
        let Some(stream) = self.streams.get_mut(block) else {
            return;
        };
        if let Some(conn) = stream.conn.take() {
            let _ = conn.send(StreamCmd::End(code));
        }
        if code.is_some() {
            self.streams.remove(block);
        }
    }

    pub fn set_owner(&mut self, block: &str, owner: Option<String>) {
        let Some(found) = self.blocks.get_mut(block) else {
            return;
        };
        found.owner = owner.clone();
        let session = found.session.clone();
        let event = json!({"block_id": block, "owner": owner, "reason": "take"});
        self.session_event(&session, "block_owner_changed", event);
    }

    /// A new window holding one new terminal; its view changes.
    pub fn add_window(&mut self, session: &str) -> (String, String) {
        let (window, block) = (self.id("window"), self.id("block"));
        self.windows
            .push((window.clone(), session.to_owned(), "made".to_owned()));
        let made = Block {
            session: session.to_owned(),
            window: Some(window.clone()),
            title: String::new(),
            cols: 80,
            rows: 24,
            owner: None,
            status: json!([]),
            screen: String::new(),
        };
        self.blocks.insert(block.clone(), made);
        self.view_changed(session);
        (window, block)
    }

    pub fn written(&self) -> String {
        self.writes.concat()
    }
}

pub fn wait(count: usize) -> Duration {
    Duration::from_millis(if count.is_multiple_of(2) { 25 } else { 3 })
}
