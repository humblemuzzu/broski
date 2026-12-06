//! One terminal block's output, shared by every phone watching it: Rex gives a client one data
//! connection per block, so the stream is read once, always, into a ring at absolute offsets (as a
//! Broski terminal's output is), and each attach reads the ring at its own pace after a repaint.
//! Who sizes the block is decided here too: the active channel that last took it leads, while
//! Rex names this client the block's owner.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::Waker;

use broski_mux_proto::{
    AttachMode, Closed, ErrorKind, ReplyError, Resize, CLOSE_CLOSED, CLOSE_EXITED,
};
use tokio::sync::oneshot;

use super::facts::{exit_of, grid};
use super::hold::SessionHold;
use super::lane::{Lane, Owned};
use super::pump;
use super::rpc::BlockAt;
use super::stream::Piece;
use super::viewer::Replay;
use super::Shared;
use crate::clipboard::Osc52;
use crate::connector::Upstream;
use crate::ring::{Mark, Ring};

/// The output kept for a viewer that attaches late or falls behind.
const RING_BYTES: usize = 512 * 1024;

/// Held by every attach to the block; the last one dropped ends the stream for good.
pub(super) struct Tap {
    pub core: Arc<Core>,
    stop: Option<oneshot::Sender<()>>,
    _hold: SessionHold,
}

pub(super) struct Core {
    pub at: BlockAt,
    pub lane: Arc<Lane>,
    pub shared: Arc<Shared>,
    state: Mutex<TapState>,
    pub paints: AtomicU64,
}

pub(super) struct TapState {
    pub ring: Ring,
    /// Takes OSC 52 out of the stream: Rex tells of a copy with its own event (`clipboard.rs`),
    /// and a query must never reach a phone's emulator.
    osc52: Osc52,
    pub viewers: BTreeMap<u64, Viewer>,
    next_viewer: u64,
    /// The active channel that last took the size: it leads while Rex names this client owner.
    claimant: Option<u64>,
    /// The claimant's take is on its way.
    taking: bool,
    owner: Option<String>,
    me: Option<String>,
    cols: u16,
    rows: u16,
    /// What every viewer is told once it has read everything: the program or the block ended.
    pub ended: Option<Closed>,
    /// Every viewer is told at once.
    gone: Option<Closed>,
}

pub(super) struct Viewer {
    pub mode: AttachMode,
    size: Resize,
    pub replay: Replay,
    waker: Option<Waker>,
}

impl Tap {
    pub(super) async fn open(shared: &Arc<Shared>, at: BlockAt) -> Result<Arc<Tap>, ReplyError> {
        let hold = shared.holds.acquire(&at.session).await?;
        let opened = pump::connect(shared, &at).await?;
        let (cols, rows, owner) = shared.grid_of(&at.block);
        let state = TapState {
            ring: Ring::new(RING_BYTES, cols, rows),
            osc52: Osc52::default(),
            viewers: BTreeMap::new(),
            next_viewer: 1,
            claimant: None,
            taking: false,
            owner,
            me: shared.rpc.client_id(),
            cols,
            rows,
            ended: None,
            gone: None,
        };
        let core = Arc::new(Core {
            lane: shared.lane(&at),
            at,
            shared: Arc::clone(shared),
            state: Mutex::new(state),
            paints: AtomicU64::new(1),
        });
        let (stop, stopped) = oneshot::channel();
        tokio::spawn(pump::run(Arc::clone(&core), opened, stopped));
        Ok(Arc::new(Tap {
            core,
            stop: Some(stop),
            _hold: hold,
        }))
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
    }
}

impl Core {
    pub(super) fn lock(&self) -> MutexGuard<'_, TapState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn add_viewer(&self, mode: AttachMode, size: Resize) -> u64 {
        let mut state = self.lock();
        let id = state.next_viewer;
        state.next_viewer += 1;
        let viewer = Viewer {
            mode,
            size,
            replay: Replay::Unpainted,
            waker: None,
        };
        state.viewers.insert(id, viewer);
        id
    }

    pub(super) fn grid(&self) -> (u16, u16) {
        let state = self.lock();
        (state.cols, state.rows)
    }

    pub(super) fn apply(&self, pieces: Vec<Piece>) {
        let mut state = self.lock();
        let mut printed = false;
        for piece in pieces {
            match piece {
                Piece::Output(bytes) => {
                    let output = state.osc52.scan(&bytes).output;
                    state.ring.append(&output);
                    printed = true;
                }
                Piece::Resize { cols, rows, owner } => {
                    (state.cols, state.rows) = grid(cols, rows);
                    state.owner = owner;
                    state.mark();
                }
                Piece::Exited(code) => {
                    let exit = exit_of(code);
                    state.ended = Some(Closed {
                        reason: CLOSE_EXITED.to_owned(),
                        exit_code: exit.code,
                        signal: None,
                    });
                }
            }
        }
        state.wake_all();
        drop(state);
        if printed {
            self.shared.printed.mark(&self.at.block);
        }
    }

    /// Rex named a new owner for the block: an owner change alone sends no size record.
    pub(super) fn set_owner(&self, owner: Option<String>) {
        let mut state = self.lock();
        state.owner = owner;
        state.mark();
    }

    /// Takes the size for `viewer`; resolves with whether it leads.
    pub(super) async fn take(self: &Arc<Self>, viewer: u64) -> bool {
        let Some(owned) = self.claim(&mut self.lock(), viewer) else {
            return false;
        };
        self.owned(viewer, owned.await.ok())
    }

    /// Queues the take at once, so it lands before the typing that follows it.
    fn claim(&self, state: &mut TapState, viewer: u64) -> Option<Owned> {
        let entry = state.viewers.get_mut(&viewer)?;
        if entry.mode == AttachMode::Observe {
            return None;
        }
        entry.mode = AttachMode::Active;
        let size = entry.size;
        state.claimant = Some(viewer);
        state.taking = true;
        state.mark();
        Some(self.lane.own(size))
    }

    fn owned(&self, viewer: u64, owned: Option<Result<Option<String>, ReplyError>>) -> bool {
        let mut state = self.lock();
        if state.claimant == Some(viewer) {
            state.taking = false;
        }
        let Some(Ok(owner)) = owned else {
            return false;
        };
        state.owner = owner;
        state.mark();
        state.leader() == Some(viewer)
    }

    fn spawn_take(self: &Arc<Self>, state: &mut TapState, viewer: u64) {
        if let Some(owned) = self.claim(state, viewer) {
            let core = Arc::clone(self);
            tokio::spawn(async move { core.owned(viewer, owned.await.ok()) });
        }
    }

    /// The claimant gives the size back: the block goes to whoever is next in line for it.
    fn release(self: &Arc<Self>, state: &mut TapState, viewer: u64) {
        if state.claimant != Some(viewer) {
            return;
        }
        state.claimant = None;
        state.taking = false;
        state.mark();
        let disowned = self.lane.disown();
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let core = Arc::clone(self);
        runtime.spawn(async move {
            if let Ok(Ok(owner)) = disowned.await {
                core.set_owner(owner);
            }
        });
    }

    pub(super) fn upstream(
        self: &Arc<Self>,
        viewer: u64,
        upstream: Upstream,
    ) -> Result<(), ReplyError> {
        let mut state = self.lock();
        let Some(entry) = state.viewers.get_mut(&viewer) else {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                "the channel is detached",
            ));
        };
        let watching = entry.mode == AttachMode::Observe;
        match upstream {
            Upstream::Input(_) | Upstream::Claim(true) if watching => Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the channel only watches",
            )),
            Upstream::Input(bytes) => {
                if state.claimant != Some(viewer) || (!state.taking && !state.owns()) {
                    self.spawn_take(&mut state, viewer);
                }
                drop(state);
                self.lane.text(bytes)
            }
            Upstream::Claim(true) => {
                self.spawn_take(&mut state, viewer);
                Ok(())
            }
            Upstream::Claim(false) => {
                if entry.mode == AttachMode::Active {
                    entry.mode = AttachMode::Passive;
                }
                self.release(&mut state, viewer);
                Ok(())
            }
            Upstream::Resize(size) => {
                entry.size = size;
                if state.leader() == Some(viewer) {
                    self.lane.resize(size);
                }
                Ok(())
            }
            Upstream::AutomaticInput(_) | Upstream::Focus(_) | Upstream::Facts(_) => Ok(()),
        }
    }

    pub(super) fn detach(self: &Arc<Self>, viewer: u64) {
        let mut state = self.lock();
        state.viewers.remove(&viewer);
        self.release(&mut state, viewer);
    }

    pub(super) fn ended(&self) {
        let mut state = self.lock();
        state.ended.get_or_insert_with(|| Closed {
            reason: CLOSE_CLOSED.to_owned(),
            exit_code: None,
            signal: None,
        });
        state.wake_all();
    }

    pub(super) fn gone(&self, reason: &str) {
        let mut state = self.lock();
        state.gone = Some(Closed {
            reason: reason.to_owned(),
            exit_code: None,
            signal: None,
        });
        state.wake_all();
    }

    /// The stream started over: what came before cannot be continued, so everyone is repainted.
    pub(super) fn repaint(&self) {
        let mut state = self.lock();
        state.osc52 = Osc52::default();
        for viewer in state.viewers.values_mut() {
            viewer.replay = Replay::Unpainted;
        }
        state.wake_all();
    }
}

impl TapState {
    fn owns(&self) -> bool {
        self.owner.is_some() && self.owner == self.me
    }

    pub(super) fn leader(&self) -> Option<u64> {
        self.claimant.filter(|_| self.owns())
    }

    /// Records the grid and its leader from the ring's end on, telling every viewer.
    fn mark(&mut self) {
        let leader = self.leader();
        if self.ring.mark(self.cols, self.rows, leader) {
            self.wake_all();
        }
    }

    pub(super) fn current(&self) -> (u64, Mark) {
        (self.ring.end(), self.ring.current())
    }

    pub(super) fn closed(&self) -> Option<Closed> {
        self.gone.clone()
    }

    pub(super) fn park(&mut self, viewer: u64, waker: &Waker) {
        if let Some(viewer) = self.viewers.get_mut(&viewer) {
            if !viewer
                .waker
                .as_ref()
                .is_some_and(|parked| parked.will_wake(waker))
            {
                viewer.waker = Some(waker.clone());
            }
        }
    }

    pub(super) fn wake(&mut self, viewer: u64) {
        if let Some(waker) = self
            .viewers
            .get_mut(&viewer)
            .and_then(|viewer| viewer.waker.take())
        {
            waker.wake();
        }
    }

    fn wake_all(&mut self) {
        for viewer in self.viewers.values_mut() {
            if let Some(waker) = viewer.waker.take() {
                waker.wake();
            }
        }
    }
}
