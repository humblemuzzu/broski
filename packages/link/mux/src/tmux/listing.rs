//! The server's structure: listed by one `list-panes -a` every 2 s, and at once when a control
//! client sees a window or session change. tmux tells no one when a title, a folder or what runs
//! in a pane changes, so the poll goes on while channels are attached.

use std::collections::BTreeMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use broski_mux_proto::{Group, ProviderState, Terminal, CLOSE_EXITED, CLOSE_PROVIDER_GONE};

use super::server::RunError;
use super::structure::{self, Pane};
use super::{Inner, State};
use crate::connector::ProviderEvent;

const POLL: Duration = Duration::from_secs(2);

pub(super) async fn poll(inner: Weak<Inner>) {
    loop {
        let Some(strong) = inner.upgrade() else {
            return;
        };
        strong.refresh().await;
        let nudge = Arc::clone(&strong.nudge);
        drop(strong);
        tokio::select! {
            () = tokio::time::sleep(POLL) => {}
            () = nudge.notified() => {}
        }
    }
}

impl Inner {
    pub(super) async fn refresh(&self) {
        let _one = self.listing.lock().await;
        match self.server.run(&[structure::list_panes()]).await {
            Ok(lines) => self.listed(structure::panes(&lines)),
            Err(RunError::NoServer) => self.gone(),
            Err(RunError::Failed(why)) => {
                self.set_state(&mut self.lock(), ProviderState::Error, Some(why));
            }
        }
    }

    fn listed(&self, panes: Vec<Pane>) {
        let snapshot = structure::snapshot(&panes);
        let mut state = self.lock();
        let printed = printed(&state.panes, &panes);
        state.panes = panes.into_iter().map(|pane| (pane.id, pane)).collect();
        self.set_state(&mut state, ProviderState::Connected, None);
        self.report_snapshot(&mut state, snapshot);
        for pane in printed {
            self.report.emit(ProviderEvent::Printed(format!("%{pane}")));
        }
        self.sync_clients(&mut state);
        let State { panes, closing, .. } = &mut *state;
        closing.retain(|pane| panes.contains_key(pane));
    }

    /// Every channel follows the listing; a client that ended is let go of.
    pub(super) fn sync_clients(&self, state: &mut State) {
        let State {
            panes,
            closing,
            clients,
            ..
        } = state;
        clients.retain(|_, client| {
            let Some(client) = client.upgrade() else {
                return false;
            };
            client.viewers.sync(panes, closing, CLOSE_EXITED);
            !client.viewers.ended()
        });
    }

    /// The server is gone, and every channel with it: closing its last pane ends it too. A
    /// listing that only failed leaves the channels to their control clients.
    fn gone(&self) {
        let mut state = self.lock();
        state.panes.clear();
        for client in state.clients.values().filter_map(Weak::upgrade) {
            client
                .viewers
                .sync(&state.panes, &state.closing, CLOSE_PROVIDER_GONE);
        }
        state.clients.clear();
        state.closing.clear();
        self.set_state(&mut state, ProviderState::NotRunning, None);
        self.report_snapshot(&mut state, (Vec::new(), Vec::new()));
    }

    fn report_snapshot(&self, state: &mut State, snapshot: (Vec<Group>, Vec<Terminal>)) {
        if state.reported.as_ref() == Some(&snapshot) {
            return;
        }
        state.reported = Some(snapshot.clone());
        let (groups, terminals) = snapshot;
        self.report
            .emit(ProviderEvent::Snapshot { groups, terminals });
    }
}

/// The panes whose window printed since the last listing, so the hub reads their previews again.
/// tmux keeps a window's last output in whole seconds, so a window that printed within the last
/// poll counts again rather than be missed when it printed twice in one second.
fn printed(before: &BTreeMap<u32, Pane>, now: &[Pane]) -> Vec<u32> {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .saturating_sub(POLL)
        .as_secs();
    now.iter()
        .filter(|pane| {
            before
                .get(&pane.id)
                .is_some_and(|old| old.activity != pane.activity || pane.activity >= since)
        })
        .map(|pane| pane.id)
        .collect()
}
