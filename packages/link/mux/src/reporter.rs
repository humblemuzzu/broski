//! What connectors share: where a provider reports while it is on, and a task that ends with its
//! owner.

use std::sync::{Arc, Mutex, PoisonError};

use tokio::task::JoinHandle;

use crate::connector::ProviderEvent;
use crate::hub::ProviderSink;

/// Where the provider reports while it is on. Locked after a connector's own locks, never before.
#[derive(Clone, Default)]
pub(crate) struct Reporter(Arc<Mutex<Option<ProviderSink>>>);

impl Reporter {
    pub(crate) fn set(&self, sink: Option<ProviderSink>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = sink;
    }

    pub(crate) fn emit(&self, event: ProviderEvent) {
        if let Some(sink) = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
        {
            sink.emit(event);
        }
    }
}

/// A task that ends with its owner.
pub(crate) struct Task(pub(crate) JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}
