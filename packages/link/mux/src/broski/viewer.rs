//! One attach to a Broski terminal. Its feed reads the terminal's ring at its own offset, so a
//! slow phone never holds the terminal back: one that falls behind the ring gets a reset and
//! what the ring still holds.

use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Instant;

use broski_mux_proto::limits::DATA_CHUNK_BYTES;
use broski_mux_proto::{AttachMode, ErrorKind, ReplyError, SizeControl};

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
                return Some(Downstream::Reset);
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
        let shared = &self.shared;
        let mut state = shared.lock();
        let answers_queries = state.answers_queries(self.viewer);
        let Some(viewer) = state.viewers.get_mut(&self.viewer) else {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                "the channel is detached",
            ));
        };
        let mode = viewer.mode;
        if mode == AttachMode::Observe
            && matches!(upstream, Upstream::Input(_) | Upstream::Claim(true))
        {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the channel only watches",
            ));
        }
        match upstream {
            Upstream::Input(bytes) => {
                live(&state)?;
                state.human_at = Some(Instant::now());
                shared.lead(&mut state, self.viewer);
                shared.writer.write(bytes)
            }
            Upstream::AutomaticInput(bytes) if answers_queries => {
                live(&state)?;
                shared.writer.write(bytes)
            }
            Upstream::Resize(size) => {
                viewer.grid = Grid::new(size);
                if mode == AttachMode::Active {
                    shared.lead(&mut state, self.viewer);
                }
                Ok(())
            }
            Upstream::Focus(true) if mode == AttachMode::Active => {
                shared.lead(&mut state, self.viewer);
                Ok(())
            }
            Upstream::Claim(true) => {
                shared.lead(&mut state, self.viewer);
                Ok(())
            }
            Upstream::Claim(false) => {
                if mode == AttachMode::Active {
                    viewer.mode = AttachMode::Passive;
                }
                shared.release(&mut state, self.viewer);
                Ok(())
            }
            Upstream::AutomaticInput(_) | Upstream::Focus(_) | Upstream::Facts(_) => Ok(()),
        }
    }
}
