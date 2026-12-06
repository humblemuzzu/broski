//! Rex's data connections: a WebSocket at `/api/data` opened with a one-time ticket (HELLO) or
//! continued with the reconnect token of the last WELCOME and the exact count of bytes used
//! (RESUME), then a stream of binary messages.

use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Bytes, Message};

use super::wire::TERMINAL_SUBPROTOCOL;
use super::ws::{self, Socket};

/// Rex drops a data connection whose handshake takes longer.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Rex sends 1 to 64 KiB per message.
const MAX_MESSAGE: usize = 256 * 1024;
const HELLO: u8 = 0x01;
const RESUME: u8 = 0x02;
const WELCOME: u8 = 0x81;
const REJECT: u8 = 0x82;
const WELCOME_LEN: usize = 32;
/// Rex: the block closed; don't reconnect.
pub(super) const CLOSE_BLOCK_CLOSED: u16 = 4000;
/// Rex: start a new stream with a new ticket.
pub(super) const CLOSE_START_OVER: u16 = 1013;
/// Rex: the block has no such data source or subprotocol.
pub(super) const CLOSE_UNAVAILABLE: u16 = 1008;

/// What `data.connect` and the `*_begin` block methods answer.
#[derive(Deserialize)]
pub(super) struct Ticket {
    pub ticket: String,
}

pub(super) struct Opened {
    pub socket: Socket,
    pub token: [u8; 16],
    /// Marks this stream's records apart from look-alikes a program prints.
    pub nonce: u64,
}

/// How a stream stopped: a close frame with its code, or a connection that dropped.
pub(super) enum End {
    Closed(u16),
    Dropped,
}

pub(super) async fn hello(
    path: &Path,
    subprotocol: &'static str,
    ticket: &str,
) -> Result<Opened, String> {
    let ticket = URL_SAFE_NO_PAD
        .decode(ticket)
        .ok()
        .and_then(|bytes| <[u8; 16]>::try_from(bytes).ok())
        .ok_or("a data ticket that is not 16 bytes of base64url")?;
    let mut first = vec![HELLO];
    first.extend_from_slice(&ticket);
    handshake(path, subprotocol, first).await
}

pub(super) async fn resume(path: &Path, token: &[u8; 16], used: u64) -> Result<Opened, String> {
    let mut first = vec![RESUME];
    first.extend_from_slice(token);
    first.extend_from_slice(&used.to_le_bytes());
    handshake(path, TERMINAL_SUBPROTOCOL, first).await
}

async fn handshake(
    path: &Path,
    subprotocol: &'static str,
    first: Vec<u8>,
) -> Result<Opened, String> {
    tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
        let mut socket = ws::dial(path, "/api/data", subprotocol, MAX_MESSAGE).await?;
        socket
            .send(Message::binary(first))
            .await
            .map_err(|error| format!("the data handshake was not sent: {error}"))?;
        match next(&mut socket).await {
            Ok(answer) => welcome(socket, &answer),
            Err(End::Closed(code)) => Err(format!("Rex closed the data connection ({code})")),
            Err(End::Dropped) => Err("the data connection dropped".to_owned()),
        }
    })
    .await
    .map_err(|_| "Rex did not answer the data handshake in time".to_owned())?
}

fn welcome(socket: Socket, answer: &[u8]) -> Result<Opened, String> {
    match answer {
        [WELCOME, ..] if answer.len() == WELCOME_LEN => Ok(Opened {
            socket,
            token: answer[1..17].try_into().expect("16 bytes"),
            nonce: u64::from_le_bytes(answer[24..32].try_into().expect("8 bytes")),
        }),
        [REJECT, reason, ..] => Err(format!("Rex refused the data connection (reason {reason})")),
        _ => Err("a data handshake answer unknown here".to_owned()),
    }
}

/// The next message of the stream; Rex's messages are never empty.
pub(super) async fn next(socket: &mut Socket) -> Result<Bytes, End> {
    loop {
        match socket.next().await {
            Some(Ok(Message::Binary(bytes))) if !bytes.is_empty() => return Ok(bytes),
            Some(Ok(Message::Close(frame))) => {
                return Err(End::Closed(
                    frame.map_or(1005, |frame| u16::from(frame.code)),
                ))
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return Err(End::Dropped),
        }
    }
}

/// Ends the stream for good: any other close leaves it waiting a minute for a resume.
pub(super) async fn finish(socket: &mut Socket) {
    let frame = CloseFrame {
        code: CloseCode::Normal,
        reason: "".into(),
    };
    let _ = socket.close(Some(frame)).await;
}
