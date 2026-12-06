//! A file uploaded into one of the machine's terminals: `mux.upload_begin`, its bytes as
//! `UPLOAD_DATA` frames on `STREAM_MUX_DATA`, `mux.upload_finish`. One at a time per machine (the
//! machine gives up an older one when a new one begins). The frames go out paced on the link's bulk
//! tier, so an upload never fills the budget the bridge's messages share, and under the machine's
//! lock, so none reaches a link session that started over since the upload began; the machine
//! keeps no upload across one. An upload runs as a task of the link runtime, apart from whoever
//! waits for it, so the person's Cancel stops it even from a caller whose await cannot be cancelled
//! (UniFFI's Swift never cancels a Rust future). An upload that fails or is cancelled is given up on
//! the machine.

use std::sync::{Arc, Mutex, PoisonError};

use broski_mux_proto::limits::{MAX_DATA_BYTES, REQUEST_DEADLINE};
use broski_mux_proto::{Frame, Kind, UploadAnswer, UploadBeginParams, UploadParams, Uploaded};
use tokio::sync::{oneshot, watch, OnceCell};
use tokio::task::JoinHandle;
use tokio::time::Instant;

use super::requests::MuxWaiter;
use crate::error::ClientError;
use crate::machine::state::Shared;
use crate::requests::LINK_GRACE;
use crate::wait;

/// Upload bytes the bulk tier may hold unsent before the next frame waits: a little more than
/// the link takes in one go, so the upload keeps it busy without crowding the bridge out.
const QUEUED: usize = 256 * 1024;

/// What an upload's task ends with: where the file landed, or `None` when it was cancelled.
type Ended = Result<Option<Uploaded>, ClientError>;

/// How far an upload has gone: the bytes handed to the link, of the file's size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MuxUploadProgress {
    pub sent: u64,
    pub total: u64,
}

/// A file on its way into a terminal (`MuxWorkspace::upload`). It goes on whether or not anyone
/// waits for it, until it lands, fails, or is cancelled; dropping the handle cancels it.
pub struct MuxUpload {
    total: u64,
    progress: tokio::sync::Mutex<watch::Receiver<u64>>,
    cancel: Mutex<Option<oneshot::Sender<()>>>,
    task: tokio::sync::Mutex<JoinHandle<Ended>>,
    ended: OnceCell<Ended>,
}

impl MuxUpload {
    /// The bytes handed to the link each time they grow, starting with how far it is now; `None`
    /// once the upload has ended (landed, failed or cancelled) and its last count was taken. One
    /// reader at a time.
    pub async fn next_progress(&self) -> Option<MuxUploadProgress> {
        let mut progress = self.progress.lock().await;
        progress.changed().await.ok()?;
        let sent = *progress.borrow_and_update();
        Some(MuxUploadProgress {
            sent,
            total: self.total,
        })
    }

    /// Stops the upload where it is and gives it up on the machine (`mux.upload_abort`), which keeps
    /// nothing of it unless its last byte had already landed there. `finish` says `None`, or where
    /// the file landed when it had finished first.
    pub fn cancel(&self) {
        let cancel = self
            .cancel
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(cancel) = cancel {
            let _ = cancel.send(());
        }
    }

    /// Where the file landed, once it has; `None` when it was cancelled first. When `pasted` is
    /// false nothing was typed: the app may insert `quoted_path(path)` into the terminal.
    pub async fn finish(&self) -> Result<Option<Uploaded>, ClientError> {
        let ended = self.ended.get_or_init(|| async {
            let mut task = self.task.lock().await;
            (&mut *task).await.unwrap_or(Err(ClientError::Closed))
        });
        ended.await.clone()
    }
}

impl Shared {
    /// Starts uploading `bytes` into `terminal` as a task of the link runtime; refused at once
    /// when the file is past what the machine takes.
    pub(crate) fn mux_upload(
        self: &Arc<Self>,
        terminal: String,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<MuxUpload, ClientError> {
        let total = bytes.len() as u64;
        let params = UploadBeginParams {
            terminal,
            name,
            size: total,
        };
        if let Some(detail) = params.out_of_bounds() {
            return Err(ClientError::InvalidRequest { detail });
        }
        let (counted, mut progress) = watch::channel(0);
        progress.mark_changed();
        let (cancel, cancelled) = oneshot::channel();
        let shared = Arc::clone(self);
        let task = self
            .runtime()
            .handle()
            .spawn(async move { shared.run_upload(params, bytes, counted, cancelled).await });
        Ok(MuxUpload {
            total,
            progress: tokio::sync::Mutex::new(progress),
            cancel: Mutex::new(Some(cancel)),
            task: tokio::sync::Mutex::new(task),
            ended: OnceCell::new(),
        })
    }

    /// The upload whole, until it lands or `cancelled` resolves (a cancel, or its handle dropped).
    /// The begin itself is not cut short: an upload the machine is opening is given up once it
    /// has, by its number, rather than left open there.
    async fn run_upload(
        &self,
        params: UploadBeginParams,
        bytes: Vec<u8>,
        counted: watch::Sender<u64>,
        mut cancelled: oneshot::Receiver<()>,
    ) -> Ended {
        let _one_at_a_time = tokio::select! {
            biased;
            _ = &mut cancelled => return Ok(None),
            held = self.uploading().lock() => held,
        };
        let epoch = self.lock().mux.epoch;
        let UploadAnswer { upload } = self.mux_call("mux.upload_begin", params).await?;
        let mut open = Open {
            shared: self,
            upload,
            epoch,
            landed: false,
        };
        tokio::select! {
            biased;
            _ = &mut cancelled => Ok(None),
            uploaded = open.stream(&bytes, &counted) => uploaded.map(Some),
        }
    }
}

/// An upload begun on the machine; dropped before it landed, it is given up there.
struct Open<'a> {
    shared: &'a Shared,
    upload: u32,
    /// `Mux.epoch` when the upload began: a later one means the machine let go of it.
    epoch: u64,
    landed: bool,
}

impl Open<'_> {
    /// Every byte in paced frames, counted into `counted` as each goes to the link, then
    /// `mux.upload_finish` once the last is in it.
    async fn stream(
        &mut self,
        bytes: &[u8],
        counted: &watch::Sender<u64>,
    ) -> Result<Uploaded, ClientError> {
        self.check()?;
        for chunk in bytes.chunks(MAX_DATA_BYTES) {
            self.room(QUEUED).await?;
            self.send(chunk)?;
            counted.send_modify(|sent| *sent += chunk.len() as u64);
        }
        self.room(0).await?;
        let params = UploadParams {
            upload: self.upload,
        };
        let uploaded = self.shared.mux_call("mux.upload_finish", params).await?;
        self.landed = true;
        Ok(uploaded)
    }

    /// The machine still holds the upload: no link session started over since it began.
    fn check(&self) -> Result<(), ClientError> {
        if self.shared.lock().mux.epoch == self.epoch {
            Ok(())
        } else {
            Err(ClientError::LinkReset)
        }
    }

    /// Waits until the bulk tier holds at most `queued` bytes the link has not taken. At 0 every
    /// frame of the upload is in the link, so `mux.upload_finish`, which goes on the interactive
    /// tier ahead of any bulk still queued, reaches the machine after the last of them.
    async fn room(&self, queued: usize) -> Result<(), ClientError> {
        let deadline = Instant::now() + REQUEST_DEADLINE + LINK_GRACE;
        let room = self.shared.session().bulk_drained(queued);
        match wait::within(self.shared.runtime(), deadline, room).await {
            None => Err(ClientError::Timeout),
            Some(Err(failure)) => Err(ClientError::NotSent { failure }),
            Some(Ok(())) => Ok(()),
        }
    }

    fn send(&self, chunk: &[u8]) -> Result<(), ClientError> {
        let state = self.shared.lock();
        if state.mux.epoch != self.epoch {
            return Err(ClientError::LinkReset);
        }
        let frame = Frame {
            channel: self.upload,
            kind: Kind::UploadData,
            payload: chunk,
        };
        self.shared
            .session()
            .send_mux_data(frame.encode())
            .map_err(|failure| ClientError::NotSent { failure })
    }
}

impl Drop for Open<'_> {
    fn drop(&mut self) {
        if self.landed {
            return;
        }
        let mut state = self.shared.lock();
        if state.mux.epoch == self.epoch {
            let params = UploadParams {
                upload: self.upload,
            };
            let _ =
                self.shared
                    .mux_send(&mut state, "mux.upload_abort", params, MuxWaiter::Ignored);
        }
    }
}

/// `path` as one shell word, for a provider that does not type the path itself (`Uploaded.pasted`
/// false): as it is when every character is plain, else in single quotes with each `'` closed,
/// escaped and opened again.
pub fn quoted_path(path: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-+=:@,%".contains(c);
    if !path.is_empty() && path.chars().all(plain) {
        return path.to_owned();
    }
    format!("'{}'", path.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::quoted_path;

    #[test]
    fn a_path_becomes_one_shell_word() {
        assert_eq!(quoted_path("/tmp/a-b_c.png"), "/tmp/a-b_c.png");
        assert_eq!(quoted_path("/tmp/my file.png"), "'/tmp/my file.png'");
        assert_eq!(quoted_path("/tmp/it's;rm -rf"), r"'/tmp/it'\''s;rm -rf'");
        assert_eq!(quoted_path("$(x)`y`"), "'$(x)`y`'");
        assert_eq!(quoted_path(""), "''");
    }
}
