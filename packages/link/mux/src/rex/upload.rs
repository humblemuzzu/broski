//! A file from the phone, handed to the terminal the way a drop on Rex.app does: reserved with
//! `com.superlogical.terminal.upload_begin`, its bytes sent on a `rex.data.bytes.v1` stream and
//! the stream half-closed with an empty message. Rex then types the file's path into the terminal
//! itself and ends the stream with 1000 (`ok`); any other code means nothing was typed or kept.

use std::time::Duration;

use broski_mux_proto::ReplyError;
use futures_util::SinkExt;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

use super::data::{self, End, Ticket};
use super::rpc::BlockAt;
use super::wire::{offline, BYTES_SUBPROTOCOL};
use super::ws::Socket;
use super::Shared;
use crate::connector::Uploaded;

/// Rex takes at most 64 KiB per data message.
const CHUNK: usize = 64 * 1024;
/// Sending the bytes and Rex typing the path.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(60);

/// Rex picks the folder and answers no path: it types the full one into the terminal, so the
/// path reported is the file's name as Rex keeps it.
pub(super) async fn upload(
    shared: &Shared,
    at: &BlockAt,
    name: &str,
    bytes: Vec<u8>,
) -> Result<Uploaded, ReplyError> {
    let _hold = shared.holds.acquire(&at.session).await?;
    let reference = format!("upload:{}", uuid()?);
    let args = json!({"ref": reference, "name": name, "size": bytes.len()});
    let (_, ticket): (u64, Ticket) = shared.rpc.terminal(at, "upload_begin", args).await?;
    let mut opened = data::hello(&shared.socket, BYTES_SUBPROTOCOL, &ticket.ticket)
        .await
        .map_err(offline)?;
    let ended = tokio::time::timeout(UPLOAD_TIMEOUT, send(&mut opened.socket, &bytes))
        .await
        .map_err(|_| offline("the upload took too long"))?;
    match ended {
        End::Closed(1000) => Ok(Uploaded {
            path: file_name(name),
            pasted: true,
        }),
        End::Closed(code) => Err(offline(format!("the upload was refused ({code})"))),
        End::Dropped => Err(offline("the upload's connection dropped")),
    }
}

async fn send(socket: &mut Socket, bytes: &[u8]) -> End {
    let messages = bytes.chunks(CHUNK).map(<[u8]>::to_vec).chain([Vec::new()]);
    for message in messages {
        if socket.send(Message::binary(message)).await.is_err() {
            return End::Dropped;
        }
    }
    loop {
        if let Err(end) = data::next(socket).await {
            return end;
        }
    }
}

/// Rex keeps only the name's last path component, without control characters.
fn file_name(name: &str) -> String {
    let last = name.rsplit('/').next().unwrap_or(name);
    last.chars().filter(|c| !c.is_control()).collect()
}

/// A version 4 UUID in lower-case canonical form, as Rex wants in an upload's ref.
fn uuid() -> Result<String, ReplyError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| offline(format!("no randomness: {error}")))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upload_ref_is_a_canonical_version_4_uuid() {
        let id = uuid().expect("random");
        let parts: Vec<&str> = id.split('-').collect();
        assert_eq!(
            parts.iter().map(|part| part.len()).collect::<Vec<_>>(),
            [8, 4, 4, 4, 12]
        );
        assert!(parts[2].starts_with('4'));
        assert!(matches!(parts[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b'));
        assert_eq!(file_name("../notes\u{7}.txt"), "notes.txt");
    }
}
