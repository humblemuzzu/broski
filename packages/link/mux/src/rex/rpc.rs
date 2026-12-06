//! The connector's way to Rex: whichever control connection is up now, and the terminal block
//! methods called on it.

use std::sync::{Mutex, PoisonError};

use broski_mux_proto::ReplyError;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use super::control::{Answer, Control};
use super::wire::{offline, TERMINAL_CREATOR};

/// A block and the session that holds it: every block method names both.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct BlockAt {
    pub session: String,
    pub block: String,
}

/// The control connection now, with this client's id; empty while Rex is out of reach.
#[derive(Default)]
pub(super) struct Rpc(Mutex<Option<(Control, String)>>);

impl Rpc {
    pub(super) fn set(&self, connected: Option<(Control, String)>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = connected;
    }

    pub(super) fn control(&self) -> Result<Control, ReplyError> {
        let current = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        current
            .as_ref()
            .map(|(control, _)| control.clone())
            .ok_or_else(|| offline("not connected"))
    }

    /// This client's id while connected: the owner Rex names when Broski sizes a block.
    pub(super) fn client_id(&self) -> Option<String> {
        let current = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        current.as_ref().map(|(_, id)| id.clone())
    }

    pub(super) async fn call(&self, method: &str, payload: Value) -> Result<Answer, ReplyError> {
        self.control()?.call(method, payload).await
    }

    pub(super) async fn call_as<T: DeserializeOwned>(
        &self,
        method: &str,
        payload: Value,
    ) -> Result<(u64, T), ReplyError> {
        self.control()?.call_as(method, payload).await
    }

    /// `com.superlogical.terminal.<method>` on `at`, with its own arguments in `args`.
    pub(super) async fn terminal<T: DeserializeOwned>(
        &self,
        at: &BlockAt,
        method: &str,
        args: Value,
    ) -> Result<(u64, T), ReplyError> {
        let payload = json!({"session_id": at.session, "block_id": at.block, "args": args});
        self.call_as(&format!("{TERMINAL_CREATOR}.{method}"), payload)
            .await
    }
}
