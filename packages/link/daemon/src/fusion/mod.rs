//! Fusion: the Mac's terminals and the conversations the bridge knows. One task links each
//! terminal to the session its program runs (`links`, asking the bridge over the feed); another
//! turns the terminals' agent statuses into pushes (`pushes`), keeping quiet about a session the
//! bridge alerts about itself (`runs`). Doc: `docs/architecture/shared-terminals-architecture-plan.md` §7.

mod episodes;
mod links;
mod locate;
mod pushes;
mod runs;

use std::sync::Arc;

use broski_mux::MuxHub;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;

pub use self::runs::RecentRuns;
use crate::durations::Durations;
use crate::feed;
use crate::push::send::Pusher;
use crate::relay::RelayCommand;
use crate::store::Store;

pub struct Deps {
    pub hub: MuxHub,
    pub feed: feed::Handle,
    pub machine_id: String,
    pub store: Arc<Store>,
    pub relay: mpsc::Sender<RelayCommand>,
    pub runs: Arc<RecentRuns>,
    pub durations: Durations,
}

impl Deps {
    fn pusher(&self) -> Pusher<'_> {
        Pusher {
            machine_id: &self.machine_id,
            store: &self.store,
            relay: &self.relay,
        }
    }
}

pub fn spawn(deps: Deps, shutdown: &watch::Receiver<bool>, tasks: &mut JoinSet<()>) {
    let deps = Arc::new(deps);
    let terminals = deps.hub.watch_terminals();
    tasks.spawn(links::run(Arc::clone(&deps), terminals, shutdown.clone()));
    let terminals = deps.hub.watch_terminals();
    tasks.spawn(pushes::run(deps, terminals, shutdown.clone()));
}
