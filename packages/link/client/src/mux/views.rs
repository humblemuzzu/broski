//! The terminal views this phone holds on one machine, each attached to a channel of the machine's
//! own numbering, and what a channel's frames do to its view.

use std::collections::BTreeMap;
use std::sync::Arc;

use broski_mux_proto::limits::MAX_CHANNELS;
use broski_mux_proto::{
    AttachAnswer, AttachMode, AttachParams, Closed, Resize, Status, Terminal, CLOSE_UNSUPPORTED,
};
use tokio::sync::Notify;

use super::queue::{Item, Taken, ViewQueue};
use super::view::MuxTerminalUpdate;
use crate::error::ClientError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// Attached on no channel; the machine attaches it when the link can carry it.
    Detached,
    /// The attach `request` is out.
    Attaching(u64),
    Attached(u32),
    /// The UI left more output untaken than the view holds: the stream was dropped and the
    /// channel let go. It attaches again, from a repaint, when the UI pulls next.
    Stalled,
    /// Closed or refused: nothing attaches again.
    Done,
}

pub(crate) struct ViewState {
    terminal: String,
    mode: AttachMode,
    /// The phone's grid and cell size, as the last resize gave them.
    size: Resize,
    phase: Phase,
    title: Option<String>,
    status: Option<Status>,
    queue: ViewQueue,
}

/// What a frame or an answer asks of the machine beside the view itself.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Effect {
    Nothing,
    /// Let go of the channel on the machine (a CLOSE from the phone).
    Release(u32),
    /// The view is detached: attach it.
    Attach,
}

/// One channel item, decoded before the machine's lock is taken.
pub(crate) enum ChannelItem {
    Stream(Item),
    Closed(Closed),
}

pub(crate) enum TakeView {
    Taken(Taken),
    /// The view stalled and the UI pulls again: attach it, then wait.
    Reattach(Arc<Notify>),
}

impl ViewState {
    pub(crate) fn needs_attach(&self) -> bool {
        self.phase == Phase::Detached
    }

    pub(crate) fn attach_params(&self) -> AttachParams {
        AttachParams {
            terminal: self.terminal.clone(),
            mode: self.mode,
            cols: self.size.cols,
            rows: self.size.rows,
            cell_w: self.size.cell_w_px,
            cell_h: self.size.cell_h_px,
            facts: None,
        }
    }

    pub(crate) fn resize(&mut self, size: Resize) {
        self.size = size;
    }

    pub(crate) fn attaching(&mut self, request: u64) {
        self.phase = Phase::Attaching(request);
    }

    pub(crate) fn channel(&self) -> Option<u32> {
        match self.phase {
            Phase::Attached(channel) => Some(channel),
            _ => None,
        }
    }

    pub(crate) fn terminal(&self) -> &str {
        &self.terminal
    }

    /// The title and status the workspace reports for the terminal, when they changed.
    pub(crate) fn describe(&mut self, terminal: &Terminal) {
        if self.title.as_ref() != Some(&terminal.title) {
            self.title = Some(terminal.title.clone());
            self.queue.title(terminal.title.clone());
        }
        if self.status != terminal.status {
            self.status.clone_from(&terminal.status);
            self.queue.status(terminal.status.clone());
        }
    }

    pub(crate) fn fail(&mut self, message: String) {
        self.phase = Phase::Done;
        self.queue.end(MuxTerminalUpdate::Failed { message });
    }
}

#[derive(Default)]
pub(crate) struct Views {
    next: u64,
    views: BTreeMap<u64, ViewState>,
    /// Which view each channel the machine opened for this phone feeds.
    channels: BTreeMap<u32, u64>,
}

impl Views {
    pub(crate) fn open(
        &mut self,
        terminal: String,
        mode: AttachMode,
        size: Resize,
    ) -> Result<u64, ClientError> {
        if self.views.len() >= MAX_CHANNELS {
            return Err(ClientError::InvalidRequest {
                detail: format!("a phone views at most {MAX_CHANNELS} terminals of a Mac"),
            });
        }
        self.next += 1;
        let view = ViewState {
            terminal,
            mode,
            size,
            phase: Phase::Detached,
            title: None,
            status: None,
            queue: ViewQueue::new(),
        };
        self.views.insert(self.next, view);
        Ok(self.next)
    }

    /// The view goes; the channel to let go of, when it has one. An attach still out lets its
    /// channel go when its answer finds the view gone.
    pub(crate) fn close(&mut self, key: u64) -> Option<u32> {
        let view = self.views.remove(&key)?;
        view.queue.notify.notify_one();
        let channel = view.channel()?;
        self.channels.remove(&channel);
        Some(channel)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.views.is_empty()
    }

    pub(crate) fn get_mut(&mut self, key: u64) -> Option<&mut ViewState> {
        self.views.get_mut(&key)
    }

    pub(crate) fn keys(&self) -> Vec<u64> {
        self.views.keys().copied().collect()
    }

    pub(crate) fn of_terminal<'a>(
        &'a mut self,
        terminal: &'a str,
    ) -> impl Iterator<Item = &'a mut ViewState> {
        self.views
            .values_mut()
            .filter(move |view| view.terminal == terminal)
    }

    /// The machine let go of every channel: the views attached or attaching attach again.
    pub(crate) fn lost(&mut self) {
        self.channels.clear();
        for view in self.views.values_mut() {
            if matches!(view.phase, Phase::Attaching(_) | Phase::Attached(_)) {
                view.phase = Phase::Detached;
            }
        }
    }

    /// The answer to the attach `request` of view `key`. A channel nobody waits for any more is
    /// let go.
    pub(crate) fn attached(
        &mut self,
        key: u64,
        request: u64,
        answer: Result<AttachAnswer, ClientError>,
    ) -> Effect {
        let view = self
            .views
            .get_mut(&key)
            .filter(|view| view.phase == Phase::Attaching(request));
        match (view, answer) {
            (Some(view), Ok(answer)) => {
                view.phase = Phase::Attached(answer.channel);
                view.queue.clear();
                view.queue.push(Item::Size {
                    cols: answer.cols,
                    rows: answer.rows,
                    leads: answer.leads,
                });
                self.channels.insert(answer.channel, key);
                Effect::Nothing
            }
            (Some(view), Err(error)) => {
                view.fail(error.to_string());
                Effect::Nothing
            }
            (None, Ok(answer)) => Effect::Release(answer.channel),
            (None, Err(_)) => Effect::Nothing,
        }
    }

    /// One item of a channel. A frame for a channel no view holds any more is late, and dropped.
    pub(crate) fn on_channel(&mut self, channel: u32, item: ChannelItem) -> Effect {
        let Some(view) = self
            .channels
            .get(&channel)
            .and_then(|key| self.views.get_mut(key))
        else {
            return Effect::Nothing;
        };
        match item {
            ChannelItem::Stream(item) => {
                if view.queue.push(item) {
                    return Effect::Nothing;
                }
                view.phase = Phase::Stalled;
                self.channels.remove(&channel);
                Effect::Release(channel)
            }
            ChannelItem::Closed(closed) if closed.reason == CLOSE_UNSUPPORTED => {
                view.phase = Phase::Detached;
                self.channels.remove(&channel);
                Effect::Attach
            }
            ChannelItem::Closed(closed) => {
                view.phase = Phase::Done;
                view.queue.end(MuxTerminalUpdate::Closed {
                    reason: closed.reason,
                    exit_code: closed.exit_code,
                    signal: closed.signal,
                });
                self.channels.remove(&channel);
                Effect::Nothing
            }
        }
    }

    pub(crate) fn take(&mut self, key: u64) -> TakeView {
        let Some(view) = self.views.get_mut(&key) else {
            return TakeView::Taken(Taken::Finished);
        };
        if view.phase == Phase::Stalled {
            view.phase = Phase::Detached;
            return TakeView::Reattach(Arc::clone(&view.queue.notify));
        }
        TakeView::Taken(view.queue.take())
    }

    /// The machine ended: every view fails with why.
    pub(crate) fn end(&mut self, error: &ClientError) {
        self.channels.clear();
        for view in self.views.values_mut() {
            if view.phase != Phase::Done {
                view.fail(error.to_string());
            }
        }
    }
}
