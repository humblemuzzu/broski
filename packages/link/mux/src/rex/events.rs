//! Rex's events, in their order, applied to Broski's picture. Session events arrive wrapped in a
//! `session_event`, and a block's own events once more in a `block_event`. Events of a type
//! unknown here are skipped, as Rex asks.

use std::sync::Arc;

use serde_json::{json, Value};

use super::clipboard;
use super::control::Event;
use super::mirror::SessionRef;
use super::sync::{read_facts, refresh};
use super::wire::Tagged;
use super::Shared;

/// The terminal block's events that come from what its programs write (BEL, OSC 0/2, 7, 9, 9;4,
/// 52, 777, 7501, and a status a new prompt cleared). Rex streams a block's output only to a client
/// holding its stream, so for every other block these are the only signs that it printed.
const PRINTED_BY: [&str; 8] = [
    "bell",
    "clipboard_written",
    "desktop_notification",
    "program_status_changed",
    "program_status_removed",
    "progress_report",
    "pwd_changed",
    "title_changed",
];

#[derive(serde::Deserialize)]
struct Listed {
    sessions: Option<Vec<SessionRef>>,
}

pub(super) fn dispatch(shared: &Arc<Shared>, generation: u64, event: Event) {
    let Tagged { r#type, payload } = event.event;
    match r#type.as_str() {
        "session_created" => {
            let Some(created) = decode::<SessionRef>(&payload["session"]) else {
                return;
            };
            let session = created.session_id.clone();
            shared.mirror().add_session(created);
            shared.report_groups();
            refresh(shared, generation, session);
        }
        "session_destroyed" => {
            if let Some(session) = payload["session_id"].as_str() {
                let gone = shared.mirror().drop_session(session);
                gone.iter().for_each(|block| shared.removed(block));
                shared.report_groups();
            }
        }
        "session_moved" => reorder(shared, generation),
        "session_event" => session_event(shared, generation, &payload, event.seq),
        "event_dropped" => match payload["session_id"].as_str() {
            Some(session) => reread(shared, generation, session),
            None => reorder(shared, generation),
        },
        _ => {}
    }
}

fn session_event(shared: &Arc<Shared>, generation: u64, payload: &Value, seq: u64) {
    let (Some(session), Some(event)) = (
        payload["session_id"].as_str(),
        decode::<Tagged>(&payload["event"]),
    ) else {
        return;
    };
    let fields = &event.payload;
    let block = fields["block_id"].as_str().unwrap_or_default();
    match event.r#type.as_str() {
        "session_view_changed" => {
            let revision = fields["revision"].as_u64().unwrap_or(0);
            if shared.mirror().is_newer(session, revision) {
                refresh(shared, generation, session.to_owned());
            }
        }
        "block_event" => {
            let name = fields["name"].as_str().unwrap_or_default();
            let changed = shared
                .mirror()
                .block_event(block, name, fields["payload"].clone(), seq);
            if changed {
                shared.report_terminal(block);
            }
            if PRINTED_BY.contains(&name) && shared.mirror().at(block).is_some() {
                shared.printed.mark(block);
            }
            if let Some(reader) = clipboard::reader(name) {
                clipboard::copied(shared, block, reader, &fields["payload"]);
            }
        }
        "block_owner_changed" => {
            let owner = fields["owner"].as_str().map(str::to_owned);
            if let Some(facts) = shared.mirror().facts(block) {
                facts.owner.event(owner.clone(), seq);
            }
            shared.report_terminal(block);
            shared.owner_changed(block, owner);
        }
        "block_closed" => shared.forget(block),
        _ => {}
    }
}

/// Rex dropped an event of the session too large to send: its view and its terminals are read
/// again.
fn reread(shared: &Arc<Shared>, generation: u64, session: &str) {
    refresh(shared, generation, session.to_owned());
    let blocks = shared.mirror().blocks_of(session);
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        for block in read_facts(&shared, generation, blocks).await {
            shared.report_terminal(&block);
        }
    });
}

/// The order of sessions, which `session_moved` changed.
fn reorder(shared: &Arc<Shared>, generation: u64) {
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        let Ok((_, listed)) = shared
            .rpc
            .call_as::<Listed>("session.list", json!({}))
            .await
        else {
            return;
        };
        let mut mirror = shared.mirror();
        if mirror.generation == generation {
            mirror.order_sessions(&listed.sessions.unwrap_or_default());
            drop(mirror);
            shared.report_groups();
        }
    });
}

fn decode<T: serde::de::DeserializeOwned>(value: &Value) -> Option<T> {
    serde_json::from_value(value.clone()).ok()
}
