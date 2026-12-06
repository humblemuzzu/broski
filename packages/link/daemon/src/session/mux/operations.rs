//! The daemon's side of what its devices ask of the hub, which outlives every device session: each
//! device's `MAX_IN_FLIGHT`, counted across all its link sessions and session actors, and the
//! changes a person asked of the Mac, each run in a task of its own to its end. A session that is
//! gone takes only the answer with it; the daemon's shutdown ends them all.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use broski_mux_proto::limits::MAX_IN_FLIGHT;
use broski_mux_proto::ReplyError;
use tokio::sync::{oneshot, watch};
use tracing::info;

#[derive(Clone)]
pub struct Operations {
    inner: Arc<Inner>,
}

struct Inner {
    /// The slots each device holds; one holding none has no entry.
    held: Mutex<HashMap<String, usize>>,
    shutdown: watch::Receiver<bool>,
}

/// One of a device's `MAX_IN_FLIGHT`: held while its request's answer is owed to the session that
/// asked, and while a change it started runs.
pub(super) struct Slot {
    inner: Arc<Inner>,
    device: String,
}

impl Operations {
    pub fn new(shutdown: watch::Receiver<bool>) -> Operations {
        Operations {
            inner: Arc::new(Inner {
                held: Mutex::new(HashMap::new()),
                shutdown,
            }),
        }
    }

    /// A slot for one more request of `device`'s, or `None` while it holds them all.
    pub(super) fn admit(&self, device: &str) -> Option<Arc<Slot>> {
        let mut held = self.inner.held();
        let count = held.entry(device.to_owned()).or_default();
        if *count >= MAX_IN_FLIGHT {
            return None;
        }
        *count += 1;
        Some(Arc::new(Slot {
            inner: Arc::clone(&self.inner),
            device: device.to_owned(),
        }))
    }

    /// Runs `change` to its end unless the daemon shuts down first, holding `slot` meanwhile. The
    /// outcome goes to the receiver, or to the log when the session that asked dropped it.
    pub(super) fn run<T: Send + 'static>(
        &self,
        method: String,
        slot: Arc<Slot>,
        change: impl Future<Output = Result<T, ReplyError>> + Send + 'static,
    ) -> oneshot::Receiver<Result<T, ReplyError>> {
        let (answer, answered) = oneshot::channel();
        let mut shutdown = self.inner.shutdown.clone();
        tokio::spawn(async move {
            let _held = slot;
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|stopped| *stopped) => {
                    info!(method, "the daemon's shutdown cut a mux change short");
                }
                outcome = change => {
                    if let Err(outcome) = answer.send(outcome) {
                        ended_unasked(&method, outcome);
                    }
                }
            }
        });
        answered
    }
}

/// The outcome of a change whose session is gone: the log is the one place it can be read.
fn ended_unasked<T>(method: &str, outcome: Result<T, ReplyError>) {
    match outcome {
        Ok(_) => info!(method, "a mux change ended after its session was gone"),
        Err(error) => info!(
            method,
            kind = ?error.kind,
            message = %error.message,
            "a mux change failed after its session was gone"
        ),
    }
}

impl Inner {
    fn held(&self) -> MutexGuard<'_, HashMap<String, usize>> {
        self.held.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut held = self.inner.held();
        if let Some(count) = held.get_mut(&self.device) {
            *count -= 1;
            if *count == 0 {
                held.remove(&self.device);
            }
        }
    }
}
