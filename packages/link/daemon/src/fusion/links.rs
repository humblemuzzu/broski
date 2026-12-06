//! Links each terminal to the conversation its program runs, as the bridge says: asked again soon
//! after the program in front, its agent or its status changes (a new program, a new session in
//! the same one, a turn starting), and every `SWEEP` for what changes without a sign, a few at a
//! time. The hub drops a link itself the moment another program is in front.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use broski_mux::{TerminalChange, TerminalWatch};
use broski_mux_proto::{LinkedSession, StatusState, Terminal};
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::Instant;

use super::locate::{self, Facts};
use super::Deps;

/// A program that just started settles before it is asked about: its register entry or link
/// comes a moment after it.
const SETTLE: Duration = Duration::from_millis(500);
const SWEEP: Duration = Duration::from_secs(10);
/// Questions out to the bridge at once.
const MAX_LOOKUPS: usize = 4;
const LOCATE_WAIT: Duration = Duration::from_secs(10);

type Answer = (String, u32, Option<Option<LinkedSession>>);

#[derive(Default)]
struct Links {
    /// What each terminal with a program in front was last seen with.
    seen: HashMap<String, (Facts, Option<StatusState>)>,
    due: HashMap<String, Instant>,
    asking: HashSet<String>,
    asked: u64,
}

pub(super) async fn run(
    deps: Arc<Deps>,
    mut terminals: TerminalWatch,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut links = Links::default();
    let now = Instant::now();
    for terminal in terminals.terminals() {
        links.note(terminal, now);
    }
    let mut lookups: JoinSet<Answer> = JoinSet::new();
    let mut sweep = tokio::time::interval_at(now + SWEEP, SWEEP);
    loop {
        links.ask_due(&deps, &mut lookups);
        let next = links.next_due(lookups.len());
        tokio::select! {
            changes = terminals.changes() => {
                for change in changes {
                    links.changed(&change);
                }
            }
            Some(Ok((terminal, pid, answer))) = lookups.join_next() => {
                links.asking.remove(&terminal);
                if let Some(linked) = answer {
                    deps.hub.set_link(&terminal, linked, pid);
                }
            }
            () = sleep_until(next), if next.is_some() => {}
            _ = sweep.tick() => links.sweep(),
            _ = crate::stop::stopped(&mut shutdown) => return,
        }
    }
}

async fn sleep_until(due: Option<Instant>) {
    if let Some(due) = due {
        tokio::time::sleep_until(due).await;
    }
}

impl Links {
    fn changed(&mut self, change: &TerminalChange) {
        match (&change.before, &change.after) {
            (_, Some(after)) => self.note(after, Instant::now()),
            (Some(gone), None) => self.forget(&gone.id),
            (None, None) => {}
        }
    }

    /// Asks about the terminal once it settles, when its program, agent or status is new.
    fn note(&mut self, terminal: &Terminal, now: Instant) {
        let Some(facts) = Facts::of(terminal) else {
            self.forget(&terminal.id);
            return;
        };
        let seen = (facts, terminal.status.as_ref().map(|status| status.state));
        if self.seen.get(&terminal.id) != Some(&seen) {
            self.seen.insert(terminal.id.clone(), seen);
            self.due.insert(terminal.id.clone(), now + SETTLE);
        }
    }

    fn forget(&mut self, terminal: &str) {
        self.seen.remove(terminal);
        self.due.remove(terminal);
    }

    /// Every terminal with a program in front is asked about again.
    fn sweep(&mut self) {
        let now = Instant::now();
        for terminal in self.seen.keys() {
            self.due.entry(terminal.clone()).or_insert(now);
        }
    }

    fn ask_due(&mut self, deps: &Arc<Deps>, lookups: &mut JoinSet<Answer>) {
        let now = Instant::now();
        while lookups.len() < MAX_LOOKUPS {
            let Some(terminal) = (self.due.iter())
                .filter(|(terminal, at)| **at <= now && !self.asking.contains(*terminal))
                .min_by_key(|(_, at)| **at)
                .map(|(terminal, _)| terminal.clone())
            else {
                return;
            };
            self.due.remove(&terminal);
            let Some((facts, _)) = self.seen.get(&terminal).cloned() else {
                continue;
            };
            self.asked += 1;
            let request = format!("l-{}", self.asked);
            let feed = deps.feed.clone();
            self.asking.insert(terminal.clone());
            lookups.spawn(async move {
                let answer = locate::locate(&feed, &request, &facts, LOCATE_WAIT).await;
                (terminal, facts.pid, answer)
            });
        }
    }

    /// When the next question is due, while there is room to ask it.
    fn next_due(&self, asking: usize) -> Option<Instant> {
        if asking >= MAX_LOOKUPS {
            return None;
        }
        (self.due.iter())
            .filter(|(terminal, _)| !self.asking.contains(*terminal))
            .map(|(_, at)| *at)
            .min()
    }
}
