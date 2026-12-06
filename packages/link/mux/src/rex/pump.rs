//! A block's data connection over its life: opened with a ticket, read into the tap, resumed
//! with the exact count of bytes used when it drops, opened afresh (and every viewer repainted)
//! when Rex asks to start over, and ended with 1000 when the last attach lets go, since any other
//! close leaves Rex holding the stream a minute for a resume.

use std::sync::Arc;
use std::time::{Duration, Instant};

use broski_mux_proto::{ReplyError, CLOSE_PROVIDER_GONE, CLOSE_UNSUPPORTED};
use serde_json::json;
use tokio::sync::oneshot;
use tokio::sync::oneshot::error::TryRecvError;
use tracing::debug;

use super::data::{
    self, End, Opened, Ticket, CLOSE_BLOCK_CLOSED, CLOSE_START_OVER, CLOSE_UNAVAILABLE,
};
use super::rpc::BlockAt;
use super::stream::Parser;
use super::tap::Core;
use super::wire::{offline, TERMINAL_SUBPROTOCOL};
use super::Shared;

/// Streams in a row that end at once bringing nothing, or attempts to open one, before the
/// block is given up.
const MAX_FAILURES: u32 = 3;
const RETRY_PAUSE: Duration = Duration::from_millis(250);
/// A stream that lasted this long ended for a reason of its own, not as part of a failing run.
const STABLE: Duration = Duration::from_secs(10);

pub(super) async fn connect(shared: &Shared, at: &BlockAt) -> Result<Opened, ReplyError> {
    let payload = json!({
        "session_id": at.session,
        "block_id": at.block,
        "data_ref_id": "terminal",
        "subprotocol": TERMINAL_SUBPROTOCOL,
    });
    let (_, ticket): (u64, Ticket) = shared.rpc.call_as("data.connect", payload).await?;
    data::hello(&shared.socket, TERMINAL_SUBPROTOCOL, &ticket.ticket)
        .await
        .map_err(offline)
}

/// Reads the block's stream until the last attach lets go, resuming a dropped connection and
/// starting over when Rex asks.
pub(super) async fn run(core: Arc<Core>, mut opened: Opened, mut stop: oneshot::Receiver<()>) {
    let mut parser = Parser::new(opened.nonce);
    let mut used = 0u64;
    let mut failures = 0;
    loop {
        let opened_at = Instant::now();
        let (end, read) = tokio::select! {
            _ = &mut stop => return data::finish(&mut opened.socket).await,
            ended = read(&core, &mut opened, &mut parser, &mut used) => ended,
        };
        let resumable = match end {
            End::Closed(1000 | CLOSE_BLOCK_CLOSED) => return core.ended(),
            End::Closed(CLOSE_UNAVAILABLE) => return core.gone(CLOSE_UNSUPPORTED),
            End::Closed(CLOSE_START_OVER) => false,
            End::Closed(_) | End::Dropped => true,
        };
        failures = if read || opened_at.elapsed() >= STABLE {
            0
        } else {
            failures + 1
        };
        if failures >= MAX_FAILURES {
            return core.gone(CLOSE_PROVIDER_GONE);
        }
        tokio::time::sleep(RETRY_PAUSE * failures).await;
        let resumed = if resumable {
            data::resume(&core.shared.socket, &opened.token, used)
                .await
                .ok()
        } else {
            None
        };
        opened = match resumed {
            Some(resumed) => resumed,
            None => match start_over(&core).await {
                Some(fresh) => {
                    (parser, used) = (Parser::new(fresh.nonce), 0);
                    core.repaint();
                    fresh
                }
                None => return core.gone(CLOSE_PROVIDER_GONE),
            },
        };
        if !matches!(stop.try_recv(), Err(TryRecvError::Empty)) {
            return data::finish(&mut opened.socket).await;
        }
    }
}

/// Reads until the stream ends; `true` when it brought output.
async fn read(
    core: &Core,
    opened: &mut Opened,
    parser: &mut Parser,
    used: &mut u64,
) -> (End, bool) {
    let mut read = false;
    loop {
        match data::next(&mut opened.socket).await {
            Ok(bytes) => {
                *used += bytes.len() as u64;
                read = true;
                core.apply(parser.feed(&bytes));
            }
            Err(end) => return (end, read),
        }
    }
}

/// A new stream with a new ticket, unless that keeps failing.
async fn start_over(core: &Core) -> Option<Opened> {
    for attempt in 1..=MAX_FAILURES {
        match connect(&core.shared, &core.at).await {
            Ok(fresh) => return Some(fresh),
            Err(error) => debug!(message = error.message, "a Rex data stream did not reopen"),
        }
        tokio::time::sleep(RETRY_PAUSE * attempt).await;
    }
    None
}
