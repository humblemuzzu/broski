//! The one file a device session uploads at a time. `mux.upload_begin` reserves a number from the
//! channels' numbering (so `UPLOAD_DATA` never names a terminal channel) and opens the file where
//! the hub sends it; each `UPLOAD_DATA` frame goes to a task that writes it in order, never to a
//! terminal's input; `mux.upload_finish` waits for the last byte to land. Bytes are counted as they
//! arrive: one past the size the upload declared fails it, so a device session holds at most that
//! size (`MAX_UPLOAD_BYTES`) waiting to be written. A new `upload_begin` gives up the one before it
//! (the phone sends one at a time, so an older one was abandoned), as do `mux.upload_abort`, a
//! fresh link session and the session's end.

use broski_mux::Upload;
use broski_mux_proto::{ErrorKind, ReplyError, Uploaded};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

#[derive(Default)]
pub(super) struct Uploads {
    current: Option<Current>,
}

struct Current {
    id: u32,
    size: u64,
    received: u64,
    phase: Phase,
}

enum Phase {
    /// The provider is opening the file; no byte may come yet.
    Opening,
    Writing(Writer),
    Failed(ReplyError),
}

/// The task writing the bytes in order; dropped, it stops and the file is given up.
pub(super) struct Writer {
    chunks: Option<mpsc::UnboundedSender<Vec<u8>>>,
    task: JoinHandle<Result<Uploaded, ReplyError>>,
}

impl Uploads {
    /// Upload `id` of `size` bytes is opening; one still under way is given up.
    pub(super) fn opening(&mut self, id: u32, size: u64) {
        self.current = Some(Current {
            id,
            size,
            received: 0,
            phase: Phase::Opening,
        });
    }

    /// The provider opened it; false when the upload was given up meanwhile (the file goes too).
    pub(super) fn opened(&mut self, id: u32, upload: Box<dyn Upload>) -> bool {
        let Some(current) = self.current.as_mut().filter(|current| current.id == id) else {
            return false;
        };
        let (chunks, queue) = mpsc::unbounded_channel();
        current.phase = Phase::Writing(Writer {
            chunks: Some(chunks),
            task: tokio::spawn(write(upload, queue)),
        });
        true
    }

    /// It never opened.
    pub(super) fn release(&mut self, id: u32) {
        if self
            .current
            .as_ref()
            .is_some_and(|current| current.id == id)
        {
            self.current = None;
        }
    }

    /// One `UPLOAD_DATA` frame. Bytes for an upload that is not this session's now are late, and
    /// dropped.
    pub(super) fn data(&mut self, id: u32, bytes: &[u8]) {
        let Some(current) = self.current.as_mut().filter(|current| current.id == id) else {
            return;
        };
        current.received += bytes.len() as u64;
        let failure = match &current.phase {
            Phase::Failed(_) => return,
            Phase::Opening => "bytes came before the upload began",
            Phase::Writing(_) if current.received > current.size => {
                "more bytes came than the upload's size"
            }
            Phase::Writing(writer) => {
                writer.send(bytes.to_vec());
                return;
            }
        };
        current.phase = Phase::Failed(ReplyError::new(ErrorKind::Invalid, failure));
    }

    /// The writer of upload `id`, once every byte it declared came; its file lands when the writer
    /// is done.
    pub(super) fn finish(&mut self, id: u32) -> Result<Writer, ReplyError> {
        let current = self.take(id)?;
        match current.phase {
            Phase::Failed(error) => Err(error),
            Phase::Opening => Err(ReplyError::new(
                ErrorKind::Invalid,
                "the upload never began",
            )),
            Phase::Writing(_) if current.received != current.size => Err(ReplyError::new(
                ErrorKind::Invalid,
                format!(
                    "{} of the upload's {} bytes came",
                    current.received, current.size
                ),
            )),
            Phase::Writing(writer) => Ok(writer),
        }
    }

    pub(super) fn abort(&mut self, id: u32) -> Result<(), ReplyError> {
        self.take(id).map(drop)
    }

    pub(super) fn clear(&mut self) {
        self.current = None;
    }

    fn take(&mut self, id: u32) -> Result<Current, ReplyError> {
        match self.current.take() {
            Some(current) if current.id == id => Ok(current),
            other => {
                self.current = other;
                Err(ReplyError::new(
                    ErrorKind::NotFound,
                    format!("no upload {id}"),
                ))
            }
        }
    }
}

impl Writer {
    fn send(&self, bytes: Vec<u8>) {
        if let Some(chunks) = &self.chunks {
            let _ = chunks.send(bytes);
        }
    }

    /// Where the file landed, once every byte is written.
    pub(super) async fn landed(mut self) -> Result<Uploaded, ReplyError> {
        self.chunks = None;
        (&mut self.task).await.unwrap_or_else(|_| {
            Err(ReplyError::new(
                ErrorKind::ProviderOffline,
                "the upload failed",
            ))
        })
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn write(
    mut upload: Box<dyn Upload>,
    mut chunks: mpsc::UnboundedReceiver<Vec<u8>>,
) -> Result<Uploaded, ReplyError> {
    while let Some(chunk) = chunks.recv().await {
        upload.write(&chunk).await?;
    }
    upload.finish().await
}
