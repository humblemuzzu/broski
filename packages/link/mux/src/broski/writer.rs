//! A terminal's one writer. Keystrokes, pastes and Ctrl+C reach the program in the order they
//! were handed over, and a paste with its Enter is one job no other input splits.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::{ErrorKind, ReplyError};
use tokio::sync::{mpsc, oneshot};
use tracing::debug;

use super::pty::Pty;
use crate::report::Task;

/// Input waiting for a program that is not reading; past it, more is refused.
const MAX_QUEUED: usize = 1024 * 1024;
/// Between a paste and its Enter, so a program that would read an Enter arriving with the paste
/// as part of it sees the paste end first. herdr-core waits the same before its Enter.
const PASTE_GAP: Duration = Duration::from_millis(200);

enum Job {
    Bytes(Vec<u8>),
    Paste {
        bytes: Vec<u8>,
        submit: bool,
        done: oneshot::Sender<()>,
    },
}

pub(super) struct Writer {
    jobs: mpsc::UnboundedSender<Job>,
    queued: Arc<AtomicUsize>,
}

impl Writer {
    pub(super) fn start(pty: Arc<Pty>) -> (Writer, Task) {
        let (jobs, receiver) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let task = Task(tokio::spawn(run(pty, receiver, Arc::clone(&queued))));
        (Writer { jobs, queued }, task)
    }

    pub(super) fn write(&self, bytes: Vec<u8>) -> Result<(), ReplyError> {
        self.push(bytes.len(), Job::Bytes(bytes))
    }

    /// Resolves once the paste, and with `submit` its Enter, are written.
    pub(super) fn paste(
        &self,
        bytes: Vec<u8>,
        submit: bool,
    ) -> Result<oneshot::Receiver<()>, ReplyError> {
        let (done, written) = oneshot::channel();
        self.push(
            bytes.len(),
            Job::Paste {
                bytes,
                submit,
                done,
            },
        )?;
        Ok(written)
    }

    fn push(&self, len: usize, job: Job) -> Result<(), ReplyError> {
        if self.queued.fetch_add(len, Ordering::Relaxed) + len > MAX_QUEUED {
            self.queued.fetch_sub(len, Ordering::Relaxed);
            return Err(ReplyError::new(
                ErrorKind::Capacity,
                "the terminal is not reading its input",
            ));
        }
        self.jobs
            .send(job)
            .map_err(|_| ReplyError::new(ErrorKind::Finished, "the terminal no longer takes input"))
    }
}

async fn run(pty: Arc<Pty>, mut jobs: mpsc::UnboundedReceiver<Job>, queued: Arc<AtomicUsize>) {
    while let Some(job) = jobs.recv().await {
        let (len, result) = match job {
            Job::Bytes(bytes) => (bytes.len(), pty.write_all(&bytes).await),
            Job::Paste {
                bytes,
                submit,
                done,
            } => {
                let mut result = pty.write_all(&bytes).await;
                if submit && result.is_ok() {
                    tokio::time::sleep(PASTE_GAP).await;
                    result = pty.write_all(b"\r").await;
                }
                if result.is_ok() {
                    let _ = done.send(());
                }
                (bytes.len(), result)
            }
        };
        queued.fetch_sub(len, Ordering::Relaxed);
        if let Err(error) = result {
            debug!(%error, "terminal input stopped");
            return;
        }
    }
}
