//! Repaints, and what the control client reports outside answers. tmux never repaints a control
//! client, so a channel is repainted when it attaches, when its window's layout changes, after
//! tmux paused and continued its pane, and when it falls `MAX_BACKLOG` behind.

use broski_mux_proto::Reset;

use super::{push_output, size_control, tell, wake, Sizing, State, Viewer, Viewers};
use crate::connector::{Downstream, ProviderEvent};
use crate::tmux::control::{Events, Reply};
use crate::tmux::paint::{self, Probe};
use crate::tmux::server::Cmd;

/// Output held for a phone that is not reading; past it the channel is repainted instead.
const MAX_BACKLOG: usize = 1024 * 1024;

impl Viewers {
    /// From here on the channel's output is in the paint, until the paint arrives.
    pub(super) fn repaint(&self, state: &mut State, id: u64) {
        let sizing = state.sizing(id);
        let Some(viewer) = state.list.get_mut(&id) else {
            return;
        };
        let on_reply = self.callback(sizing, id, Viewers::painted);
        if self
            .commands
            .submit(&paint::capture(viewer.pane), Some(on_reply))
            .is_ok()
        {
            viewer.repaints += 1;
            viewer.queue.clear();
            viewer.queued = 0;
        }
    }

    /// Only the newest repaint is drawn: the output since the older one is in it.
    fn painted(&self, id: u64, sizing: Sizing, reply: Reply) {
        let mut state = self.lock();
        let Some(viewer) = state.list.get_mut(&id) else {
            return;
        };
        viewer.painted += 1;
        if viewer.painting() {
            return;
        }
        let drawn = reply.ok().and_then(|blocks| {
            let [probe, history, screen, main] = &blocks[..] else {
                return None;
            };
            let probe = Probe::parse(probe.first()?)?;
            Some((probe, paint::paint(&probe, history, screen, main)))
        });
        let Some((probe, bytes)) = drawn else {
            self.nudge.notify_one();
            wake(viewer);
            return;
        };
        let history_bytes = u32::try_from(bytes.len()).expect("a paint is a few MiB at most");
        viewer
            .queue
            .push_back(Downstream::Reset(Reset { history_bytes }));
        let size = size_control(&probe, sizing);
        viewer.size = Some(size);
        viewer.queue.push_back(Downstream::SizeControl(size));
        push_output(viewer, &bytes);
        wake(viewer);
    }

    /// Tells the channel the size `reply`'s last line probed, when it changed.
    pub(super) fn report(&self, id: u64, sizing: Sizing, reply: Reply) {
        let probe = reply
            .ok()
            .and_then(|blocks| Probe::parse(blocks.last()?.first()?));
        let mut state = self.lock();
        let Some(viewer) = state.list.get_mut(&id) else {
            return;
        };
        let Some(probe) = probe else {
            viewer.ready = None;
            return;
        };
        tell(viewer, size_control(&probe, sizing));
    }

    fn viewers_where(&self, state: &State, on: impl Fn(&Viewer) -> bool) -> Vec<u64> {
        let live = |viewer: &&Viewer| viewer.closed.is_none();
        let ids = state
            .list
            .iter()
            .filter(|(_, viewer)| live(viewer) && on(viewer));
        ids.map(|(id, _)| *id).collect()
    }
}

impl Events for Viewers {
    /// A pane's bytes without its OSC 52, whose copies are told; tmux passes a pane's program's
    /// bytes to a control client as the program wrote them.
    fn output(&self, pane: u32, bytes: &[u8]) {
        let mut state = self.lock();
        let scanned = state.osc52.entry(pane).or_default().scan(bytes);
        for text in scanned.copies {
            let terminal = format!("%{pane}");
            self.report
                .emit(ProviderEvent::Clipboard { terminal, text });
        }
        let watching = |viewer: &Viewer| viewer.pane == pane && !viewer.painting();
        for id in self.viewers_where(&state, watching) {
            let viewer = state.list.get_mut(&id).expect("listed");
            push_output(viewer, &scanned.output);
            wake(viewer);
            if viewer.queued > MAX_BACKLOG {
                self.repaint(&mut state, id);
            }
        }
    }

    fn lost(&self, pane: u32) {
        let mut state = self.lock();
        for id in self.viewers_where(&state, |viewer| viewer.pane == pane) {
            self.repaint(&mut state, id);
        }
    }

    /// Continued at once: a pane left paused would send this client nothing more.
    fn paused(&self, pane: u32) {
        let resume = Cmd::new(["refresh-client", "-A", &format!("%{pane}:continue")]);
        let _ = self.commands.submit(&[resume], None);
    }

    fn continued(&self, pane: u32) {
        self.lost(pane);
    }

    fn layout(&self, window: u32) {
        let mut state = self.lock();
        for id in self.viewers_where(&state, |viewer| viewer.window == window) {
            self.repaint(&mut state, id);
        }
        drop(state);
        self.nudge();
    }

    fn structure(&self) {
        self.nudge();
    }

    fn ended(&self) {
        self.lock().ended = true;
        self.nudge();
    }
}
