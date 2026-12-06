//! The hub's terminals for a task in the daemon itself: the state at the start, then each change to
//! a terminal as the record before and after it. It reads the events every device session reads,
//! in order, and closes a gap the way a phone does, from the whole state.

use std::collections::BTreeMap;
use std::future::poll_fn;

use broski_mux_proto::{Event, FullState, Terminal};

use super::{MuxHub, Next, Subscription};

pub struct TerminalWatch {
    subscription: Subscription,
    terminals: BTreeMap<String, Terminal>,
}

/// One terminal's record before and after a change; `None` when it was not there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalChange {
    pub before: Option<Terminal>,
    pub after: Option<Terminal>,
}

impl MuxHub {
    pub fn watch_terminals(&self) -> TerminalWatch {
        let (state, subscription) = self.subscribe();
        TerminalWatch {
            subscription,
            terminals: by_id(state),
        }
    }
}

impl TerminalWatch {
    /// Every terminal as of the last change handed out.
    pub fn terminals(&self) -> impl Iterator<Item = &Terminal> {
        self.terminals.values()
    }

    pub fn terminal(&self, id: &str) -> Option<&Terminal> {
        self.terminals.get(id)
    }

    /// The next changes to terminals, waiting for an event that makes one.
    pub async fn changes(&mut self) -> Vec<TerminalChange> {
        loop {
            let changes = match poll_fn(|cx| self.subscription.poll_next(cx, |_| false)).await {
                Next::Event(json) => self.apply(decode(&json)),
                Next::Lagged => {
                    let resync = self.subscription.resync();
                    self.apply(decode(&resync))
                }
            };
            if !changes.is_empty() {
                return changes;
            }
        }
    }

    fn apply(&mut self, event: Event) -> Vec<TerminalChange> {
        match event {
            Event::TerminalUpserted(upserted) => {
                let after = upserted.terminal;
                let before = self.terminals.insert(after.id.clone(), after.clone());
                changed(before, Some(after))
            }
            Event::TerminalRemoved(removed) => {
                changed(self.terminals.remove(&removed.terminal), None)
            }
            Event::TerminalStatus(status) => {
                let Some(known) = self.terminals.get_mut(&status.terminal) else {
                    return Vec::new();
                };
                let before = known.clone();
                known.status = status.status;
                changed(Some(before), Some(known.clone()))
            }
            Event::Resync(state) => self.replace(state),
            Event::ProvidersChanged(_)
            | Event::GroupsChanged(_)
            | Event::Previews(_)
            | Event::Clipboard(_) => Vec::new(),
        }
    }

    fn replace(&mut self, state: FullState) -> Vec<TerminalChange> {
        let mut before = std::mem::replace(&mut self.terminals, by_id(state));
        let mut changes: Vec<TerminalChange> = self
            .terminals
            .values()
            .flat_map(|after| changed(before.remove(&after.id), Some(after.clone())))
            .collect();
        changes.extend(before.into_values().map(|gone| TerminalChange {
            before: Some(gone),
            after: None,
        }));
        changes
    }
}

fn changed(before: Option<Terminal>, after: Option<Terminal>) -> Vec<TerminalChange> {
    if before == after {
        return Vec::new();
    }
    vec![TerminalChange { before, after }]
}

fn by_id(state: FullState) -> BTreeMap<String, Terminal> {
    state
        .terminals
        .into_iter()
        .map(|terminal| (terminal.id.clone(), terminal))
        .collect()
}

fn decode(json: &[u8]) -> Event {
    serde_json::from_slice(json).expect("the hub's own events decode")
}
