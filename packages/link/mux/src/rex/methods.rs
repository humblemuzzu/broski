//! The calls a phone makes on a Rex terminal without attaching to it: send, read, interrupt,
//! create, close and undo.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use broski_mux_proto::{ErrorKind, ReplyError, SendGate};
use serde::Deserialize;
use serde_json::json;

use super::facts::StatusReply;
use super::lane::gone;
use super::mirror::SessionRef;
use super::rpc::BlockAt;
use super::status;
use super::sync::show;
use super::wire::{offline, TERMINAL_FLAVOR};
use super::{paint, Shared};
use crate::connector::{CreateRequest, SendOutcome, SendRequest};

/// Where a terminal opens when the phone names no group: a session of Broski's own, made the
/// first time, so the person's sessions only change when they asked for it.
const SESSION_LABEL: &str = "Broski";
/// Rex holds a block closed with `undoable` for about a minute.
const UNDO_MAX: Duration = Duration::from_secs(60);
const CTRL_C: u8 = 0x03;

#[derive(Deserialize)]
struct NewWindow {
    block_ids: Option<Vec<Option<String>>>,
}

#[derive(Deserialize)]
struct Created {
    session_id: String,
    initial_windows: Option<Vec<NewWindow>>,
}

#[derive(Deserialize)]
struct Reopened {
    session_id: Option<String>,
    block_id: Option<String>,
}

/// Rex has no human-typing signal, so `respect_human` cannot be honoured; `require_idle` goes by
/// what the terminal's programs report now. The text goes as the program's paste and Enter as a
/// carriage return, in the block's line so no other input from Broski splits them.
pub(super) async fn send(
    shared: &Shared,
    at: &BlockAt,
    request: SendRequest,
) -> Result<SendOutcome, ReplyError> {
    match request.gate {
        SendGate::RespectHuman => return Ok(SendOutcome::Unsupported),
        SendGate::RequireIdle => {
            let (_, reply): (u64, StatusReply) =
                shared.rpc.terminal(at, "program_status", json!({})).await?;
            if let Some(refused) = status::gate(&reply.records) {
                return Ok(refused);
            }
        }
    }
    let written = shared.lane(at).paste(request.text, request.submit)?;
    written.await.unwrap_or_else(|_| Err(gone()))?;
    Ok(SendOutcome::Sent)
}

pub(super) async fn interrupt(shared: &Shared, at: &BlockAt) -> Result<(), ReplyError> {
    let written = shared.lane(at).text_written(vec![CTRL_C])?;
    written.await.unwrap_or_else(|_| Err(gone()))
}

pub(super) async fn read_screen(
    shared: &Shared,
    at: &BlockAt,
    lines: u32,
) -> Result<String, ReplyError> {
    if lines == 0 {
        let (_, rows, _) = shared.grid_of(&at.block);
        return paint::screen(&shared.rpc, at, rows).await;
    }
    paint::text(&shared.rpc, at, lines).await
}

/// A new window, kept in the background, in the session the group names (the session itself or
/// the one holding the window), else in Broski's own session. A command runs as the flavor's
/// `command`, through the person's shell.
pub(super) async fn create(
    shared: &Arc<Shared>,
    request: CreateRequest,
) -> Result<String, ReplyError> {
    let mut options = json!({"cwd": request.cwd});
    if let Some(argv) = request.argv {
        options["command"] = json!(argv);
    }
    let layout = json!({"block": {"flavor": TERMINAL_FLAVOR, "options": options}});
    let session = match &request.group {
        Some(group) => Some(shared.mirror().session_of_group(group).ok_or_else(|| {
            ReplyError::new(ErrorKind::NotFound, format!("no Rex group {group}"))
        })?),
        None => shared.mirror().session_labelled(SESSION_LABEL),
    };
    let (session, block) = match session {
        Some(session) => {
            let payload = json!({"session_id": session, "layout": layout, "focus": false});
            let (_, made): (u64, NewWindow) =
                shared.rpc.call_as("session.new_window", payload).await?;
            (session, first_block(Some(vec![made])))
        }
        None => {
            let payload = json!({"label": SESSION_LABEL, "initial_windows": [{"layout": layout}]});
            let (_, made): (u64, Created) = shared.rpc.call_as("session.create", payload).await?;
            shared.mirror().add_session(SessionRef {
                session_id: made.session_id.clone(),
                label: SESSION_LABEL.to_owned(),
            });
            (made.session_id, first_block(made.initial_windows))
        }
    };
    let block = block.ok_or_else(|| offline("the new window holds no terminal"))?;
    show(
        shared,
        &BlockAt {
            session,
            block: block.clone(),
        },
    )
    .await;
    Ok(block)
}

fn first_block(windows: Option<Vec<NewWindow>>) -> Option<String> {
    windows?
        .into_iter()
        .find_map(|window| window.block_ids?.into_iter().flatten().next())
}

/// With `undo_secs`, the close is one Rex can undo: Broski stays attached to the session that
/// long (Rex frees a held block when its client leaves the session), and the terminal stays in
/// the list with `undo_until_ms` until then.
pub(super) async fn close(
    shared: &Arc<Shared>,
    at: &BlockAt,
    undo_secs: u32,
) -> Result<(), ReplyError> {
    let close = |undoable: bool| json!({"session_id": at.session, "block_id": at.block, "undoable": undoable});
    if undo_secs == 0 {
        return shared.rpc.call("block.close", close(false)).await.map(drop);
    }
    let keep = Duration::from_secs(undo_secs.into()).min(UNDO_MAX);
    let hold = shared.holds.acquire(&at.session).await?;
    let until = now_ms() + u64::try_from(keep.as_millis()).expect("a minute in milliseconds");
    shared.set_undo(&at.block, Some(until));
    if let Err(error) = shared.rpc.call("block.close", close(true)).await {
        shared.set_undo(&at.block, None);
        return Err(error);
    }
    shared.push_undo(&at.block, until);
    shared.report_terminal(&at.block);
    let (shared, block) = (Arc::clone(shared), at.block.clone());
    tokio::spawn(async move {
        tokio::time::sleep(keep).await;
        shared.undo_expired(&block, until);
        drop(hold);
    });
    Ok(())
}

/// Rex reopens the newest close of this client, whichever it was, so only the newest close
/// Broski made, still within its time, can be undone.
pub(super) async fn undo_close(shared: &Arc<Shared>, block: &str) -> Result<(), ReplyError> {
    shared.newest_undo(block, now_ms())?;
    let (_, reopened): (u64, Reopened) = shared.rpc.call_as("client.undo_close", json!({})).await?;
    shared.pop_undo(block);
    let Some(session) = reopened.session_id else {
        shared.set_undo(block, None);
        return Ok(());
    };
    let at = BlockAt {
        session,
        block: reopened.block_id.unwrap_or_else(|| block.to_owned()),
    };
    let disown = json!({"session_id": at.session, "block_ids": [at.block]});
    // Rex gives a reopened block to the client that closed it, which would size it to the phone.
    let _ = shared.rpc.call("session.disown_block", disown).await;
    show(shared, &at).await;
    shared.set_undo(block, None);
    shared.report_terminal(block);
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}
