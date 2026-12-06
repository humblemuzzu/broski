//! A file from the phone, handed to the terminal the way a drop on Rex.app does: reserved with
//! `com.superlogical.terminal.upload_begin` (its exact size), its bytes sent on a
//! `rex.data.bytes.v1` stream as they arrive and the stream half-closed with an empty message. Rex
//! then types the file's path into the terminal itself and ends the stream with 1000 (`ok`); any
//! other code means nothing was typed or kept. An upload dropped before its end leaves the stream
//! cut, which keeps nothing.

use std::time::Duration;

use broski_mux_proto::{ReplyError, Uploaded};
use futures_util::SinkExt;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

use super::data::{self, End, Ticket};
use super::hold::SessionHold;
use super::rpc::BlockAt;
use super::wire::{offline, BYTES_SUBPROTOCOL};
use super::ws::Socket;
use super::Shared;
use crate::connector::{BoxFuture, Upload, UploadRequest};
use crate::uploads::uuid;

/// Rex takes at most 64 KiB per data message.
const CHUNK: usize = 64 * 1024;
/// Rex taking the last bytes and typing the path, within the daemon's deadline for the phone.
const FINISH_TIMEOUT: Duration = Duration::from_secs(10);

pub(super) async fn begin(
    shared: &Shared,
    at: &BlockAt,
    request: UploadRequest,
) -> Result<Box<dyn Upload>, ReplyError> {
    let hold = shared.holds.acquire(&at.session).await?;
    let reference = format!("upload:{}", uuid()?);
    let args = json!({"ref": reference, "name": request.name, "size": request.size});
    let (_, ticket): (u64, Ticket) = shared.rpc.terminal(at, "upload_begin", args).await?;
    let opened = data::hello(&shared.socket, BYTES_SUBPROTOCOL, &ticket.ticket)
        .await
        .map_err(offline)?;
    Ok(Box::new(RexUpload {
        socket: opened.socket,
        name: request.name,
        _hold: hold,
    }))
}

struct RexUpload {
    socket: Socket,
    name: String,
    /// The session stays attached while the file is on its way.
    _hold: SessionHold,
}

impl Upload for RexUpload {
    fn write<'a>(&'a mut self, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move {
            for chunk in bytes.chunks(CHUNK) {
                self.socket
                    .send(Message::binary(chunk.to_vec()))
                    .await
                    .map_err(|_| offline("the upload's connection dropped"))?;
            }
            Ok(())
        })
    }

    /// Rex answers no path: the one reported is the file's name as Rex keeps it.
    fn finish(mut self: Box<Self>) -> BoxFuture<'static, Result<Uploaded, ReplyError>> {
        Box::pin(async move {
            let ended = tokio::time::timeout(FINISH_TIMEOUT, end(&mut self.socket))
                .await
                .map_err(|_| offline("Rex did not take the upload in time"))?;
            match ended {
                End::Closed(1000) => Ok(Uploaded {
                    path: file_name(&self.name),
                    pasted: true,
                }),
                End::Closed(code) => Err(offline(format!("the upload was refused ({code})"))),
                End::Dropped => Err(offline("the upload's connection dropped")),
            }
        })
    }
}

/// The empty message half-closes the stream; Rex closes it once the path is typed.
async fn end(socket: &mut Socket) -> End {
    if socket.send(Message::binary(Vec::new())).await.is_err() {
        return End::Dropped;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_name_reported_is_the_one_rex_keeps() {
        assert_eq!(file_name("../notes\u{7}.txt"), "notes.txt");
    }
}
