//! Broski's attachments to Rex sessions. A data connection, an ownership call, an undoable close
//! and an upload all need this client attached to the block's session, and each attachment lists
//! Broski among the session's clients, so a session is attached only while something of it is
//! open here and detached when the last of those lets go.

use std::collections::HashMap;
use std::sync::Arc;

use broski_mux_proto::ReplyError;
use serde_json::json;

use super::rpc::Rpc;

pub(super) struct Holds {
    rpc: Arc<Rpc>,
    /// Attaches and detaches in the order they were asked for.
    state: tokio::sync::Mutex<Counts>,
}

#[derive(Default)]
struct Counts {
    /// A new Rex client is attached to nothing: holds from before it count for nothing.
    generation: u64,
    open: HashMap<String, usize>,
}

/// Keeps its session attached until dropped.
pub(super) struct SessionHold {
    holds: Arc<Holds>,
    session: String,
    generation: u64,
}

impl Holds {
    pub(super) fn new(rpc: Arc<Rpc>) -> Arc<Holds> {
        Arc::new(Holds {
            rpc,
            state: tokio::sync::Mutex::new(Counts::default()),
        })
    }

    pub(super) async fn acquire(
        self: &Arc<Self>,
        session: &str,
    ) -> Result<SessionHold, ReplyError> {
        let mut counts = self.state.lock().await;
        let open = counts.open.get(session).copied().unwrap_or(0);
        if open == 0 {
            self.rpc
                .call("session.attach", json!({"session_id": session}))
                .await?;
        }
        counts.open.insert(session.to_owned(), open + 1);
        Ok(SessionHold {
            holds: Arc::clone(self),
            session: session.to_owned(),
            generation: counts.generation,
        })
    }

    /// Rex started a new client, attached to no session.
    pub(super) async fn reset(&self) {
        let mut counts = self.state.lock().await;
        counts.generation += 1;
        counts.open.clear();
    }

    async fn release(&self, session: String, generation: u64) {
        let mut counts = self.state.lock().await;
        if counts.generation != generation {
            return;
        }
        let Some(open) = counts.open.get_mut(&session) else {
            return;
        };
        *open -= 1;
        if *open == 0 {
            counts.open.remove(&session);
            let _ = self
                .rpc
                .call("session.detach", json!({"session_id": session}))
                .await;
        }
    }
}

impl Drop for SessionHold {
    fn drop(&mut self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let holds = Arc::clone(&self.holds);
        let session = std::mem::take(&mut self.session);
        let generation = self.generation;
        runtime.spawn(async move { holds.release(session, generation).await });
    }
}
