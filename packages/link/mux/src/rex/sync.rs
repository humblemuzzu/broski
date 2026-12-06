//! Keeping Broski's picture of Rex current. One control connection, reconnected with its token
//! (Rex keeps a dropped client for a minute, but its events are lost meanwhile), so every
//! connection reads every session's view and every terminal's facts afresh; the events keep the
//! picture from there. They arrive numbered without gaps: a gap means the picture can no longer
//! be trusted, and the connection starts over.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::{ProviderCaps, ReplyError};
use futures_util::future::join_all;
use futures_util::{stream, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tracing::debug;

use super::control::{self, Connected};
use super::events;
use super::facts::{self, Loaded};
use super::mirror::{SessionRef, View, ViewChange};
use super::rpc::{BlockAt, Rpc};
use super::wire::TERMINAL_CREATOR;
use super::{caps, Shared};

/// Rex drops a connection that sends no hello within 5 s.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
const BACKOFF_FIRST: Duration = Duration::from_millis(250);
const BACKOFF_MAX: Duration = Duration::from_secs(5);
/// A connection that served this long was a working one: when it drops, Rex is dialed again
/// soon. One that ends sooner (Rex cannot be read, its events have a gap) backs off further.
const HEALTHY: Duration = BACKOFF_MAX;
/// Terminals whose facts are read at once; each takes five local requests.
const READS_AT_ONCE: usize = 16;

#[derive(Deserialize)]
struct Bootstrap {
    attach_all: Sessions,
}

#[derive(Deserialize)]
struct Sessions {
    sessions: Option<Vec<SessionRef>>,
}

#[derive(Deserialize)]
struct Creators {
    creators: Vec<Creator>,
}

#[derive(Deserialize)]
struct Creator {
    name: String,
    api: Api,
}

#[derive(Deserialize)]
struct Api {
    #[serde(default)]
    methods: HashMap<String, Value>,
}

pub(super) async fn run(shared: Arc<Shared>) {
    let mut token: Option<String> = None;
    let mut backoff = BACKOFF_FIRST;
    loop {
        match control::connect(&shared.socket, token.as_deref(), HELLO_TIMEOUT).await {
            Ok(connected) => {
                token = Some(connected.reconnect_token.clone());
                let started = tokio::time::Instant::now();
                serve(&shared, connected).await;
                if started.elapsed() >= HEALTHY {
                    backoff = BACKOFF_FIRST;
                }
            }
            Err(why) => debug!(why, "Rex is out of reach"),
        }
        shared.lost();
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(BACKOFF_MAX);
    }
}

async fn serve(shared: &Arc<Shared>, connected: Connected) {
    let Connected {
        control,
        client_id,
        resumed,
        mut events,
        ..
    } = connected;
    if !resumed {
        shared.new_client().await;
    }
    shared.rpc.set(Some((control, client_id)));
    let (generation, caps) = match load(shared).await {
        Ok(loaded) => loaded,
        Err(error) => {
            debug!(message = error.message, "Rex could not be read");
            return;
        }
    };
    shared.connected(caps);
    let mut last = 0;
    while let Some(event) = events.recv().await {
        if event.seq != last + 1 {
            debug!(after = last, got = event.seq, "Rex's events have a gap");
            return;
        }
        last = event.seq;
        events::dispatch(shared, generation, event);
    }
}

/// Events for every session (block events included) without joining any: a session is
/// attached only while one of its terminals is open here.
async fn load(shared: &Arc<Shared>) -> Result<(u64, ProviderCaps), ReplyError> {
    let payload = json!({"event_scope": "all", "attach_session_ids": []});
    let (_, boot): (u64, Bootstrap) = shared.rpc.call_as("session.bootstrap", payload).await?;
    let caps = read_caps(shared).await;
    let generation = shared
        .mirror()
        .reset(boot.attach_all.sessions.unwrap_or_default());
    let sessions = shared.mirror().session_ids();
    let views = join_all(
        sessions
            .iter()
            .map(|session| read_view(shared, generation, session)),
    )
    .await;
    let added = views
        .into_iter()
        .flatten()
        .flat_map(|change| change.added)
        .collect();
    read_facts(shared, generation, added).await;
    Ok((generation, caps))
}

/// What the server's terminal blocks can do: a method it lacks turns its capability off, and every
/// one is off when the list cannot be read.
async fn read_caps(shared: &Shared) -> ProviderCaps {
    let listed = shared
        .rpc
        .call_as::<Creators>("block_creator.list", json!({}))
        .await;
    let methods = match listed {
        Ok((_, listed)) => listed
            .creators
            .into_iter()
            .find(|creator| creator.name == TERMINAL_CREATOR)
            .map(|creator| creator.api.methods)
            .unwrap_or_default(),
        Err(error) => {
            debug!(
                message = error.message,
                "Rex's terminal methods are unknown: what needs them is off"
            );
            HashMap::new()
        }
    };
    caps(|method| methods.contains_key(method))
}

/// The session's view applied when it is newer than the one held.
async fn read_view(shared: &Shared, generation: u64, session: &str) -> Option<ViewChange> {
    let read = shared
        .rpc
        .call_as::<View>("session.view", json!({"session_id": session}))
        .await;
    let (seq, view) = read
        .inspect_err(|error| debug!(message = error.message, "a Rex session view was not read"))
        .ok()?;
    let mut mirror = shared.mirror();
    if mirror.generation != generation {
        return None;
    }
    mirror.apply_view(session, view, seq)
}

/// Reads the facts of `blocks`, applied unless a newer connection started meanwhile; the blocks
/// whose facts were applied.
pub(super) async fn read_facts(
    shared: &Shared,
    generation: u64,
    blocks: Vec<String>,
) -> Vec<String> {
    let found: Vec<BlockAt> = {
        let mirror = shared.mirror();
        blocks.iter().filter_map(|block| mirror.at(block)).collect()
    };
    let loaded: Vec<(Loaded, BlockAt)> = stream::iter(found)
        .map(|at| read_one(Arc::clone(&shared.rpc), at))
        .buffer_unordered(READS_AT_ONCE)
        .collect()
        .await;
    let mut mirror = shared.mirror();
    if mirror.generation != generation {
        return Vec::new();
    }
    loaded
        .into_iter()
        .filter_map(|(loaded, at)| {
            loaded.apply(mirror.facts(&at.block)?);
            Some(at.block)
        })
        .collect()
}

async fn read_one(rpc: Arc<Rpc>, at: BlockAt) -> (Loaded, BlockAt) {
    (facts::read(&rpc, &at).await, at)
}

/// Reads a session's view again, coalescing changes that arrive meanwhile into one more read.
pub(super) fn refresh(shared: &Arc<Shared>, generation: u64, session: String) {
    if !shared.begin_refresh(generation, &session) {
        return;
    }
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        loop {
            reload(&shared, generation, &session).await;
            if shared.end_refresh(generation, &session) {
                break;
            }
        }
    });
}

/// A terminal Broski just made or brought back, reported before the call that did it answers: a
/// read of the view already on its way may have placed it, its facts still unread.
pub(super) async fn show(shared: &Shared, at: &BlockAt) {
    let generation = shared.mirror().generation;
    reload(shared, generation, &at.session).await;
    for block in read_facts(shared, generation, vec![at.block.clone()]).await {
        shared.report_terminal(&block);
    }
}

/// The session's view now, reported with the facts of every terminal it brought.
pub(super) async fn reload(shared: &Shared, generation: u64, session: &str) {
    let Some(change) = read_view(shared, generation, session).await else {
        return;
    };
    change
        .removed
        .iter()
        .for_each(|block| shared.removed(block));
    shared.report_groups();
    for block in read_facts(shared, generation, change.added).await {
        shared.report_terminal(&block);
    }
}
