//! One attach to a Broski terminal. Its feed reads the terminal's ring at its own offset, so a
//! slow phone never holds the terminal back: one that falls behind the ring gets a reset and
//! what the ring still holds. The reset counts the ring as history, so the phone answers none of
//! the queries in it.

use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use broski_mux_proto::limits::DATA_CHUNK_BYTES;
use broski_mux_proto::{AttachMode, ErrorKind, ReplyError, Reset, SizeControl};

use super::pty::Grid;
use super::ring::Mark;
use super::state::TermState;
use super::terminal::{live, Shared};
use crate::connector::{AttachRequest, Attached, Downstream, Feed, Upstream, UpstreamHandle};

/// An active attach takes the terminal's size at once; a passive or observing one does not.
pub(super) fn attach(shared: &Arc<Shared>, request: &AttachRequest) -> Attached {
    let mut state = shared.lock();
    let viewer = state.add_viewer(request.mode, Grid::new(request.size));
    if request.mode == AttachMode::Active {
        shared.lead(&mut state, viewer);
    }
    let attached = Attached {
        cols: state.grid.cols,
        rows: state.grid.rows,
        leads: state.leader == Some(viewer),
        feed: Box::new(ViewerFeed {
            shared: Arc::clone(shared),
            viewer,
            at: 0,
            mark: 0,
            replay: Replay::Reset,
        }),
        input: Box::new(ViewerInput {
            shared: Arc::clone(shared),
            viewer,
        }),
    };
    drop(state);
    attached
}

/// Where a feed is between a reset and the bytes after it.
enum Replay {
    Reset,
    Size(Mark),
    Live,
}

struct ViewerFeed {
    shared: Arc<Shared>,
    viewer: u64,
    /// The ring offset of the next byte this viewer is owed.
    at: u64,
    /// The last size change this viewer was told about.
    mark: u64,
    replay: Replay,
}

impl Feed for ViewerFeed {
    fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Downstream> {
        let shared = Arc::clone(&self.shared);
        let mut state = shared.lock();
        match self.next(&state) {
            Some(item) => Poll::Ready(item),
            None => {
                state.park(self.viewer, cx.waker());
                Poll::Pending
            }
        }
    }
}

impl ViewerFeed {
    fn next(&mut self, state: &TermState) -> Option<Downstream> {
        if let Some(closed) = state.closed(self.viewer) {
            return Some(Downstream::Closed(closed));
        }
        let ring = &state.ring;
        if self.at < ring.start() {
            self.replay = Replay::Reset;
        }
        match std::mem::replace(&mut self.replay, Replay::Live) {
            Replay::Reset => {
                self.at = ring.start();
                self.replay = Replay::Size(ring.base());
                let history_bytes =
                    u32::try_from(ring.end() - ring.start()).expect("the ring holds under 4 GiB");
                return Some(Downstream::Reset(Reset { history_bytes }));
            }
            Replay::Size(mark) => return Some(self.size(mark)),
            Replay::Live => {}
        }
        let next = ring.after(self.mark);
        if let Some(mark) = next.filter(|mark| mark.offset <= self.at) {
            return Some(self.size(mark));
        }
        let stop = next
            .map_or(ring.end(), |mark| mark.offset)
            .min(self.at + DATA_CHUNK_BYTES as u64);
        if self.at < stop {
            let bytes = ring.read(self.at, stop);
            self.at = stop;
            return Some(Downstream::Output(bytes));
        }
        state.ended.clone().map(Downstream::Closed)
    }

    fn size(&mut self, mark: Mark) -> Downstream {
        self.mark = mark.seq;
        Downstream::SizeControl(SizeControl {
            cols: mark.cols,
            rows: mark.rows,
            phone_leads: mark.leader == Some(self.viewer),
            repaint_follows: false,
        })
    }
}

impl Drop for ViewerFeed {
    fn drop(&mut self) {
        self.shared.detach(self.viewer);
    }
}

struct ViewerInput {
    shared: Arc<Shared>,
    viewer: u64,
}

impl UpstreamHandle for ViewerInput {
    fn send(&self, upstream: Upstream) -> Result<(), ReplyError> {
        let mut state = self.shared.lock();
        let Some(viewer) = state.viewers.get(&self.viewer) else {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                "the channel is detached",
            ));
        };
        if viewer.mode == AttachMode::Observe
            && matches!(upstream, Upstream::Input(_) | Upstream::Claim(true))
        {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the channel only watches",
            ));
        }
        match upstream {
            Upstream::Input(bytes) => self.typed(&mut state, bytes),
            Upstream::AutomaticInput(bytes) => self.replied(&state, bytes),
            Upstream::Facts(_) => Ok(()),
            sizing @ (Upstream::Resize(_) | Upstream::Focus(_) | Upstream::Claim(_)) => {
                self.size(&mut state, &sizing);
                Ok(())
            }
        }
    }
}

impl ViewerInput {
    fn typed(&self, state: &mut TermState, bytes: Vec<u8>) -> Result<(), ReplyError> {
        live(state)?;
        state.human_at = Some(Instant::now());
        self.shared.lead(state, self.viewer);
        self.shared.writer.write(bytes)
    }

    /// Emulator replies are written from one viewer only, so a query is answered once.
    fn replied(&self, state: &TermState, bytes: Vec<u8>) -> Result<(), ReplyError> {
        if !state.answers_queries(self.viewer) {
            return Ok(());
        }
        live(state)?;
        self.shared.writer.write(bytes)
    }

    /// Resizes, focus and claims: who leads the size.
    fn size(&self, state: &mut TermState, sizing: &Upstream) {
        let viewer = state
            .viewers
            .get_mut(&self.viewer)
            .expect("attached: checked under this lock");
        let active = viewer.mode == AttachMode::Active;
        match sizing {
            Upstream::Resize(size) => {
                viewer.grid = Grid::new(*size);
                if active {
                    self.shared.lead(state, self.viewer);
                }
            }
            Upstream::Focus(true) if active => self.shared.lead(state, self.viewer),
            Upstream::Claim(true) => self.shared.lead(state, self.viewer),
            Upstream::Claim(false) => {
                if active {
                    viewer.mode = AttachMode::Passive;
                }
                self.shared.release(state, self.viewer);
            }
            _ => {}
        }
    }
}
