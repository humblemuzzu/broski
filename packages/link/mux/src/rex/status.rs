//! A Rex terminal's agent status: the OSC 7501 records its programs reported, kept per record id
//! from `program_status` answers and `program_status_changed`/`_removed` events, newest winning.

use std::collections::BTreeMap;

use broski_mux_proto::{Status, StatusState};
use serde::Deserialize;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

use crate::connector::SendOutcome;

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Record {
    /// Left out for the root record.
    pub id: Option<String>,
    pub state: String,
    pub kind: Option<String>,
    pub progress: Option<i64>,
    pub app: Option<String>,
    pub effective_app: Option<String>,
    pub title: Option<String>,
    pub msg: Option<String>,
    pub updated_at: String,
}

#[derive(Default)]
pub(super) struct StatusBook {
    /// Each record with the `seq` that set it.
    records: BTreeMap<String, (u64, Record)>,
    /// Records an event removed, with its `seq`, so an older answer cannot bring them back.
    removed: BTreeMap<String, u64>,
    /// The newest answer applied: every event up to it is already in the book.
    read_seq: u64,
}

impl StatusBook {
    pub(super) fn read(&mut self, records: Vec<Record>, seq: u64) {
        if seq < self.read_seq {
            return;
        }
        self.read_seq = seq;
        self.records.retain(|_, (at, _)| *at > seq);
        self.removed.retain(|_, at| *at > seq);
        for record in records {
            let id = record.id.clone().unwrap_or_default();
            if !self.records.contains_key(&id) && !self.removed.contains_key(&id) {
                self.records.insert(id, (seq, record));
            }
        }
    }

    pub(super) fn changed(&mut self, id: String, record: Record, seq: u64) {
        if seq > self.read_seq && self.records.get(&id).is_none_or(|(at, _)| *at < seq) {
            self.removed.remove(&id);
            self.records.insert(id, (seq, record));
        }
    }

    pub(super) fn removed(&mut self, ids: Vec<String>, seq: u64) {
        if seq <= self.read_seq {
            return;
        }
        for id in ids {
            self.records.remove(&id);
            self.removed.insert(id, seq);
        }
    }

    /// The record that matters most: blocked, then error, then working, then done, then idle;
    /// the newest among equals.
    pub(super) fn chosen(&self) -> Option<Status> {
        self.records
            .values()
            .map(|(_, record)| record)
            .max_by_key(|record| (urgency(state_of(&record.state)), at_ms(&record.updated_at)))
            .map(status)
    }
}

/// `require_idle` on what the terminal's programs report now.
pub(super) fn gate(records: &[Record]) -> Option<SendOutcome> {
    let states: Vec<StatusState> = records
        .iter()
        .map(|record| state_of(&record.state))
        .collect();
    if states.contains(&StatusState::Blocked) {
        Some(SendOutcome::Blocked)
    } else if states.contains(&StatusState::Working) {
        Some(SendOutcome::Busy)
    } else {
        None
    }
}

fn status(record: &Record) -> Status {
    Status {
        state: state_of(&record.state),
        kind: record.kind.clone(),
        progress: record
            .progress
            .map(|progress| u8::try_from(progress.clamp(0, 100)).expect("clamped to 0..=100")),
        app: record.effective_app.clone().or_else(|| record.app.clone()),
        title: record.title.clone(),
        msg: record.msg.clone(),
        at_ms: at_ms(&record.updated_at),
    }
}

/// Rex: treat a state you don't know as idle.
fn state_of(state: &str) -> StatusState {
    match state {
        "working" => StatusState::Working,
        "blocked" => StatusState::Blocked,
        "done" => StatusState::Done,
        "error" => StatusState::Error,
        _ => StatusState::Idle,
    }
}

fn urgency(state: StatusState) -> u8 {
    match state {
        StatusState::Blocked => 4,
        StatusState::Error => 3,
        StatusState::Working => 2,
        StatusState::Done => 1,
        StatusState::Idle => 0,
    }
}

fn at_ms(rfc3339: &str) -> u64 {
    OffsetDateTime::parse(rfc3339, &Rfc3339)
        .ok()
        .and_then(|at| u64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: Option<&str>, state: &str, at: &str) -> Record {
        Record {
            id: id.map(str::to_owned),
            state: state.to_owned(),
            kind: None,
            progress: Some(140),
            app: Some("claude".to_owned()),
            effective_app: None,
            title: None,
            msg: None,
            updated_at: at.to_owned(),
        }
    }

    #[test]
    fn the_most_urgent_record_speaks_for_the_terminal() {
        let mut book = StatusBook::default();
        book.read(
            vec![
                record(None, "working", "2026-12-06T10:00:00Z"),
                record(Some("task"), "blocked", "2026-12-06T09:00:00.5+01:00"),
            ],
            3,
        );
        let status = book.chosen().expect("a status");
        assert_eq!(status.state, StatusState::Blocked);
        assert_eq!(status.at_ms, 1_796_544_000_500);
        assert_eq!(
            (status.progress, status.app.as_deref()),
            (Some(100), Some("claude"))
        );
        assert_eq!(
            gate(&[record(None, "working", "")]),
            Some(SendOutcome::Busy)
        );
    }

    #[test]
    fn an_answer_older_than_an_event_keeps_what_the_event_said() {
        let mut book = StatusBook::default();
        book.changed(
            String::new(),
            record(None, "working", "2026-12-06T10:00:01Z"),
            9,
        );
        book.removed(vec!["task".to_owned()], 10);
        book.read(
            vec![
                record(None, "idle", "2026-12-06T10:00:00Z"),
                record(Some("task"), "blocked", "2026-12-06T10:00:00Z"),
            ],
            8,
        );
        assert_eq!(
            book.chosen().map(|status| status.state),
            Some(StatusState::Working)
        );
        book.changed(String::new(), record(None, "done", ""), 7);
        assert_eq!(
            book.chosen().map(|status| status.state),
            Some(StatusState::Working),
            "an event the answer already held changes nothing"
        );
    }
}
