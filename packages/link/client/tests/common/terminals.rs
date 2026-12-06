//! What the apps' Terminals tab and terminal screen do with a machine's terminals: a screen that
//! applies a view's updates as an emulator would, and waits on a workspace's snapshots.

use std::path::Path;
use std::sync::Arc;

use broski_client::broski_mux_proto::AttachMode;
use broski_client::{Machine, MuxSnapshot, MuxTerminalUpdate, MuxTerminalView, MuxWorkspace};
use broski_link_testkit::WAIT;
use tokio::time::{timeout_at, Instant};

/// A view's updates as a screen applies them.
pub struct Term {
    pub view: Arc<MuxTerminalView>,
    /// Output since the last reset.
    pub bytes: Vec<u8>,
    /// Every update but output, in order.
    pub marks: Vec<MuxTerminalUpdate>,
    /// The largest output update handed over.
    pub largest: usize,
}

impl Term {
    pub fn of(view: Arc<MuxTerminalView>) -> Term {
        Term {
            view,
            bytes: Vec::new(),
            marks: Vec::new(),
            largest: 0,
        }
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }

    /// The next update, applied.
    pub async fn next(&mut self, what: &str, deadline: Instant) -> MuxTerminalUpdate {
        let update = timeout_at(deadline, self.view.next_update())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {what}: {:?}", self.text()))
            .unwrap_or_else(|| panic!("the view ended while waiting for {what}"));
        match &update {
            MuxTerminalUpdate::Output { data } => {
                self.largest = self.largest.max(data.len());
                self.bytes.extend_from_slice(data);
            }
            MuxTerminalUpdate::Reset { .. } => {
                self.bytes.clear();
                self.marks.push(update.clone());
            }
            other => self.marks.push(other.clone()),
        }
        update
    }

    /// Pulls until the output since the last reset shows `text`.
    pub async fn until(&mut self, what: &str, text: &str) {
        let deadline = Instant::now() + WAIT;
        while !self.text().contains(text) {
            if let end @ (MuxTerminalUpdate::Closed { .. } | MuxTerminalUpdate::Failed { .. }) =
                self.next(what, deadline).await
            {
                panic!("the view ended ({end:?}) while waiting for {what}");
            }
        }
    }

    /// Pulls until an update `matches`, and returns it.
    pub async fn until_mark(
        &mut self,
        what: &str,
        matches: impl Fn(&MuxTerminalUpdate) -> bool,
    ) -> MuxTerminalUpdate {
        let deadline = Instant::now() + WAIT;
        loop {
            let update = self.next(what, deadline).await;
            if matches(&update) {
                return update;
            }
        }
    }

    /// Pulls until the view's last update, `Closed` or `Failed`.
    pub async fn end(&mut self, what: &str) -> MuxTerminalUpdate {
        self.until_mark(what, |update| {
            matches!(
                update,
                MuxTerminalUpdate::Closed { .. } | MuxTerminalUpdate::Failed { .. }
            )
        })
        .await
    }
}

/// A view at a 100 by 30 grid of 8 by 16 pixel cells.
pub fn attach(machine: &Arc<Machine>, terminal: &str, mode: AttachMode) -> Term {
    let view = Arc::clone(machine)
        .attach_terminal(terminal.to_owned(), mode, 100, 30, 8, 16)
        .expect("a view");
    Term::of(view)
}

/// Pulls the workspace's snapshots until one satisfies `done`.
pub async fn snapshot_until(
    workspace: &MuxWorkspace,
    what: &str,
    done: impl Fn(&MuxSnapshot) -> bool,
) -> MuxSnapshot {
    let deadline = Instant::now() + WAIT;
    loop {
        let snapshot = timeout_at(deadline, workspace.next_change())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {what}: {:?}", workspace.snapshot()))
            .expect("the workspace goes on");
        if done(&snapshot) {
            return snapshot;
        }
    }
}

/// A Broski terminal running the login shell in `folder`, once the workspace lists it.
pub async fn create(workspace: &MuxWorkspace, folder: &Path) -> String {
    let cwd = folder.to_string_lossy().into_owned();
    let terminal = workspace
        .create(Some("broski".to_owned()), Some(cwd), None)
        .await
        .expect("a terminal");
    snapshot_until(workspace, "the new terminal listed", |snapshot| {
        snapshot.terminals.iter().any(|known| known.id == terminal)
    })
    .await;
    terminal
}
