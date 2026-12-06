//! The channels attached through one control client. Each holds its own output queue, so a phone
//! that does not read never holds tmux back: past a bound its queue is dropped and it is
//! repainted (`repaint.rs`). A repaint is a capture answered in the stream, so the output before
//! it is in the paint and the output after it follows the paint.

mod claim;
mod input;
mod repaint;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::task::{Context, Poll, Waker};
use std::time::Instant;

use broski_mux_proto::limits::{DATA_CHUNK_BYTES, MAX_GRID};
use broski_mux_proto::{
    AttachMode, Closed, Exit, Resize, SizeControl, CLOSE_CLOSED, CLOSE_EXITED, CLOSE_PROVIDER_GONE,
};
use tokio::sync::{oneshot, Notify};

use super::control::{Commands, OnReply, Reply};
use super::paint::Probe;
use super::structure::Pane;
use crate::clipboard::Osc52;
use crate::connector::{Downstream, HUMAN_QUIET};
use crate::report::Reporter;

type Then = fn(&Viewers, u64, Sizing, Reply);

/// Whether a channel had asked for its window's size, and the grid asked for.
#[derive(Clone, Copy, Debug)]
struct Sizing {
    mine: bool,
    asked: Option<(u16, u16)>,
}

pub(super) struct Viewers {
    me: Weak<Viewers>,
    session: u32,
    commands: Arc<Commands>,
    nudge: Arc<Notify>,
    /// Where a copy a pane's program makes is told.
    report: Reporter,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    list: BTreeMap<u64, Viewer>,
    next: u64,
    /// The channel whose grid this client asked tmux for, and that grid.
    claimer: Option<u64>,
    asked: Option<(u16, u16)>,
    /// `ignore-size` is set: while another client is attached, this one sizes nothing.
    ignoring: bool,
    typed_at: Option<Instant>,
    ended: bool,
    /// Each pane's output without OSC 52, from the first output this client read of it.
    osc52: BTreeMap<u32, Osc52>,
}

struct Viewer {
    pane: u32,
    window: u32,
    mode: AttachMode,
    grid: Resize,
    queue: VecDeque<Downstream>,
    queued: usize,
    /// Repaints asked for and answered, in order: while one is unanswered, the pane's output is
    /// in it.
    repaints: u64,
    painted: u64,
    size: Option<SizeControl>,
    /// A claim's probe is on its way.
    claiming: bool,
    closed: Option<Closed>,
    waker: Option<Waker>,
    /// The size an active attach answers with, sent once its claim is settled.
    ready: Option<oneshot::Sender<SizeControl>>,
}

impl Viewers {
    pub(super) fn new(
        session: u32,
        commands: Arc<Commands>,
        nudge: Arc<Notify>,
        report: Reporter,
    ) -> Arc<Viewers> {
        Arc::new_cyclic(|me| Viewers {
            me: me.clone(),
            session,
            commands,
            nudge,
            report,
            state: Mutex::new(State::default()),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A callback that reaches these viewers while they live, with who sized the window when
    /// its commands were sent: tmux runs them in that order, so that is what they find.
    fn callback(&self, sizing: Sizing, id: u64, then: Then) -> OnReply {
        let me = self.me.clone();
        Box::new(move |reply| {
            if let Some(viewers) = me.upgrade() {
                then(&viewers, id, sizing, reply);
            }
        })
    }

    /// The new channel, and for an active one the size its claim settles on.
    pub(super) fn add(
        &self,
        pane: &Pane,
        mode: AttachMode,
        grid: Resize,
    ) -> (u64, Option<oneshot::Receiver<SizeControl>>) {
        let mut state = self.lock();
        let id = state.next;
        state.next += 1;
        let (ready, settled) = match mode {
            AttachMode::Active => {
                let (ready, settled) = oneshot::channel();
                (Some(ready), Some(settled))
            }
            AttachMode::Passive | AttachMode::Observe => (None, None),
        };
        let viewer = Viewer {
            pane: pane.id,
            window: pane.window,
            mode,
            grid,
            queue: VecDeque::new(),
            queued: 0,
            repaints: 0,
            painted: 0,
            size: None,
            claiming: false,
            closed: None,
            waker: None,
            ready,
        };
        state.list.insert(id, viewer);
        self.repaint(&mut state, id);
        if mode == AttachMode::Active {
            self.claim(&mut state, id);
        }
        (id, settled)
    }

    pub(super) fn detach(&self, id: u64) {
        let mut state = self.lock();
        state.list.remove(&id);
        if state.claimer == Some(id) {
            self.release(&mut state, None);
        }
    }

    pub(super) fn poll(&self, id: u64, cx: &mut Context<'_>) -> Poll<Downstream> {
        let mut state = self.lock();
        let Some(viewer) = state.list.get_mut(&id) else {
            return Poll::Ready(Downstream::Closed(closed(CLOSE_PROVIDER_GONE, None)));
        };
        if let Some(item) = viewer.queue.pop_front() {
            if let Downstream::Output(bytes) = &item {
                viewer.queued -= bytes.len();
            }
            return Poll::Ready(item);
        }
        if let Some(closed) = viewer.closed.clone().filter(|_| !viewer.painting()) {
            return Poll::Ready(Downstream::Closed(closed));
        }
        if !viewer
            .waker
            .as_ref()
            .is_some_and(|w| w.will_wake(cx.waker()))
        {
            viewer.waker = Some(cx.waker().clone());
        }
        Poll::Pending
    }

    pub(super) fn typed_recently(&self) -> bool {
        self.lock()
            .typed_at
            .is_some_and(|at| at.elapsed() < HUMAN_QUIET)
    }

    pub(super) fn ended(&self) -> bool {
        self.lock().ended
    }

    /// Follows a listing of every pane: a channel whose pane is gone or dead ends, and so does
    /// every channel of a client that ended while its pane lives on. A pane `close` killed ends
    /// its channels as closed, any other that is gone as `vanished` says.
    pub(super) fn sync(
        &self,
        panes: &BTreeMap<u32, Pane>,
        closing: &BTreeSet<u32>,
        vanished: &str,
    ) {
        let mut state = self.lock();
        let ended = state.ended;
        for viewer in state
            .list
            .values_mut()
            .filter(|viewer| viewer.closed.is_none())
        {
            let end = match panes.get(&viewer.pane) {
                Some(pane) => {
                    viewer.window = pane.window;
                    pane.dead
                        .map(|exit| closed(CLOSE_EXITED, Some(exit)))
                        .or_else(|| ended.then(|| closed(CLOSE_PROVIDER_GONE, None)))
                }
                None if closing.contains(&viewer.pane) => Some(closed(CLOSE_CLOSED, None)),
                None => Some(closed(vanished, None)),
            };
            if let Some(end) = end {
                viewer.closed = Some(end);
                wake(viewer);
            }
        }
    }

    pub(super) fn close_all(&self, end: &Closed) {
        let mut state = self.lock();
        for viewer in state.list.values_mut() {
            viewer.closed = Some(end.clone());
            wake(viewer);
        }
    }

    fn nudge(&self) {
        self.nudge.notify_one();
    }
}

impl State {
    fn list_mut(&mut self, id: u64) -> Option<&mut Viewer> {
        self.list.get_mut(&id)
    }

    fn sizing(&self, id: u64) -> Sizing {
        Sizing {
            mine: self.claimer == Some(id),
            asked: self.asked,
        }
    }
}

impl Viewer {
    fn painting(&self) -> bool {
        self.painted < self.repaints
    }
}

/// The pane's size, and whether this channel set it: its window has the grid it asked for.
fn size_control(probe: &Probe, sizing: Sizing) -> SizeControl {
    SizeControl {
        cols: probe.cols,
        rows: probe.rows,
        phone_leads: sizing.mine && sizing.asked == Some((probe.window_cols, probe.window_rows)),
        repaint_follows: false,
    }
}

/// Sends `size` when it changed, and settles an attach waiting for it.
fn tell(viewer: &mut Viewer, size: SizeControl) {
    if viewer.size != Some(size) {
        viewer.size = Some(size);
        viewer.queue.push_back(Downstream::SizeControl(size));
        wake(viewer);
    }
    if let Some(ready) = viewer.ready.take() {
        let _ = ready.send(size);
    }
}

/// tmux takes 1 to 10,000; a phone's grid stays within `MAX_GRID`.
fn grid_of(size: Resize) -> (u16, u16) {
    (size.cols.clamp(1, MAX_GRID), size.rows.clamp(1, MAX_GRID))
}

fn push_output(viewer: &mut Viewer, mut bytes: &[u8]) {
    viewer.queued += bytes.len();
    if let Some(Downstream::Output(last)) = viewer.queue.back_mut() {
        let room = DATA_CHUNK_BYTES.saturating_sub(last.len()).min(bytes.len());
        last.extend_from_slice(&bytes[..room]);
        bytes = &bytes[room..];
    }
    for chunk in bytes.chunks(DATA_CHUNK_BYTES) {
        viewer.queue.push_back(Downstream::Output(chunk.to_vec()));
    }
}

fn wake(viewer: &mut Viewer) {
    if let Some(waker) = viewer.waker.take() {
        waker.wake();
    }
}

fn closed(reason: &str, exit: Option<Exit>) -> Closed {
    Closed {
        reason: reason.to_owned(),
        exit_code: exit.and_then(|exit| exit.code),
        signal: exit.and_then(|exit| exit.signal),
    }
}
