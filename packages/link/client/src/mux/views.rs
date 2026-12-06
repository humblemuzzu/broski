//! The terminal views this phone holds on one machine, each attached to a channel of the machine's
//! own numbering, and what a channel's frames do to its view.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::limits::MAX_CHANNELS;
use broski_mux_proto::{
    AttachAnswer, AttachMode, AttachParams, Closed, ErrorKind, Resize, Status, Terminal,
    CLOSE_PROVIDER_GONE,
};
use tokio::sync::Notify;
use tokio::time::Instant;

use super::queue::{Item, Taken, ViewQueue};
use super::view::MuxTerminalUpdate;
use crate::attach::AttachRetry;
use crate::error::ClientError;

/// A channel open this long had its provider back: a later `provider_gone` starts a new run of
/// attaches, with the whole retry window.
const STABLE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// Attached on no channel; the machine attaches it when the link can carry it.
    Detached,
    /// The attach `request` is out.
    Attaching(u64),
    Attached(u32),
    /// Its provider went away under it: it attaches again after a pause.
    Waiting,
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
    /// The attaches made since its provider went away, and the pause before the next.
    retry: AttachRetry,
    /// Its provider went away under it and it has not attached since.
    rejoining: bool,
    attached_at: Option<Instant>,
}

/// What a frame or an answer asks of the machine beside the view itself.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Effect {
    Nothing,
    /// Let go of the channel on the machine (a CLOSE from the phone).
    Release(u32),
    /// Attach view `key` again after the pause.
    AttachAfter(u64, Duration),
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

    /// A program in the terminal copied `text`: offered to the UI, never put on the phone's
    /// pasteboard here.
    pub(crate) fn copied(&mut self, text: String) {
        if self.phase != Phase::Done {
            self.queue.copied(text);
        }
    }

    pub(crate) fn fail(&mut self, message: String) {
        self.end(MuxTerminalUpdate::Failed { message });
    }

    fn end(&mut self, update: MuxTerminalUpdate) {
        self.phase = Phase::Done;
        self.queue.end(update);
    }

    /// `provider_gone` passes once the provider is back (a core or server restarting, a source
    /// finding it again), so the view attaches again. Any other reason ends it: the terminal
    /// ended (`exited`, `closed`), or the machine cannot stream it on a channel (`unsupported`),
    /// which another attach would only meet again.
    fn closed(&mut self, key: u64, closed: Closed, now: Instant) -> Effect {
        let rejoins = closed.reason == CLOSE_PROVIDER_GONE;
        let end = MuxTerminalUpdate::Closed {
            reason: closed.reason,
            exit_code: closed.exit_code,
            signal: closed.signal,
        };
        if !rejoins {
            self.end(end);
            return Effect::Nothing;
        }
        if self
            .attached_at
            .take()
            .is_some_and(|at| now.duration_since(at) >= STABLE)
        {
            self.retry.succeeded();
        }
        let effect = self.rejoin(key, end, now);
        if matches!(effect, Effect::AttachAfter(..)) {
            self.queue.push(Item::Reattaching);
        }
        effect
    }

    /// While its provider is away, an attach refused `provider_offline`, or `not_found` while the
    /// hub does not run the provider (its source has not found it again yet), is tried again.
    /// Any other refusal ends the view.
    fn refused(&mut self, key: u64, error: ClientError, provider_up: bool, now: Instant) -> Effect {
        let away = match &error {
            ClientError::Mux { kind, .. } => {
                *kind == ErrorKind::ProviderOffline
                    || (*kind == ErrorKind::NotFound && !provider_up)
            }
            _ => false,
        };
        let end = MuxTerminalUpdate::Failed {
            message: error.to_string(),
        };
        if self.rejoining && away {
            return self.rejoin(key, end, now);
        }
        self.end(end);
        Effect::Nothing
    }

    /// Waits for the next attach, pausing longer each time; `end` once that has gone on for the
    /// whole retry window.
    fn rejoin(&mut self, key: u64, end: MuxTerminalUpdate, now: Instant) -> Effect {
        match self.retry.failed(now) {
            Some(pause) => {
                self.phase = Phase::Waiting;
                self.rejoining = true;
                Effect::AttachAfter(key, pause)
            }
            None => {
                self.end(end);
                Effect::Nothing
            }
        }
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
            retry: AttachRetry::default(),
            rejoining: false,
            attached_at: None,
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

    /// The machine let go of every channel: the views attached or attaching attach again, and
    /// an attached one tells its UI so.
    pub(crate) fn lost(&mut self) {
        self.channels.clear();
        for view in self.views.values_mut() {
            if matches!(view.phase, Phase::Attached(_)) {
                view.queue.push(Item::Reattaching);
            }
            if matches!(view.phase, Phase::Attaching(_) | Phase::Attached(_)) {
                view.phase = Phase::Detached;
            }
        }
    }

    /// The pause before attaching view `key` again is over: false when it went meanwhile.
    pub(crate) fn wake(&mut self, key: u64) -> bool {
        match self.views.get_mut(&key) {
            Some(view) if view.phase == Phase::Waiting => {
                view.phase = Phase::Detached;
                true
            }
            _ => false,
        }
    }

    /// The answer to the attach `request` of view `key`; `provider_up` says the hub runs the
    /// terminal's provider, as last heard. A channel nobody waits for any more is let go.
    pub(crate) fn attached(
        &mut self,
        key: u64,
        request: u64,
        answer: Result<AttachAnswer, ClientError>,
        provider_up: bool,
        now: Instant,
    ) -> Effect {
        let view = self
            .views
            .get_mut(&key)
            .filter(|view| view.phase == Phase::Attaching(request));
        match (view, answer) {
            (Some(view), Ok(answer)) => {
                view.phase = Phase::Attached(answer.channel);
                view.rejoining = false;
                view.attached_at = Some(now);
                view.queue.clear();
                view.queue.push(Item::Size {
                    cols: answer.cols,
                    rows: answer.rows,
                    leads: answer.leads,
                });
                self.channels.insert(answer.channel, key);
                Effect::Nothing
            }
            (Some(view), Err(error)) => view.refused(key, error, provider_up, now),
            (None, Ok(answer)) => Effect::Release(answer.channel),
            (None, Err(_)) => Effect::Nothing,
        }
    }

    /// One item of a channel. A frame for a channel no view holds any more is late, and dropped.
    pub(crate) fn on_channel(&mut self, channel: u32, item: ChannelItem, now: Instant) -> Effect {
        let Some((&key, view)) = self
            .channels
            .get(&channel)
            .and_then(|key| Some((key, self.views.get_mut(key)?)))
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
            ChannelItem::Closed(closed) => {
                let effect = view.closed(key, closed, now);
                self.channels.remove(&channel);
                effect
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
