//! What the hub was last told, so each batch of events reports only what changed: the first report
//! is a snapshot, and after it a status that changed alone travels as a status.

use std::collections::{HashMap, HashSet};

use broski_mux_proto::{Group, Terminal};

use super::events::Known;
use crate::connector::ProviderEvent;
use crate::hub::ProviderSink;

#[derive(Default)]
pub(super) struct Published {
    told: Option<(Vec<Group>, Vec<Terminal>)>,
}

impl Published {
    /// The provider has nothing while its core is away.
    pub(super) fn clear(sink: &ProviderSink) {
        sink.emit(ProviderEvent::Snapshot {
            groups: Vec::new(),
            terminals: Vec::new(),
        });
    }

    pub(super) fn publish(&mut self, known: &Known, sink: &ProviderSink) {
        let grouping = known.grouping();
        let terminals: Vec<Terminal> = known
            .records()
            .iter()
            .map(|record| record.terminal(grouping.of(&record.address)))
            .collect();
        let groups = grouping.groups;
        match &self.told {
            None => sink.emit(ProviderEvent::Snapshot {
                groups: groups.clone(),
                terminals: terminals.clone(),
            }),
            Some((told_groups, told_terminals)) => {
                if *told_groups != groups {
                    sink.emit(ProviderEvent::Groups(groups.clone()));
                }
                changes(told_terminals, &terminals, sink);
            }
        }
        self.told = Some((groups, terminals));
    }
}

fn changes(told: &[Terminal], now: &[Terminal], sink: &ProviderSink) {
    let before: HashMap<&str, &Terminal> = told
        .iter()
        .map(|terminal| (terminal.id.as_str(), terminal))
        .collect();
    for terminal in now {
        match before.get(terminal.id.as_str()) {
            Some(old) if *old == terminal => {}
            Some(old) if status_alone(old, terminal) => sink.emit(ProviderEvent::Status {
                terminal: terminal.id.clone(),
                status: terminal.status.clone(),
            }),
            _ => sink.emit(ProviderEvent::Upserted(Box::new(terminal.clone()))),
        }
    }
    let kept: HashSet<&str> = now.iter().map(|terminal| terminal.id.as_str()).collect();
    for gone in told.iter().filter(|old| !kept.contains(old.id.as_str())) {
        sink.emit(ProviderEvent::Removed(gone.id.clone()));
    }
}

fn status_alone(old: &Terminal, now: &Terminal) -> bool {
    let with_new_status = Terminal {
        status: now.status.clone(),
        ..old.clone()
    };
    with_new_status == *now
}
