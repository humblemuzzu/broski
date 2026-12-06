//! Every provider's groups and terminals, already normalized, with what they cost encoded. A record
//! is admitted only while the whole state still fits one message from the machine.

use std::collections::BTreeMap;

use broski_mux_proto::limits::{MAX_GROUPS, MAX_MACHINE_CONTROL_BYTES, MAX_TERMINALS};
use broski_mux_proto::{Group, LinkedSession, Status, Terminal};
use serde::Serialize;
use tracing::warn;

/// Room kept for the providers (at most 16, every string of theirs cut to 256 characters) and the
/// message around the state; groups and terminals share the rest.
const PROVIDERS_AND_ENVELOPE: usize = 64 * 1024;
pub(super) const RECORDS_BUDGET: usize = MAX_MACHINE_CONTROL_BYTES - PROVIDERS_AND_ENVELOPE;

struct Record<T> {
    value: T,
    /// Encoded, with the comma that separates it from the next.
    bytes: usize,
    order: u64,
}

#[derive(Default)]
pub(super) struct Records {
    groups: BTreeMap<String, Record<Group>>,
    terminals: BTreeMap<String, Record<Terminal>>,
    bytes: usize,
    next_order: u64,
}

impl Records {
    /// The terminal as stored when it changed something, `None` when it was the same or refused.
    pub(super) fn upsert_terminal(&mut self, terminal: Terminal) -> Option<Terminal> {
        let old = self.terminals.get(&terminal.id);
        if old.is_some_and(|old| old.value == terminal) {
            return None;
        }
        if old.is_none() && self.terminals.len() >= MAX_TERMINALS {
            warn!(terminal = %terminal.id, "terminal left out: the machine reports {MAX_TERMINALS} already");
            return None;
        }
        let (old_bytes, order) = old.map_or((0, None), |old| (old.bytes, Some(old.order)));
        let Some(bytes) = self.admit(old_bytes, &terminal) else {
            warn!(terminal = %terminal.id, "terminal left out: the state would not fit one message");
            return None;
        };
        let order = order.unwrap_or_else(|| self.order());
        let id = terminal.id.clone();
        let record = Record {
            value: terminal.clone(),
            bytes,
            order,
        };
        self.terminals.insert(id, record);
        Some(terminal)
    }

    pub(super) fn has_terminal(&self, id: &str) -> bool {
        self.terminals.contains_key(id)
    }

    pub(super) fn remove_terminal(&mut self, id: &str) -> bool {
        let Some(old) = self.terminals.remove(id) else {
            return false;
        };
        self.bytes -= old.bytes;
        true
    }

    /// A provider's report of a live terminal keeps the link the record has while the same process
    /// group is in front: a provider knows nothing of links, and its snapshots replace whole records.
    pub(super) fn carry_link(&self, terminal: &mut Terminal) {
        let Some(old) = self.terminals.get(&terminal.id) else {
            return;
        };
        let pid = terminal.foreground_pid();
        if pid.is_some() && terminal.exited.is_none() && old.value.foreground_pid() == pid {
            terminal.linked.clone_from(&old.value.linked);
        }
    }

    /// The terminal as stored when the link changed it. Only while `pid` is still in front: an
    /// answer about a process that has gone since it was asked for names nothing there now.
    pub(super) fn set_link(
        &mut self,
        id: &str,
        linked: Option<LinkedSession>,
        pid: u32,
    ) -> Option<Terminal> {
        let old = self.terminals.get(id)?;
        if old.value.foreground_pid() != Some(pid) || old.value.linked == linked {
            return None;
        }
        let mut terminal = old.value.clone();
        terminal.linked = linked;
        self.upsert_terminal(terminal)
    }

    pub(super) fn set_status(&mut self, id: &str, status: Option<Status>) -> bool {
        let Some(old) = self.terminals.get(id) else {
            return false;
        };
        if old.value.status == status {
            return false;
        }
        let mut terminal = old.value.clone();
        terminal.status = status;
        self.upsert_terminal(terminal).is_some()
    }

    /// The provider's groups after the change, `None` when nothing changed. Groups past the bounds
    /// are left out, the first ones kept.
    pub(super) fn replace_groups(
        &mut self,
        provider: &str,
        groups: Vec<Group>,
    ) -> Option<Vec<Group>> {
        if self.groups_of(provider) == groups {
            return None;
        }
        for id in ids(&self.groups, provider) {
            let old = self.groups.remove(&id).expect("listed");
            self.bytes -= old.bytes;
        }
        for group in groups {
            if self.groups.len() >= MAX_GROUPS {
                warn!(
                    provider,
                    "groups left out: the machine reports {MAX_GROUPS} already"
                );
                break;
            }
            let Some(bytes) = self.admit(0, &group) else {
                warn!(
                    provider,
                    "groups left out: the state would not fit one message"
                );
                break;
            };
            let order = self.order();
            let record = Record {
                value: group.clone(),
                bytes,
                order,
            };
            self.groups.insert(group.id.clone(), record);
        }
        Some(self.groups_of(provider))
    }

    pub(super) fn terminal_ids(&self, provider: &str) -> Vec<String> {
        ids(&self.terminals, provider)
    }

    pub(super) fn groups_of(&self, provider: &str) -> Vec<Group> {
        sorted(of(&self.groups, provider).map(|(_, record)| record))
    }

    pub(super) fn groups(&self) -> Vec<Group> {
        sorted(self.groups.values())
    }

    pub(super) fn terminals(&self) -> Vec<Terminal> {
        sorted(self.terminals.values())
    }

    pub(super) fn count_terminals(&self, provider: &str) -> usize {
        of(&self.terminals, provider).count()
    }

    /// What `value` costs if it fits in place of a record of `old` bytes.
    fn admit<T: Serialize>(&mut self, old: usize, value: &T) -> Option<usize> {
        let bytes = serde_json::to_vec(value).map_or(usize::MAX, |json| json.len() + 1);
        let total = (self.bytes - old).checked_add(bytes)?;
        (total <= RECORDS_BUDGET).then(|| {
            self.bytes = total;
            bytes
        })
    }

    fn order(&mut self) -> u64 {
        self.next_order += 1;
        self.next_order
    }
}

/// Provider ids never contain `/`, so every id of one provider sorts under `<provider>/`.
fn of<'a, T>(
    records: &'a BTreeMap<String, Record<T>>,
    provider: &str,
) -> impl Iterator<Item = (&'a String, &'a Record<T>)> + 'a {
    let prefix = format!("{provider}/");
    records
        .range(prefix.clone()..)
        .take_while(move |(id, _)| id.starts_with(&prefix))
}

fn ids<T>(records: &BTreeMap<String, Record<T>>, provider: &str) -> Vec<String> {
    of(records, provider).map(|(id, _)| id.clone()).collect()
}

fn sorted<'a, T: Clone + 'a>(records: impl Iterator<Item = &'a Record<T>>) -> Vec<T> {
    let mut all: Vec<&Record<T>> = records.collect();
    all.sort_by_key(|record| record.order);
    all.into_iter().map(|record| record.value.clone()).collect()
}
