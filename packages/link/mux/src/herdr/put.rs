//! A file for a terminal, taken by herdr-core in pieces as they arrive (`terminal.put_begin`,
//! `put_chunk` at exactly the offset received so far, `put_finish`), so no call holds up the
//! connection with megabytes of base64. The file lands in herdr-core's own folder for the terminal
//! and nothing is typed. An upload dropped before its end is given up (`put_abort`), and
//! herdr-core removes what came.

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use broski_mux_proto::{ErrorKind, ReplyError, Uploaded};
use serde_json::json;

use super::conn::Conn;
use crate::connector::{BoxFuture, Upload, UploadRequest};
use crate::uploads::uuid;

/// What herdr-core takes in one put.
const MAX_UPLOAD: u64 = 8 << 20;
/// What one `put_chunk` carries at most.
const PIECE: usize = 1 << 20;

pub(super) async fn begin(
    conn: &Arc<Conn>,
    terminal: &str,
    request: UploadRequest,
) -> Result<Box<dyn Upload>, ReplyError> {
    if request.size > MAX_UPLOAD {
        return Err(ReplyError::new(
            ErrorKind::Invalid,
            format!("herdr-core takes files of {} MiB at most", MAX_UPLOAD >> 20),
        ));
    }
    let transfer = uuid()?.replace('-', "");
    let params = json!({
        "terminal": terminal,
        "name": request.name,
        "bytes": request.size,
        "transfer": transfer,
    });
    conn.call("terminal.put_begin", params)
        .await
        .map_err(|error| error.reply())?;
    Ok(Box::new(Put {
        conn: Arc::clone(conn),
        transfer,
        sent: 0,
        piece: Vec::with_capacity(PIECE),
        landed: false,
    }))
}

struct Put {
    conn: Arc<Conn>,
    transfer: String,
    /// Bytes herdr-core has taken.
    sent: usize,
    /// Bytes waiting for a whole piece, or for the end.
    piece: Vec<u8>,
    landed: bool,
}

impl Put {
    async fn send_piece(&mut self) -> Result<(), ReplyError> {
        let piece = std::mem::take(&mut self.piece);
        let params = json!({
            "transfer": self.transfer,
            "offset": self.sent,
            "data": STANDARD.encode(&piece),
        });
        self.conn
            .call("terminal.put_chunk", params)
            .await
            .map_err(|error| error.reply())?;
        self.sent += piece.len();
        Ok(())
    }
}

impl Upload for Put {
    fn write<'a>(&'a mut self, mut bytes: &'a [u8]) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move {
            while !bytes.is_empty() {
                let room = (PIECE - self.piece.len()).min(bytes.len());
                self.piece.extend_from_slice(&bytes[..room]);
                bytes = &bytes[room..];
                if self.piece.len() == PIECE {
                    self.send_piece().await?;
                }
            }
            Ok(())
        })
    }

    fn finish(mut self: Box<Self>) -> BoxFuture<'static, Result<Uploaded, ReplyError>> {
        Box::pin(async move {
            if !self.piece.is_empty() {
                self.send_piece().await?;
            }
            let put = self
                .conn
                .call("terminal.put_finish", json!({"transfer": self.transfer}))
                .await
                .map_err(|error| error.reply())?;
            self.landed = true;
            let path = put["path"].as_str().ok_or_else(|| {
                ReplyError::new(ErrorKind::ProviderOffline, "terminal.put named no path")
            })?;
            Ok(Uploaded {
                path: path.to_owned(),
                pasted: false,
            })
        })
    }
}

impl Drop for Put {
    fn drop(&mut self) {
        if self.landed {
            return;
        }
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let conn = Arc::clone(&self.conn);
        let params = json!({"transfer": self.transfer});
        runtime.spawn(async move {
            let _ = conn.call("terminal.put_abort", params).await;
        });
    }
}
