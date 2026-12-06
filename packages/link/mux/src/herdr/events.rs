//! herdr-core's terminals as its event stream leaves them: the subscription's snapshot, then each
//! `event` applied in `seq` order, a `missed` taking a fresh snapshot. The stream's bytes are JSON
//! lines split anywhere across frames. Kept are the live terminals of this machine, what
//! `terminal.list` shows by default: a finished one leaves (an attach to it learns how it ended from
//! its CLOSE), and those of other machines this core added (`machine/t7`) never come in. Documents
//! other than the app's are ignored.

use serde::Deserialize;
use serde_json::Value;
use tracing::debug;

use super::layout::{Grouping, Layout, DOCUMENT};
use super::record::Record;
use super::wire::MAX_PAYLOAD;

/// Longest event line: a `missed` carries every terminal at once.
const MAX_LINE: usize = MAX_PAYLOAD;

/// The bytes of an event stream, cut back into lines.
#[derive(Default)]
pub(super) struct Lines {
    partial: Vec<u8>,
}

#[derive(Debug)]
pub(super) struct LineTooLong;

impl Lines {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<Vec<Vec<u8>>, LineTooLong> {
        let mut lines = Vec::new();
        let mut rest = bytes;
        while let Some(at) = rest.iter().position(|byte| *byte == b'\n') {
            self.partial.extend_from_slice(&rest[..at]);
            lines.push(std::mem::take(&mut self.partial));
            rest = &rest[at + 1..];
        }
        if self.partial.len() + rest.len() > MAX_LINE {
            return Err(LineTooLong);
        }
        self.partial.extend_from_slice(rest);
        Ok(lines)
    }
}

/// What the session does after a line: read the app's document again, or tell the streams of a
/// terminal its grid changed.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Effect {
    ReadLayout,
    Resized {
        terminal: String,
        cols: u16,
        rows: u16,
    },
}

#[derive(Deserialize)]
struct Notification {
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Default)]
pub(super) struct Known {
    /// In herdr-core's order.
    terminals: Vec<Record>,
    pub(super) layout: Layout,
    seq: u64,
}

impl Known {
    /// A snapshot (`events.subscribe`'s answer, a `missed`) replacing everything.
    pub(super) fn replace(&mut self, seq: u64, terminals: &Value) {
        self.seq = seq;
        self.terminals = terminals
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(read_record)
            .filter(|record| record.state == "live" && !Record::is_remote(&record.address))
            .collect();
    }

    pub(super) fn grid(&self, terminal: &str) -> Option<(u16, u16)> {
        let record = self.find(terminal)?;
        Some((record.cols, record.rows))
    }

    pub(super) fn grouping(&self) -> Grouping {
        self.layout.group(&self.terminals)
    }

    pub(super) fn records(&self) -> &[Record] {
        &self.terminals
    }

    /// One line of the event stream.
    pub(super) fn apply(&mut self, line: &[u8]) -> Option<Effect> {
        let notification: Notification = match serde_json::from_slice(line) {
            Ok(notification) => notification,
            Err(error) => {
                debug!(%error, "an event line herdr-core sent is not JSON-RPC");
                return None;
            }
        };
        let params = notification.params;
        let seq = params["seq"].as_u64().unwrap_or_default();
        match notification.method.as_str() {
            "missed" => {
                self.replace(seq, &params["terminals"]);
                Some(Effect::ReadLayout)
            }
            "event" if seq > self.seq => {
                self.seq = seq;
                self.event(&params)
            }
            _ => None,
        }
    }

    fn event(&mut self, params: &Value) -> Option<Effect> {
        let data = &params["data"];
        let kind = params["type"].as_str().unwrap_or_default();
        if kind == "doc" {
            let here = params["machine"].as_str().is_none();
            return (here && data["name"] == DOCUMENT).then_some(Effect::ReadLayout);
        }
        let address = params["terminal"]
            .as_str()
            .filter(|address| !Record::is_remote(address))?;
        match kind {
            "created" | "restarted" => self.upsert(read_record(data)?),
            "removed" | "finished" => self.terminals.retain(|record| record.address != address),
            "labels" => {
                let known = self.find_mut(address).is_some();
                match data.get("record").filter(|_| !known) {
                    Some(record) => self.upsert(read_record(record)?),
                    None => self.find_mut(address)?.labels = labels(data),
                }
            }
            "size" => return self.resized(address, data),
            _ => changed(self.find_mut(address)?, kind, data),
        }
        None
    }

    fn resized(&mut self, address: &str, data: &Value) -> Option<Effect> {
        let side = |key: &str| data[key].as_u64().and_then(|n| u16::try_from(n).ok());
        let (cols, rows) = (side("cols")?, side("rows")?);
        let record = self.find_mut(address)?;
        (record.cols, record.rows) = (cols, rows);
        Some(Effect::Resized {
            terminal: address.to_owned(),
            cols,
            rows,
        })
    }

    fn upsert(&mut self, record: Record) {
        if record.state != "live" {
            self.terminals
                .retain(|known| known.address != record.address);
            return;
        }
        match self.find_mut(&record.address) {
            Some(known) => *known = record,
            None => self.terminals.push(record),
        }
    }

    fn find(&self, address: &str) -> Option<&Record> {
        self.terminals
            .iter()
            .find(|record| record.address == address)
    }

    fn find_mut(&mut self, address: &str) -> Option<&mut Record> {
        self.terminals
            .iter_mut()
            .find(|record| record.address == address)
    }
}

/// The change one event makes to a record it names (herdr-core's `schema/README.md`, Events).
fn changed(record: &mut Record, kind: &str, data: &Value) {
    match kind {
        "status" => {
            if let Some(status) = data.get("status") {
                record.status = serde_json::from_value(status.clone()).ok();
            }
            if let Some(at) = data["status_ms"].as_u64() {
                record.status_ms = Some(at);
            }
        }
        "title" => {
            if let Some(title) = data["title"].as_str() {
                title.clone_into(&mut record.title);
            }
        }
        "foreground" => record.foreground = serde_json::from_value(data.clone()).ok(),
        // A kept terminal stays live, waiting for its new shell.
        "lost" => record.foreground = None,
        _ => {}
    }
}

fn labels(data: &Value) -> serde_json::Map<String, Value> {
    data["labels"].as_object().cloned().unwrap_or_default()
}

fn read_record(value: &Value) -> Option<Record> {
    match serde_json::from_value(value.clone()) {
        Ok(record) => Some(record),
        Err(error) => {
            debug!(%error, "a terminal record herdr-core sent is not one");
            None
        }
    }
}
