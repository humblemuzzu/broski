//! What connectors share to report and to run: the sink they report through while they are on,
//! the terminals that printed, and tasks that end with their owner.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::task::JoinHandle;

use crate::connector::ProviderEvent;
use crate::hub::ProviderSink;

/// As often as the hub reads a terminal's preview.
const PRINTED_INTERVAL: Duration = Duration::from_secs(1);

/// Where a provider reports while it is on.
#[derive(Clone, Default)]
pub(crate) struct Reporter(Arc<Mutex<Option<ProviderSink>>>);

impl Reporter {
    pub(crate) fn set(&self, sink: Option<ProviderSink>) {
        *lock(&self.0) = sink;
    }

    pub(crate) fn emit(&self, event: ProviderEvent) {
        if let Some(sink) = lock(&self.0).as_ref() {
            sink.emit(event);
        }
    }
}

impl From<ProviderSink> for Reporter {
    fn from(sink: ProviderSink) -> Reporter {
        Reporter(Arc::new(Mutex::new(Some(sink))))
    }
}

/// Tells the hub which terminals printed, each at most once a second however often it prints:
/// the first mark after a quiet second goes at once and opens a second, and what is marked during
/// it goes when it ends, so the last output of a burst is never left untold.
#[derive(Clone)]
pub(crate) struct Printed {
    report: Reporter,
    second: Arc<Mutex<Second>>,
}

#[derive(Default)]
struct Second {
    open: bool,
    /// Bounded by the provider's terminals.
    marked: BTreeSet<String>,
}

impl Printed {
    pub(crate) fn new(report: Reporter) -> Printed {
        Printed {
            report,
            second: Arc::default(),
        }
    }

    /// `terminal`, in the provider's own ids, printed. Called inside the runtime.
    pub(crate) fn mark(&self, terminal: &str) {
        {
            let mut second = lock(&self.second);
            if second.open {
                if !second.marked.contains(terminal) {
                    second.marked.insert(terminal.to_owned());
                }
                return;
            }
            second.open = true;
        }
        self.report
            .emit(ProviderEvent::Printed(terminal.to_owned()));
        tokio::spawn(self.clone().tell_each_second());
    }

    /// Tells what each second marked as it ends, until a second marks nothing.
    async fn tell_each_second(self) {
        loop {
            tokio::time::sleep(PRINTED_INTERVAL).await;
            let marked = {
                let mut second = lock(&self.second);
                let marked = std::mem::take(&mut second.marked);
                second.open = !marked.is_empty();
                marked
            };
            if marked.is_empty() {
                return;
            }
            for terminal in marked {
                self.report.emit(ProviderEvent::Printed(terminal));
            }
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

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
