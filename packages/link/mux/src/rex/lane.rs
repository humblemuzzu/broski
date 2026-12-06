//! One block's input, one request at a time. Rex runs `com.superlogical.terminal.write` calls in
//! any order, so typing goes out only after the call before it answered, with whatever was typed
//! meanwhile coalesced into the next call; size claims, resizes and pastes take their turn in the
//! same line, so they land between the keystrokes they came between. The round trip is local,
//! so the phone's own typing stays pipelined.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use broski_mux_proto::{ErrorKind, ReplyError, Resize};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{oneshot, Notify};

use super::rpc::{BlockAt, Rpc};

/// Typing waiting for a block whose writes are not answered; past it, more is refused.
const MAX_QUEUED: usize = 1024 * 1024;
/// A write's text as a share of Rex's message bound: JSON escaping can grow text sixfold.
const TEXT_SHARE: usize = 8;
const ENTER: &str = "\r";

pub(super) type Done = oneshot::Receiver<Result<(), ReplyError>>;
pub(super) type Owned = oneshot::Receiver<Result<Option<String>, ReplyError>>;
type DoneTx = oneshot::Sender<Result<(), ReplyError>>;
type OwnedTx = oneshot::Sender<Result<Option<String>, ReplyError>>;

enum Op {
    /// Typing; each waiter is answered once the bytes up to its end are written.
    Text {
        bytes: Vec<u8>,
        waiters: Vec<(usize, DoneTx)>,
    },
    Paste {
        text: String,
        submit: bool,
        done: DoneTx,
    },
    Resize(Resize),
    Own {
        size: Resize,
        done: OwnedTx,
    },
    Disown {
        done: OwnedTx,
    },
}

#[derive(Default)]
struct Queue {
    ops: VecDeque<Op>,
    queued: usize,
    closed: bool,
}

pub(super) struct Lane {
    queue: Mutex<Queue>,
    wake: Notify,
}

impl Lane {
    pub(super) fn start(rpc: Arc<Rpc>, at: BlockAt) -> Arc<Lane> {
        let lane = Arc::new(Lane {
            queue: Mutex::new(Queue::default()),
            wake: Notify::new(),
        });
        tokio::spawn(run(Arc::clone(&lane), rpc, at));
        lane
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn push(&self, op: Op) -> Result<(), ReplyError> {
        let mut queue = self.lock();
        if queue.closed {
            return Err(gone());
        }
        let len = match &op {
            Op::Text { bytes, .. } => bytes.len(),
            _ => 0,
        };
        if queue.queued + len > MAX_QUEUED {
            return Err(ReplyError::new(
                ErrorKind::Capacity,
                "the terminal is not taking its input",
            ));
        }
        queue.queued += len;
        match (queue.ops.back_mut(), op) {
            (
                Some(Op::Text { bytes, waiters }),
                Op::Text {
                    bytes: more,
                    waiters: new,
                },
            ) => {
                let base = bytes.len();
                bytes.extend(more);
                waiters.extend(new.into_iter().map(|(end, done)| (base + end, done)));
            }
            (Some(Op::Resize(pending)), Op::Resize(size)) => *pending = size,
            (_, op) => queue.ops.push_back(op),
        }
        drop(queue);
        self.wake.notify_one();
        Ok(())
    }

    pub(super) fn text(&self, bytes: Vec<u8>) -> Result<(), ReplyError> {
        self.push(Op::Text {
            bytes,
            waiters: Vec::new(),
        })
    }

    /// Resolves once `bytes` are written.
    pub(super) fn text_written(&self, bytes: Vec<u8>) -> Result<Done, ReplyError> {
        let (done, written) = oneshot::channel();
        let end = bytes.len();
        self.push(Op::Text {
            bytes,
            waiters: vec![(end, done)],
        })?;
        Ok(written)
    }

    /// The text as the program's paste (bracketed when it asked for that), then Enter.
    pub(super) fn paste(&self, text: String, submit: bool) -> Result<Done, ReplyError> {
        let (done, written) = oneshot::channel();
        self.push(Op::Paste { text, submit, done })?;
        Ok(written)
    }

    pub(super) fn resize(&self, size: Resize) {
        let _ = self.push(Op::Resize(size));
    }

    /// Takes the block for this client and sizes it; resolves with the owner Rex names, or
    /// unanswered when the block is gone.
    pub(super) fn own(&self, size: Resize) -> Owned {
        let (done, owned) = oneshot::channel();
        let _ = self.push(Op::Own { size, done });
        owned
    }

    /// Gives the block to whoever is next in line for it.
    pub(super) fn disown(&self) -> Owned {
        let (done, owned) = oneshot::channel();
        let _ = self.push(Op::Disown { done });
        owned
    }

    /// Typing cut off the end of a write goes first in the next one.
    fn put_back(&self, mut bytes: Vec<u8>) {
        let mut queue = self.lock();
        queue.queued += bytes.len();
        match queue.ops.front_mut() {
            Some(Op::Text {
                bytes: next,
                waiters,
            }) => {
                let len = bytes.len();
                bytes.append(next);
                *next = bytes;
                waiters.iter_mut().for_each(|(end, _)| *end += len);
            }
            _ => queue.ops.push_front(Op::Text {
                bytes,
                waiters: Vec::new(),
            }),
        }
    }

    /// The block is gone: what waits is answered and the lane ends.
    pub(super) fn close(&self) {
        let ops = {
            let mut queue = self.lock();
            queue.closed = true;
            std::mem::take(&mut queue.ops)
        };
        ops.into_iter().for_each(|op| fail(op, &gone()));
        self.wake.notify_one();
    }

    /// The next op, typing cut to at most `max` bytes, or `None` when the lane is closed.
    async fn next(&self, max: impl Fn() -> usize) -> Option<Op> {
        loop {
            {
                let mut queue = self.lock();
                if queue.closed {
                    return None;
                }
                if let Some(op) = take(&mut queue, max()) {
                    return Some(op);
                }
            }
            self.wake.notified().await;
        }
    }
}

fn take(queue: &mut Queue, max: usize) -> Option<Op> {
    let op = match queue.ops.front_mut()? {
        Op::Text { bytes, waiters } if bytes.len() > max => {
            let rest = bytes.split_off(max);
            let head = std::mem::replace(bytes, rest);
            let (now, later): (Vec<_>, Vec<_>) = std::mem::take(waiters)
                .into_iter()
                .partition(|(end, _)| *end <= max);
            *waiters = later
                .into_iter()
                .map(|(end, done)| (end - max, done))
                .collect();
            Op::Text {
                bytes: head,
                waiters: now,
            }
        }
        _ => queue.ops.pop_front()?,
    };
    if let Op::Text { bytes, .. } = &op {
        queue.queued -= bytes.len();
    }
    Some(op)
}

async fn run(lane: Arc<Lane>, rpc: Arc<Rpc>, at: BlockAt) {
    let max = || {
        rpc.control()
            .map_or(4096, |control| control.max_message() / TEXT_SHARE)
            .max(4)
    };
    while let Some(op) = lane.next(max).await {
        match op {
            Op::Text { mut bytes, waiters } => {
                let text = text_of(&mut bytes);
                if !bytes.is_empty() {
                    lane.put_back(bytes);
                }
                let result = write(&rpc, &at, &text).await;
                for (_, done) in waiters {
                    let _ = done.send(result.clone());
                }
            }
            Op::Paste { text, submit, done } => {
                let _ = done.send(paste(&rpc, &at, &text, submit).await);
            }
            Op::Resize(size) => {
                let _ = resize(&rpc, &at, size).await;
            }
            Op::Own { size, done } => {
                let _ = done.send(own(&rpc, &at, size).await);
            }
            Op::Disown { done } => {
                let _ = done.send(owners(&rpc, "session.disown_block", &at, json!({})).await);
            }
        }
    }
}

/// The bytes as text, Rex taking text: a character cut at the end waits for the rest of it
/// when anything before it can go now; bytes that are not UTF-8 go as U+FFFD.
fn text_of(bytes: &mut Vec<u8>) -> String {
    let cut = match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() && error.valid_up_to() > 0 => error.valid_up_to(),
        Err(_) => bytes.len(),
    };
    let rest = bytes.split_off(cut);
    let text = String::from_utf8_lossy(bytes).into_owned();
    *bytes = rest;
    text
}

async fn write(rpc: &Rpc, at: &BlockAt, data: &str) -> Result<(), ReplyError> {
    rpc.terminal::<Value>(at, "write", json!({"data": data}))
        .await
        .map(drop)
}

async fn paste(rpc: &Rpc, at: &BlockAt, text: &str, submit: bool) -> Result<(), ReplyError> {
    if !text.is_empty() {
        let event = json!({"type": "paste", "payload": {"text": text}});
        let payload = json!({"session_id": at.session, "block_id": at.block, "event": event});
        rpc.call("block.event", payload).await?;
    }
    if submit {
        write(rpc, at, ENTER).await?;
    }
    Ok(())
}

async fn resize(rpc: &Rpc, at: &BlockAt, size: Resize) -> Result<(), ReplyError> {
    let mut args = json!({"columns": size.cols.max(1), "rows": size.rows.max(1)});
    if size.cell_w_px > 0 && size.cell_h_px > 0 {
        args["cell_width_px"] = size.cell_w_px.into();
        args["cell_height_px"] = size.cell_h_px.into();
    }
    rpc.terminal::<Value>(at, "resize", args).await.map(drop)
}

async fn own(rpc: &Rpc, at: &BlockAt, size: Resize) -> Result<Option<String>, ReplyError> {
    let owner = owners(rpc, "session.own_block", at, json!({"mode": "take"})).await?;
    resize(rpc, at, size).await?;
    Ok(owner)
}

#[derive(Deserialize)]
struct Owners {
    blocks: Vec<BlockOwner>,
}

#[derive(Deserialize)]
struct BlockOwner {
    owner: Option<String>,
}

/// `session.own_block` or `session.disown_block` for this one block: its owner afterwards.
async fn owners(
    rpc: &Rpc,
    method: &str,
    at: &BlockAt,
    mut payload: Value,
) -> Result<Option<String>, ReplyError> {
    payload["session_id"] = at.session.clone().into();
    payload["block_ids"] = json!([at.block]);
    let (_, owners): (u64, Owners) = rpc.call_as(method, payload).await?;
    Ok(owners
        .blocks
        .into_iter()
        .next()
        .and_then(|block| block.owner))
}

fn fail(op: Op, error: &ReplyError) {
    match op {
        Op::Text { waiters, .. } => waiters.into_iter().for_each(|(_, done)| {
            let _ = done.send(Err(error.clone()));
        }),
        Op::Paste { done, .. } => {
            let _ = done.send(Err(error.clone()));
        }
        Op::Own { done, .. } | Op::Disown { done } => {
            let _ = done.send(Err(error.clone()));
        }
        Op::Resize(_) => {}
    }
}

pub(super) fn gone() -> ReplyError {
    ReplyError::new(ErrorKind::Finished, "the terminal has closed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_cut_in_two_waits_for_its_other_half() {
        let mut bytes = "é".as_bytes()[..1].to_vec();
        bytes.splice(0..0, b"ab".iter().copied());
        assert_eq!(text_of(&mut bytes), "ab");
        assert_eq!(bytes, "é".as_bytes()[..1]);
        bytes.extend_from_slice(&"é".as_bytes()[1..]);
        assert_eq!(text_of(&mut bytes), "é");
        let mut alone = vec![0xff, b'x'];
        assert_eq!(text_of(&mut alone), "\u{fffd}x");
    }
}
