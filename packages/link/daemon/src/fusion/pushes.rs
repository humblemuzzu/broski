//! The terminals' own alerts. Each status a terminal enters that has one waits `grace` before it
//! goes, so the bridge's report of the same moment is in first, and goes only if the terminal is
//! still in it and its linked conversation is not one the bridge alerts about itself.

use std::collections::HashMap;
use std::sync::Arc;

use broski_mux::{TerminalChange, TerminalWatch};
use tokio::sync::watch;
use tokio::time::Instant;

use super::episodes::{self, Sent, TerminalAlert};
use super::Deps;
use crate::clock;
use crate::push::{policy, Kind};

struct Pushes {
    /// One alert waiting per terminal, the newest: a later status replaces an earlier one unsent.
    pending: HashMap<String, (Instant, TerminalAlert)>,
    /// The ask each terminal was alerted for and is still in, so leaving it can resolve it.
    asked: HashMap<String, Sent>,
    debounce: policy::Debounce,
}

pub(super) async fn run(
    deps: Arc<Deps>,
    mut terminals: TerminalWatch,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut pushes = Pushes {
        pending: HashMap::new(),
        asked: HashMap::new(),
        debounce: policy::Debounce::default(),
    };
    loop {
        let due = pushes.pending.values().map(|(due, _)| *due).min();
        tokio::select! {
            changes = terminals.changes() => {
                for change in changes {
                    pushes.changed(&deps, &change).await;
                }
            }
            () = sleep_until(due), if due.is_some() => pushes.send_due(&deps, &terminals).await,
            _ = crate::stop::stopped(&mut shutdown) => return,
        }
    }
}

async fn sleep_until(due: Option<Instant>) {
    if let Some(due) = due {
        tokio::time::sleep_until(due).await;
    }
}

impl Pushes {
    async fn changed(&mut self, deps: &Deps, change: &TerminalChange) {
        if let (Some(before), Some(episode)) = (&change.before, episodes::unblocked(change)) {
            self.unblocked(deps, &before.id, &episode).await;
        }
        if let Some(alert) = episodes::alert(change) {
            let due = Instant::now() + deps.durations.terminal_alert_grace;
            self.pending.insert(alert.terminal.clone(), (due, alert));
        }
        if let (Some(gone), None) = (&change.before, &change.after) {
            self.pending.remove(&gone.id);
        }
    }

    /// An ask the terminal no longer waits on: an alert still waiting is dropped, one that went is
    /// taken down.
    async fn unblocked(&mut self, deps: &Deps, terminal: &str, episode: &str) {
        if self
            .pending
            .get(terminal)
            .is_some_and(|(_, alert)| alert.episode == episode)
        {
            self.pending.remove(terminal);
        }
        if !self
            .asked
            .get(terminal)
            .is_some_and(|sent| sent.episode == episode)
        {
            return;
        }
        if let Some(sent) = self.asked.remove(terminal) {
            let resolved = episodes::resolved(&sent, clock::unix_ms());
            deps.pusher().resolved(&resolved).await;
        }
    }

    async fn send_due(&mut self, deps: &Deps, terminals: &TerminalWatch) {
        let now = Instant::now();
        let due: Vec<String> = (self.pending.iter())
            .filter(|(_, (at, _))| *at <= now)
            .map(|(terminal, _)| terminal.clone())
            .collect();
        for terminal in due {
            let Some((_, alert)) = self.pending.remove(&terminal) else {
                continue;
            };
            let Some(record) = terminals.terminal(&terminal) else {
                continue;
            };
            if episodes::current(record).as_deref() != Some(alert.episode.as_str()) {
                continue;
            }
            let linked = record.linked.as_ref();
            let reported = linked
                .is_some_and(|linked| deps.runs.reported(&linked.backend, &linked.session_id, now));
            if reported {
                continue;
            }
            let event = episodes::event(&alert, linked);
            let finished = deps.durations.push_debounce;
            let pushed = deps
                .pusher()
                .alert(&event, &mut self.debounce, finished)
                .await;
            if pushed && alert.kind == Kind::Attention {
                self.asked.insert(terminal, episodes::sent(&alert, linked));
            }
        }
    }
}
