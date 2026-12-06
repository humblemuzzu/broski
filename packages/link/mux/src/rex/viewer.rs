//! One attach to a Rex terminal. Its feed starts with a repaint, since Rex's own snapshot is in a
//! private format: RESET counting the paint, the size, the screen as `format vt` renders it, then
//! the stream from where it stood when the paint was asked for. Output between that point and the
//! render can show twice, which is chosen over losing it. A viewer that falls behind the ring is
//! repainted.

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll};

use broski_mux_proto::limits::DATA_CHUNK_BYTES;
use broski_mux_proto::{AttachMode, ReplyError, Reset, SizeControl};
use tracing::debug;

use super::paint;
use super::rpc::BlockAt;
use super::tap::{Core, Tap, TapState};
use super::Shared;
use crate::connector::{AttachRequest, Attached, Downstream, Feed, Upstream, UpstreamHandle};
use crate::ring::Mark;

/// Where a viewer is between a repaint and the live stream.
pub(super) enum Replay {
    Unpainted,
    Painting { ticket: u64, at: u64, mark: Mark },
    Painted(Box<Painted>),
    Live { at: u64, mark: u64 },
}

pub(super) struct Painted {
    bytes: Vec<u8>,
    sent: usize,
    reset_sent: bool,
    size_sent: bool,
    /// The ring offset the stream continues from, and the size in effect there.
    at: u64,
    mark: Mark,
}

enum Step {
    Item(Downstream),
    Paint,
    Wait,
}

/// An active attach takes the block for this client and sizes it to the phone; a passive or
/// observing one makes no ownership call at all.
pub(super) async fn attach(
    shared: &Arc<Shared>,
    at: BlockAt,
    request: AttachRequest,
) -> Result<Attached, ReplyError> {
    let tap = shared.tap(at).await?;
    let core = Arc::clone(&tap.core);
    let viewer = core.add_viewer(request.mode, request.size);
    let leads = request.mode == AttachMode::Active && core.take(viewer).await;
    let (cols, rows) = if leads {
        (request.size.cols, request.size.rows)
    } else {
        core.grid()
    };
    Ok(Attached {
        cols,
        rows,
        leads,
        feed: Box::new(RexFeed { tap, viewer }),
        input: Box::new(RexInput { core, viewer }),
    })
}

struct RexFeed {
    tap: Arc<Tap>,
    viewer: u64,
}

impl Feed for RexFeed {
    fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Downstream> {
        let core = &self.tap.core;
        let mut state = core.lock();
        if let Some(closed) = state.closed() {
            return Poll::Ready(Downstream::Closed(closed));
        }
        loop {
            match state.step(self.viewer) {
                Step::Item(item) => return Poll::Ready(item),
                Step::Paint => start_paint(core, &mut state, self.viewer),
                Step::Wait => {
                    state.park(self.viewer, cx.waker());
                    return Poll::Pending;
                }
            }
        }
    }
}

impl Drop for RexFeed {
    fn drop(&mut self) {
        self.tap.core.detach(self.viewer);
    }
}

struct RexInput {
    core: Arc<Core>,
    viewer: u64,
}

impl UpstreamHandle for RexInput {
    fn send(&self, upstream: Upstream) -> Result<(), ReplyError> {
        self.core.upstream(self.viewer, upstream)
    }
}

/// Asks Rex to render the screen; the stream continues from where it stands now.
fn start_paint(core: &Arc<Core>, state: &mut TapState, viewer: u64) {
    let ticket = core.paints.fetch_add(1, Ordering::Relaxed);
    let (at, mark) = state.current();
    if let Some(entry) = state.viewers.get_mut(&viewer) {
        entry.replay = Replay::Painting { ticket, at, mark };
    }
    let core = Arc::clone(core);
    tokio::spawn(async move {
        let bytes = paint::vt(&core.shared.rpc, &core.at)
            .await
            .unwrap_or_else(|error| {
                debug!(message = error.message, "no repaint of a Rex terminal");
                Vec::new()
            });
        let mut state = core.lock();
        let Some(entry) = state.viewers.get_mut(&viewer) else {
            return;
        };
        if let Replay::Painting {
            ticket: asked,
            at,
            mark,
        } = entry.replay
        {
            if asked == ticket {
                entry.replay = Replay::Painted(Box::new(Painted {
                    bytes,
                    sent: 0,
                    reset_sent: false,
                    size_sent: false,
                    at,
                    mark,
                }));
                state.wake(viewer);
            }
        }
    });
}

impl TapState {
    fn step(&mut self, id: u64) -> Step {
        let TapState {
            ring,
            viewers,
            ended,
            ..
        } = self;
        let Some(viewer) = viewers.get_mut(&id) else {
            return Step::Wait;
        };
        if let Replay::Painted(painted) = &mut viewer.replay {
            if let Some(item) = painted.next(id) {
                return Step::Item(item);
            }
            let (at, mark) = (painted.at, painted.mark.seq);
            viewer.replay = Replay::Live { at, mark };
        }
        let (at, mark) = match &mut viewer.replay {
            Replay::Live { at, mark } => (at, mark),
            Replay::Unpainted => return Step::Paint,
            Replay::Painting { .. } | Replay::Painted(_) => return Step::Wait,
        };
        if *at < ring.start() {
            viewer.replay = Replay::Unpainted;
            return Step::Paint;
        }
        let next = ring.after(*mark);
        if let Some(change) = next.filter(|change| change.offset <= *at) {
            *mark = change.seq;
            return Step::Item(Downstream::SizeControl(size(change, id)));
        }
        let stop = next
            .map_or(ring.end(), |change| change.offset)
            .min(*at + DATA_CHUNK_BYTES as u64);
        if *at < stop {
            let bytes = ring.read(*at, stop);
            *at = stop;
            return Step::Item(Downstream::Output(bytes));
        }
        ended
            .clone()
            .map_or(Step::Wait, |closed| Step::Item(Downstream::Closed(closed)))
    }
}

impl Painted {
    /// A rendered screen asks nothing of the emulator, but it is counted as history all the same,
    /// so no reply to it can ever reach the program.
    fn next(&mut self, viewer: u64) -> Option<Downstream> {
        if !self.reset_sent {
            self.reset_sent = true;
            let history_bytes = u32::try_from(self.bytes.len()).unwrap_or(u32::MAX);
            return Some(Downstream::Reset(Reset { history_bytes }));
        }
        if !self.size_sent {
            self.size_sent = true;
            return Some(Downstream::SizeControl(size(self.mark, viewer)));
        }
        if self.sent < self.bytes.len() {
            let end = (self.sent + DATA_CHUNK_BYTES).min(self.bytes.len());
            let chunk = self.bytes[self.sent..end].to_vec();
            self.sent = end;
            return Some(Downstream::Output(chunk));
        }
        None
    }
}

fn size(mark: Mark, viewer: u64) -> SizeControl {
    SizeControl {
        cols: mark.cols,
        rows: mark.rows,
        phone_leads: mark.leader == Some(viewer),
        repaint_follows: false,
    }
}
