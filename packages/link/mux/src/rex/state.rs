//! What the Rex connector shares between its control connection, its taps and its calls: the
//! picture of Rex, the blocks' input lines and taps, the session holds, and the reporting.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use broski_mux_proto::{ErrorKind, ProviderCaps, ProviderState, ReplyError, CLOSE_PROVIDER_GONE};

use super::hold::Holds;
use super::lane::Lane;
use super::mirror::Mirror;
use super::rpc::{BlockAt, Rpc};
use super::tap::Tap;
use crate::connector::ProviderEvent;
use crate::report::{Printed, Reporter};

pub(super) struct Shared {
    pub socket: PathBuf,
    pub rpc: Arc<Rpc>,
    pub holds: Arc<Holds>,
    pub report: Reporter,
    pub printed: Printed,
    mirror: Mutex<Mirror>,
    lanes: Mutex<HashMap<String, Arc<Lane>>>,
    taps: Mutex<HashMap<String, Weak<Tap>>>,
    /// One tap opens at a time, so two attaches to a block share one stream.
    opening: tokio::sync::Mutex<()>,
    /// Sessions whose view is being read again, with the connection's generation and whether
    /// another change arrived meanwhile.
    refreshing: Mutex<HashMap<String, (u64, bool)>>,
    /// Broski's undoable closes, oldest first, with when each stops being undoable.
    undo: Mutex<Vec<(String, u64)>>,
    pub connected: AtomicBool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    pub(super) fn new(socket: PathBuf) -> Arc<Shared> {
        let rpc = Arc::new(Rpc::default());
        let report = Reporter::default();
        Arc::new(Shared {
            socket,
            holds: Holds::new(Arc::clone(&rpc)),
            rpc,
            printed: Printed::new(report.clone()),
            report,
            mirror: Mutex::default(),
            lanes: Mutex::default(),
            taps: Mutex::default(),
            opening: tokio::sync::Mutex::new(()),
            refreshing: Mutex::default(),
            undo: Mutex::default(),
            connected: AtomicBool::new(false),
        })
    }

    pub(super) fn mirror(&self) -> MutexGuard<'_, Mirror> {
        lock(&self.mirror)
    }

    pub(super) fn at(&self, block: &str) -> Result<BlockAt, ReplyError> {
        self.mirror()
            .at(block)
            .ok_or_else(|| ReplyError::new(ErrorKind::NotFound, format!("no Rex terminal {block}")))
    }

    /// The block's grid and owner as last known, for a tap opening before Rex's first size record.
    pub(super) fn grid_of(&self, block: &str) -> (u16, u16, Option<String>) {
        let mut mirror = self.mirror();
        match mirror.facts(block) {
            Some(facts) => (
                facts.size.value.0,
                facts.size.value.1,
                facts.owner.value.clone(),
            ),
            None => (80, 24, None),
        }
    }

    pub(super) fn lane(&self, at: &BlockAt) -> Arc<Lane> {
        let mut lanes = lock(&self.lanes);
        let lane = lanes
            .entry(at.block.clone())
            .or_insert_with(|| Lane::start(Arc::clone(&self.rpc), at.clone()));
        Arc::clone(lane)
    }

    pub(super) async fn tap(self: &Arc<Self>, at: BlockAt) -> Result<Arc<Tap>, ReplyError> {
        let _opening = self.opening.lock().await;
        if let Some(tap) = lock(&self.taps).get(&at.block).and_then(Weak::upgrade) {
            return Ok(tap);
        }
        let block = at.block.clone();
        let tap = Tap::open(self, at).await?;
        let mut taps = lock(&self.taps);
        taps.retain(|_, tap| tap.strong_count() > 0);
        taps.insert(block, Arc::downgrade(&tap));
        Ok(tap)
    }

    fn taps(&self) -> Vec<Arc<Tap>> {
        lock(&self.taps)
            .values()
            .filter_map(Weak::upgrade)
            .collect()
    }

    pub(super) fn owner_changed(&self, block: &str, owner: Option<String>) {
        let tap = lock(&self.taps).get(block).and_then(Weak::upgrade);
        if let Some(tap) = tap {
            tap.core.set_owner(owner);
        }
    }

    pub(super) fn report_terminal(&self, block: &str) {
        let me = self.rpc.client_id();
        let terminal = self.mirror().terminal(block, me.as_deref());
        if let Some(terminal) = terminal {
            self.report
                .emit(ProviderEvent::Upserted(Box::new(terminal)));
        }
    }

    pub(super) fn report_groups(&self) {
        let groups = self.mirror().groups();
        self.report.emit(ProviderEvent::Groups(groups));
    }

    /// A block that left the picture: it is reported gone and its input line ends.
    pub(super) fn removed(&self, block: &str) {
        self.report.emit(ProviderEvent::Removed(block.to_owned()));
        if let Some(lane) = lock(&self.lanes).remove(block) {
            lane.close();
        }
        lock(&self.undo).retain(|(closed, _)| closed != block);
    }

    pub(super) fn forget(&self, block: &str) {
        if self.mirror().remove(block) {
            self.removed(block);
        }
    }

    pub(super) fn connected(&self, caps: ProviderCaps) {
        self.connected.store(true, Ordering::Relaxed);
        self.report.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
            caps,
        });
        let me = self.rpc.client_id();
        let (groups, terminals) = {
            let mirror = self.mirror();
            (mirror.groups(), mirror.terminals(me.as_deref()))
        };
        self.report
            .emit(ProviderEvent::Snapshot { groups, terminals });
    }

    pub(super) fn lost(&self) {
        self.rpc.set(None);
        if self.connected.swap(false, Ordering::Relaxed) {
            self.report.emit(ProviderEvent::State {
                state: ProviderState::NotRunning,
                detail: Some("reconnecting to Rex".to_owned()),
                caps: ProviderCaps::default(),
            });
        }
    }

    /// Rex started a new client: the old one's streams, attachments and held closes are gone.
    pub(super) async fn new_client(&self) {
        self.taps()
            .iter()
            .for_each(|tap| tap.core.gone(CLOSE_PROVIDER_GONE));
        self.holds.reset().await;
        lock(&self.undo).clear();
    }

    pub(super) fn stop(&self) {
        self.rpc.set(None);
        self.connected.store(false, Ordering::Relaxed);
        self.taps()
            .iter()
            .for_each(|tap| tap.core.gone(CLOSE_PROVIDER_GONE));
        lock(&self.lanes).drain().for_each(|(_, lane)| lane.close());
    }

    /// `false` when a read of the session's view is already on its way: it reads once more.
    pub(super) fn begin_refresh(&self, generation: u64, session: &str) -> bool {
        let mut refreshing = lock(&self.refreshing);
        match refreshing.get_mut(session) {
            Some((current, again)) if *current == generation => {
                *again = true;
                false
            }
            _ => {
                refreshing.insert(session.to_owned(), (generation, false));
                true
            }
        }
    }

    /// `true` when no change arrived during the read just done.
    pub(super) fn end_refresh(&self, generation: u64, session: &str) -> bool {
        let mut refreshing = lock(&self.refreshing);
        match refreshing.get_mut(session) {
            Some((current, again)) if *current == generation && *again => {
                *again = false;
                false
            }
            Some((current, _)) if *current == generation => {
                refreshing.remove(session);
                true
            }
            _ => true,
        }
    }

    pub(super) fn set_undo(&self, block: &str, until: Option<u64>) {
        if let Some(facts) = self.mirror().facts(block) {
            facts.undo_until_ms = until;
        }
    }

    pub(super) fn push_undo(&self, block: &str, until: u64) {
        lock(&self.undo).push((block.to_owned(), until));
    }

    pub(super) fn pop_undo(&self, block: &str) {
        lock(&self.undo).retain(|(closed, _)| closed != block);
    }

    /// Only Broski's newest close, still within its time, is one Rex's undo would reopen.
    pub(super) fn newest_undo(&self, block: &str, now_ms: u64) -> Result<(), ReplyError> {
        let mut undo = lock(&self.undo);
        undo.retain(|(_, until)| *until > now_ms);
        match undo.last() {
            Some((newest, _)) if newest == block => Ok(()),
            Some(_) => Err(ReplyError::new(
                ErrorKind::Conflict,
                "only the terminal closed last can be brought back",
            )),
            None => Err(ReplyError::new(
                ErrorKind::Finished,
                "the close can no longer be undone",
            )),
        }
    }

    /// The undo window passed: a terminal still waiting for it is gone.
    pub(super) fn undo_expired(&self, block: &str, until: u64) {
        let expired = {
            let mut mirror = self.mirror();
            let waiting = mirror
                .facts(block)
                .is_some_and(|facts| facts.undo_until_ms == Some(until));
            waiting && mirror.remove(block)
        };
        if expired {
            self.removed(block);
        }
        lock(&self.undo).retain(|(closed, at)| !(closed == block && *at == until));
    }
}
