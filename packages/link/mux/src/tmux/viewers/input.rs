//! What a channel sends upstream: typing goes to the pane as bytes (`send-keys -H`, tmux's one
//! input path), and typing, resizing, focusing and claiming decide who sizes the window.

use std::time::Instant;

use broski_mux_proto::{AttachMode, ErrorKind, ReplyError, Resize};

use super::{State, Viewers};
use crate::connector::Upstream;
use crate::tmux::server::Cmd;

/// Bytes typed per `send-keys -H` command.
const KEYS_PER_COMMAND: usize = 512;

impl Viewers {
    pub(in crate::tmux) fn upstream(&self, id: u64, upstream: Upstream) -> Result<(), ReplyError> {
        let mut state = self.lock();
        let viewer = state
            .list
            .get_mut(&id)
            .ok_or_else(|| ReplyError::new(ErrorKind::NotFound, "the channel is detached"))?;
        if viewer.closed.is_some() {
            return Err(ReplyError::new(
                ErrorKind::Finished,
                "the terminal has ended",
            ));
        }
        let observes = viewer.mode == AttachMode::Observe;
        if observes && matches!(upstream, Upstream::Input(_) | Upstream::Claim(true)) {
            return Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the channel only watches",
            ));
        }
        match upstream {
            Upstream::Input(bytes) => return self.typed(&mut state, id, &bytes),
            Upstream::Claim(true) => {
                viewer.mode = AttachMode::Active;
                self.claim(&mut state, id);
            }
            Upstream::Claim(false) => self.give_back(&mut state, id),
            Upstream::Resize(size) => self.resized(&mut state, id, size),
            Upstream::Focus(true) if viewer.mode == AttachMode::Active => self.take(&mut state, id),
            Upstream::Focus(_) | Upstream::Facts(_) | Upstream::AutomaticInput(_) => {}
        }
        Ok(())
    }

    /// Typing takes the size back for a channel that lost it, as typing on the Mac takes it
    /// there; so does focusing it.
    fn typed(&self, state: &mut State, id: u64, bytes: &[u8]) -> Result<(), ReplyError> {
        let viewer = state.list.get_mut(&id).expect("checked by the caller");
        if bytes.is_empty() {
            return Ok(());
        }
        let target = format!("%{}", viewer.pane);
        let keys: Vec<Cmd> = bytes
            .chunks(KEYS_PER_COMMAND)
            .map(|chunk| {
                let hex = chunk.iter().map(|byte| format!("{byte:02x}"));
                Cmd::new(
                    ["send-keys", "-t", &target, "-H"]
                        .map(String::from)
                        .into_iter()
                        .chain(hex),
                )
            })
            .collect();
        self.commands.submit(&keys, None)?;
        viewer.mode = AttachMode::Active;
        state.typed_at = Some(Instant::now());
        self.take(state, id);
        Ok(())
    }

    /// Claims the size unless this channel holds it already.
    fn take(&self, state: &mut State, id: u64) {
        let leads = state.list[&id].size.is_some_and(|size| size.phone_leads);
        if state.claimer != Some(id) || !leads {
            self.claim(state, id);
        }
    }

    fn resized(&self, state: &mut State, id: u64, size: Resize) {
        let viewer = state.list.get_mut(&id).expect("checked by the caller");
        viewer.grid = size;
        if state.claimer == Some(id) {
            self.ask(state, id);
        } else if viewer.mode == AttachMode::Active {
            self.claim(state, id);
        }
    }
}
