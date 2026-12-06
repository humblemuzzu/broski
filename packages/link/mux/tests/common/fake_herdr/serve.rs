//! The fake's side of a connection: the plain-mode `hello`, then each frame the client sends, and
//! each call answered as the test set it up.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::unix::OwnedReadHalf;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, Notify};

use super::{Conn, Fake, Stream, CHUNK, CLOSE, CREDIT, DATA, PAINT, SIZE_CONTROL, WINDOW};

impl Conn {
    pub(super) fn flush(&mut self, channel: u32, chunk: usize) {
        let Some(stream) = self.streams.get_mut(&channel) else {
            return;
        };
        while stream.credit > 0 && !stream.pending.is_empty() {
            let n = stream.pending.len().min(stream.credit).min(chunk);
            let bytes: Vec<u8> = stream.pending.drain(..n).collect();
            stream.credit -= n;
            stream.sent += n;
            let _ = self.out.send(encode(channel, DATA, &bytes));
        }
    }

    fn open(&mut self) -> u32 {
        self.next_channel += 1;
        self.streams.insert(
            self.next_channel,
            Stream {
                credit: WINDOW,
                ..Stream::default()
            },
        );
        self.next_channel
    }

    fn reply(&self, id: &Value, answer: Value) {
        let mut message = json!({"jsonrpc": "2.0", "id": id});
        match answer.get("error") {
            Some(error) => message["error"] = error.clone(),
            None => message["result"] = answer.get("result").cloned().unwrap_or(json!({})),
        }
        let _ = self
            .out
            .send(encode(0, DATA, message.to_string().as_bytes()));
    }
}

pub(super) async fn accept(listener: UnixListener, fake: Arc<Mutex<Fake>>, changed: Arc<Notify>) {
    while let Ok((stream, _)) = listener.accept().await {
        let (out, frames) = mpsc::unbounded_channel();
        let index = {
            let mut locked = fake.lock().expect("the fake");
            locked.connections += 1;
            locked.conns.push(Conn {
                out,
                next_channel: 0,
                events: None,
                streams: HashMap::new(),
                held: Vec::new(),
                task: None,
            });
            locked.conns.len() - 1
        };
        let task = tokio::spawn(serve(
            stream,
            frames,
            Arc::clone(&fake),
            Arc::clone(&changed),
            index,
        ));
        if let Some(conn) = fake.lock().expect("the fake").conns.get_mut(index) {
            conn.task = Some(task);
        }
        changed.notify_waiters();
    }
}

async fn serve(
    stream: UnixStream,
    mut frames: mpsc::UnboundedReceiver<Vec<u8>>,
    fake: Arc<Mutex<Fake>>,
    changed: Arc<Notify>,
    index: usize,
) {
    let (read, mut write) = stream.into_split();
    let mut reader = BufReader::new(read);
    let mut line = String::new();
    if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
        return;
    }
    let hello = fake.lock().expect("the fake").hello.clone();
    let reply = json!({"jsonrpc": "2.0", "id": 0, "result": hello});
    if write
        .write_all(format!("{reply}\n").as_bytes())
        .await
        .is_err()
    {
        return;
    }
    let writing = tokio::spawn(async move {
        while let Some(frame) = frames.recv().await {
            if write.write_all(&frame).await.is_err() {
                return;
            }
        }
    });
    while let Some((channel, kind, payload)) = read_frame(&mut reader).await {
        let mut locked = fake.lock().expect("the fake");
        if channel == 0 {
            handle(&mut locked, index, &payload);
        } else {
            client_frame(&mut locked, index, channel, kind, payload);
        }
        drop(locked);
        changed.notify_waiters();
    }
    writing.abort();
}

fn client_frame(fake: &mut Fake, index: usize, channel: u32, kind: u8, payload: Vec<u8>) {
    fake.frames.push((channel, kind, payload.clone()));
    let chunk = fake.event_chunk;
    let Some(conn) = fake.conns.get_mut(index) else {
        return;
    };
    match kind {
        CREDIT => {
            let credit = u32::from_le_bytes(payload[..4].try_into().expect("a u32")) as usize;
            if let Some(stream) = conn.streams.get_mut(&channel) {
                stream.credit += credit;
            }
            let chunk = if conn.events == Some(channel) {
                chunk
            } else {
                CHUNK
            };
            conn.flush(channel, chunk);
        }
        CLOSE => {
            conn.streams.remove(&channel);
            let _ = conn.out.send(encode(channel, CLOSE, &[]));
        }
        _ => {}
    }
}

fn handle(fake: &mut Fake, index: usize, payload: &[u8]) {
    let request: Value = serde_json::from_slice(payload).expect("JSON-RPC");
    let method = request["method"].as_str().unwrap_or_default().to_owned();
    let params = request["params"].clone();
    fake.calls.push((method.clone(), params.clone()));
    let (terminals, document) = (fake.terminals.clone(), fake.document.clone());
    let answer = fake.answers.get(&method).cloned().unwrap_or(json!({}));
    let hold = fake.hold_sends && method == "terminal.send";
    let Some(conn) = fake.conns.get_mut(index) else {
        return;
    };
    let id = &request["id"];
    match method.as_str() {
        "events.subscribe" => {
            let channel = conn.open();
            conn.events = Some(channel);
            let result = json!({"seq": 1, "terminals": terminals, "channel": channel});
            conn.reply(id, json!({"result": result}));
        }
        "doc.get" => conn.reply(id, json!({"result": {"value": document, "version": 1}})),
        "terminal.attach" => attach(conn, id, &params, &terminals),
        "$/cancelRequest" => {
            let cancelled = params["id"].as_u64();
            if let Some(at) = conn.held.iter().position(|held| Some(*held) == cancelled) {
                let held = conn.held.remove(at);
                let error = json!({"code": -32000, "message": "send cancelled before typing",
                    "data": {"kind": "cancelled"}});
                conn.reply(&json!(held), json!({"error": error}));
            }
        }
        _ if hold => conn.held.push(id.as_u64().expect("an id")),
        _ => conn.reply(id, answer),
    }
}

/// The answer, then SIZE_CONTROL when negotiated, then the first paint.
fn attach(conn: &mut Conn, id: &Value, params: &Value, terminals: &[Value]) {
    let address = params["terminal"].as_str().unwrap_or_default();
    let Some(mut record) = terminals.iter().find(|t| t["address"] == address).cloned() else {
        let error =
            json!({"code": -32000, "message": "no terminal", "data": {"kind": "not_found"}});
        return conn.reply(id, json!({"error": error}));
    };
    let observe = params["observe"] == true;
    let leads = !observe && params["resumed"] != true;
    if leads {
        record["cols"] = params["cols"].clone();
        record["rows"] = params["rows"].clone();
    }
    let size_control = params["size_control"] == true;
    let channel = conn.open();
    let result = json!({"channel": channel, "terminal": record, "automatic_input": true,
        "resize_notifications": false, "size_control": size_control});
    conn.reply(id, json!({"result": result}));
    if size_control {
        let side = |key: &str| u16::try_from(record[key].as_u64().unwrap_or(0)).unwrap_or(0);
        let mut notice = [0u8; 5];
        notice[0..2].copy_from_slice(&side("cols").to_le_bytes());
        notice[2..4].copy_from_slice(&side("rows").to_le_bytes());
        notice[4] = u8::from(leads);
        let _ = conn.out.send(encode(channel, SIZE_CONTROL, &notice));
    }
    let stream = conn.streams.get_mut(&channel).expect("opened");
    stream.pending.extend(PAINT);
    stream.pending.extend(b"paint of ");
    stream.pending.extend(address.as_bytes());
    conn.flush(channel, CHUNK);
}

pub fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(9 + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(&u32::try_from(payload.len()).expect("small").to_le_bytes());
    out.extend_from_slice(payload);
    out
}

async fn read_frame(reader: &mut BufReader<OwnedReadHalf>) -> Option<(u32, u8, Vec<u8>)> {
    let mut header = [0u8; 9];
    reader.read_exact(&mut header).await.ok()?;
    let channel = u32::from_le_bytes(header[0..4].try_into().ok()?);
    let len = u32::from_le_bytes(header[5..9].try_into().ok()?) as usize;
    let mut payload = vec![0; len];
    reader.read_exact(&mut payload).await.ok()?;
    Some((channel, header[4], payload))
}
