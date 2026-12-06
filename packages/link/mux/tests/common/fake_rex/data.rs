//! The fake's data connections: a terminal stream that opens with a snapshot no phone can read,
//! look-alike records with other nonces, and is cut across messages anywhere; RESUME from the
//! exact byte; and uploads that end with an empty message.

use std::sync::{Arc, Mutex};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::world::{Stream, StreamCmd, Ticket, World, NONCE};

type Sink = SplitSink<WebSocketStream<UnixStream>, Message>;
type Source = SplitStream<WebSocketStream<UnixStream>>;

/// What every new stream starts with, before the program's own bytes.
pub const SNAPSHOT: &[u8] = b"GHOSTSNP\x01\x00 the screen in a private format \x1b_rex1;";

pub async fn serve(socket: WebSocketStream<UnixStream>, world: Arc<Mutex<World>>, _: &str) {
    let (mut sink, mut source) = socket.split();
    let Some(Ok(Message::Binary(first))) = source.next().await else {
        return;
    };
    match first.first() {
        Some(0x01) => {
            let ticket = world.lock().expect("world").tickets.remove(&first[1..17]);
            match ticket {
                Some(Ticket::Terminal(block)) => terminal(sink, source, world, block).await,
                Some(Ticket::Upload { block, name, size }) => {
                    upload(sink, source, world, block, (name, size)).await
                }
                None => {
                    let _ = sink.send(Message::binary(vec![0x82, 0x01])).await;
                }
            }
        }
        Some(0x02) => resume(sink, source, world, &first).await,
        _ => {}
    }
}

fn welcome(token: [u8; 16]) -> Message {
    let mut bytes = vec![0x81];
    bytes.extend_from_slice(&token);
    bytes.extend_from_slice(&[0, 0, 0]);
    bytes.extend_from_slice(&60_000u32.to_le_bytes());
    bytes.extend_from_slice(&NONCE.to_le_bytes());
    Message::binary(bytes)
}

fn record(nonce: u64, json: &serde_json::Value) -> Vec<u8> {
    format!("\x1b_rex1;{nonce};{json}\x1b\\").into_bytes()
}

/// The snapshot (with a record of another stream inside it), the size record that ends it, a
/// theme record, then a program's own look-alike APC and its output.
fn opening(world: &World, block: &str) -> Vec<u8> {
    let found = &world.blocks[block];
    let mut bytes = SNAPSHOT.to_vec();
    bytes.extend(record(
        NONCE + 1,
        &json!({"type": "resize", "cols": 1, "rows": 1}),
    ));
    bytes.extend(record(
        NONCE,
        &json!({"type": "resize", "cols": found.cols, "rows": found.rows,
        "cell_width_px": 8, "cell_height_px": 16, "owner": found.owner}),
    ));
    bytes.extend(record(
        NONCE,
        &json!({"type": "theme", "background": "000000"}),
    ));
    bytes.extend(record(
        999,
        &json!({"type": "resize", "cols": 2, "rows": 2}),
    ));
    bytes.extend(b"live\r\n");
    bytes
}

async fn terminal(mut sink: Sink, source: Source, world: Arc<Mutex<World>>, block: String) {
    let (tx, rx) = mpsc::unbounded_channel();
    let (token, opening) = {
        let mut world = world.lock().expect("world");
        let token = world.random16();
        let opening = opening(&world, &block);
        let stream = Stream {
            token,
            sent: opening.clone(),
            conn: Some(tx),
        };
        world.streams.insert(block.clone(), stream);
        (token, opening)
    };
    let _ = sink.send(welcome(token)).await;
    // Late enough that a viewer already asked for its repaint, so a snapshot let through shows.
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    for part in opening.chunks(7) {
        let _ = sink.send(Message::binary(part.to_vec())).await;
    }
    pump(sink, source, rx, world, block, token).await;
}

async fn resume(mut sink: Sink, source: Source, world: Arc<Mutex<World>>, first: &[u8]) {
    let used = u64::from_le_bytes(first[17..25].try_into().expect("8 bytes"));
    let (tx, rx) = mpsc::unbounded_channel();
    let resumed = {
        let mut world = world.lock().expect("world");
        let token = world.random16();
        let found = world
            .streams
            .iter_mut()
            .find(|(_, stream)| stream.token[..] == first[1..17]);
        match found {
            Some((block, stream)) if used <= stream.sent.len() as u64 => {
                stream.token = token;
                stream.conn = Some(tx);
                let rest = stream.sent[usize::try_from(used).expect("small")..].to_vec();
                Some((block.clone(), token, rest))
            }
            _ => None,
        }
    };
    let Some((block, token, rest)) = resumed else {
        let _ = sink.send(Message::binary(vec![0x82, 0x03])).await;
        return;
    };
    world
        .lock()
        .expect("world")
        .calls
        .push(("RESUME".to_owned(), json!({"used": used})));
    let _ = sink.send(welcome(token)).await;
    if !rest.is_empty() {
        let _ = sink.send(Message::binary(rest)).await;
    }
    pump(sink, source, rx, world, block, token).await;
}

async fn pump(
    mut sink: Sink,
    mut source: Source,
    mut commands: mpsc::UnboundedReceiver<StreamCmd>,
    world: Arc<Mutex<World>>,
    block: String,
    token: [u8; 16],
) {
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(StreamCmd::Bytes(bytes)) => {
                    let _ = sink.send(Message::binary(bytes)).await;
                }
                Some(StreamCmd::End(Some(code))) => {
                    let frame = CloseFrame { code: code.into(), reason: "".into() };
                    let _ = sink.send(Message::Close(Some(frame))).await;
                    return;
                }
                Some(StreamCmd::End(None)) | None => return,
            },
            incoming = source.next() => match incoming {
                Some(Ok(Message::Close(_))) => {
                    let mut world = world.lock().expect("world");
                    if world.streams.get(&block).is_some_and(|stream| stream.token == token) {
                        world.streams.remove(&block);
                        world.calls.push(("STREAM_ENDED".to_owned(), json!({"block_id": block})));
                    }
                    return;
                }
                None | Some(Err(_)) => return,
                Some(Ok(_)) => {}
            },
        }
    }
}

/// Rex keeps the file only when exactly the size `upload_begin` named came; then it types its path.
async fn upload(
    mut sink: Sink,
    mut source: Source,
    world: Arc<Mutex<World>>,
    block: String,
    (name, size): (String, u64),
) {
    let token = world.lock().expect("world").random16();
    let _ = sink.send(welcome(token)).await;
    let mut bytes = Vec::new();
    loop {
        match source.next().await {
            Some(Ok(Message::Binary(part))) if part.is_empty() => break,
            Some(Ok(Message::Binary(part))) => bytes.extend_from_slice(&part),
            _ => return,
        }
    }
    let whole = bytes.len() as u64 == size;
    if whole {
        let mut world = world.lock().expect("world");
        world.output(&block, format!("/uploads/{name} ").as_bytes());
        world.uploads.push((name, bytes));
    }
    let frame = CloseFrame {
        code: if whole { 1000 } else { 1008 }.into(),
        reason: "".into(),
    };
    let _ = sink.send(Message::Close(Some(frame))).await;
}
