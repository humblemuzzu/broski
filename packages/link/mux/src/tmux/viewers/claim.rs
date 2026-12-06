//! Who sizes a pane's window. A control client that never asked for a size is left out of window
//! sizing, so watching is free; claiming asks for the phone's grid (`refresh-client -C`) and
//! giving back sets `ignore-size`, after which every other attached client sizes the window as
//! if this one were not there.
//!
//! Under `window-size latest`, tmux's default, only the window's latest client sizes it, and a
//! client can become that only for its session's current window (`switch-client` to its own
//! session). So a claim first probes the pane: its window must be the one the session shows, or
//! no other client may be attached. Otherwise taking the size would resize the window the Mac
//! shows instead, and the channel keeps watching at the Mac's size.

use broski_mux_proto::{AttachMode, SizeControl};

use super::{grid_of, size_control, tell, Sizing, State, Viewers};
use crate::tmux::control::Reply;
use crate::tmux::paint::{self, Probe};
use crate::tmux::server::Cmd;

impl Viewers {
    pub(super) fn claim(&self, state: &mut State, id: u64) {
        let sizing = state.sizing(id);
        let Some(viewer) = state.list_mut(id) else {
            return;
        };
        if viewer.claiming {
            return;
        }
        let on_reply = self.callback(sizing, id, Viewers::probed);
        viewer.claiming = self
            .commands
            .submit(&[paint::probe(viewer.pane)], Some(on_reply))
            .is_ok();
    }

    fn probed(&self, id: u64, sizing: Sizing, reply: Reply) {
        let probe = reply
            .ok()
            .and_then(|blocks| Probe::parse(blocks.first()?.first()?));
        let mut state = self.lock();
        let Some(viewer) = state.list_mut(id) else {
            return;
        };
        viewer.claiming = false;
        let Some(probe) = probe else {
            viewer.ready = None;
            return;
        };
        let may = probe.window_active || probe.clients <= 1;
        if viewer.mode != AttachMode::Active || !may {
            tell(viewer, size_control(&probe, sizing));
            return;
        }
        let (pane, grid) = (viewer.pane, grid_of(viewer.grid));
        if let Some(before) = state.claimer.replace(id).filter(|before| *before != id) {
            if let Some(size) = state.list_mut(before).and_then(|viewer| viewer.size) {
                let lost = SizeControl {
                    phone_leads: false,
                    ..size
                };
                tell(state.list_mut(before).expect("just read"), lost);
            }
        }
        state.asked = Some(grid);
        let mut cmds = Vec::new();
        if std::mem::take(&mut state.ignoring) {
            cmds.push(Cmd::new(["refresh-client", "-f", "!ignore-size"]));
        }
        if probe.window_active {
            cmds.push(Cmd::new([
                "switch-client",
                "-E",
                "-t",
                &format!("${}", self.session),
            ]));
        }
        cmds.push(size_command(grid));
        cmds.push(paint::probe(pane));
        let on_reply = self.callback(state.sizing(id), id, Viewers::report);
        let _ = self.commands.submit(&cmds, Some(on_reply));
    }

    /// The claimer's new grid goes to tmux at once.
    pub(super) fn ask(&self, state: &mut State, id: u64) {
        let Some(viewer) = state.list_mut(id) else {
            return;
        };
        let (pane, grid) = (viewer.pane, grid_of(viewer.grid));
        state.asked = Some(grid);
        let on_reply = self.callback(state.sizing(id), id, Viewers::report);
        let _ = self
            .commands
            .submit(&[size_command(grid), paint::probe(pane)], Some(on_reply));
    }

    pub(super) fn give_back(&self, state: &mut State, id: u64) {
        let Some(viewer) = state.list_mut(id) else {
            return;
        };
        if viewer.mode == AttachMode::Active {
            viewer.mode = AttachMode::Passive;
        }
        let pane = viewer.pane;
        if state.claimer == Some(id) {
            self.release(state, Some((id, pane)));
        }
    }

    /// `ignore-size` alone changes no window: asking for a size again makes tmux size them anew.
    /// `told` is the channel to tell the size that follows.
    pub(super) fn release(&self, state: &mut State, told: Option<(u64, u32)>) {
        state.claimer = None;
        state.ignoring = true;
        let Some(asked) = state.asked else {
            return;
        };
        let mut cmds = vec![
            Cmd::new(["refresh-client", "-f", "ignore-size"]),
            size_command(asked),
        ];
        let on_reply = told.map(|(id, pane)| {
            cmds.push(paint::probe(pane));
            self.callback(state.sizing(id), id, Viewers::report)
        });
        let _ = self.commands.submit(&cmds, on_reply);
    }
}

fn size_command((cols, rows): (u16, u16)) -> Cmd {
    Cmd::new(["refresh-client", "-C", &format!("{cols}x{rows}")])
}
