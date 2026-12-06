//! One attach: herdr-core's frames for its channel turned into the hub's `Downstream`, in byte
//! order, and the hub's `Upstream` turned into herdr-core's frames. herdr-core is credited as the
//! feed is taken, never as frames arrive, so a phone that falls behind falls behind inside
//! herdr-core, which drops the backlog and repaints it.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll, Waker};

use broski_mux_proto::limits::DATA_CHUNK_BYTES;
use broski_mux_proto::{
    AttachMode, Closed, ErrorKind, ReplyError, Reset, SizeControl, CLOSE_CLOSED, CLOSE_EXITED,
    CLOSE_PROVIDER_GONE,
};
use serde::Deserialize;
use serde_json::Value;

use super::conn::Conn;
use super::wire::{self, AUTOMATIC_INPUT, CREDIT, DATA, FACTS, FOCUS, RESIZE, WINDOW};
use crate::connector::{Downstream, Feed, Upstream, UpstreamHandle};

/// herdr-core starts every paint with CAN, which also cancels a sequence the backlog cut off.
const CAN: u8 = 0x18;
/// Credit is handed back in steps this large, so a trickle of echo is not a frame per keystroke
/// and herdr-core always has most of its window.
const CREDIT_STEP: u32 = WINDOW / 4;

pub(super) struct Stream {
    terminal: String,
    mode: AttachMode,
    state: Mutex<State>,
}

struct State {
    channel: Option<u32>,
    items: VecDeque<Downstream>,
    waker: Option<Waker>,
    /// Set once the channel ended, and the feed's last item from then on.
    ended: Option<Closed>,
    detached: bool,
    /// DATA herdr-core may still send before it waits for credit.
    window: u32,
    /// DATA the feed took that herdr-core was not credited for yet.
    owed: u32,
    /// The next DATA may be a paint: the first after attaching, and the first after the window ran
    /// out (only a viewer that stalled can have had its backlog replaced by a repaint).
    paint_due: bool,
    /// The phone's grid, which a claim sizes the terminal to.
    grid: (u16, u16),
    automatic_input: bool,
    sizing: Sizing,
}

/// Who leads the size. A core with `size_control` says so in the stream; an older one only
/// reports the grid (as `size` events), so leading is inferred from this channel's own activity.
enum Sizing {
    Told,
    Inferred {
        host: (u16, u16),
        claimed: bool,
        told: Option<SizeControl>,
    },
}

/// The CLOSE herdr-core sends when a terminal ends: `reason` as in its terminal records.
#[derive(Deserialize)]
struct Ended {
    reason: String,
    #[serde(default)]
    exit_code: Option<i32>,
    #[serde(default)]
    signal: Option<i32>,
}

impl Stream {
    pub(super) fn new(
        terminal: &str,
        mode: AttachMode,
        grid: (u16, u16),
        automatic_input: bool,
    ) -> Stream {
        Stream {
            terminal: terminal.to_owned(),
            mode,
            state: Mutex::new(State {
                channel: None,
                items: VecDeque::new(),
                waker: None,
                ended: None,
                detached: false,
                window: WINDOW,
                owed: 0,
                paint_due: true,
                grid,
                automatic_input,
                sizing: Sizing::Told,
            }),
        }
    }

    pub(super) fn terminal(&self) -> &str {
        &self.terminal
    }

    /// The attach answered. Called by the connection's reader before it reads the next frame.
    pub(super) fn opened(&self, channel: u32, result: &Value) {
        let mut state = self.lock();
        state.channel = Some(channel);
        state.automatic_input &= result["automatic_input"] == true;
        if result["size_control"] != true {
            state.sizing = Sizing::Inferred {
                host: grid_of(&result["terminal"]),
                claimed: self.mode == AttachMode::Active,
                told: None,
            };
            state.tell();
        }
    }

    /// One frame for this channel; true when it ends the channel.
    pub(super) fn receive(&self, kind: u8, payload: &[u8]) -> bool {
        let mut state = self.lock();
        match kind {
            DATA => state.output(payload),
            wire::SIZE_CONTROL => {
                if let Some((cols, rows, leads)) = wire::size_control(payload) {
                    state.push(Downstream::SizeControl(SizeControl {
                        cols,
                        rows,
                        phone_leads: leads,
                        repaint_follows: false,
                    }));
                }
            }
            wire::CLOSE => {
                state.end(closed_from(payload));
                return true;
            }
            _ => {}
        }
        false
    }

    /// The terminal's grid changed, as a core without `size_control` reports it.
    pub(super) fn host_resized(&self, cols: u16, rows: u16) {
        let mut state = self.lock();
        let grid = state.grid;
        if let Sizing::Inferred { host, claimed, .. } = &mut state.sizing {
            *host = (cols, rows);
            *claimed &= grid == (cols, rows);
        }
        state.tell();
    }

    pub(super) fn lost(&self) {
        self.lock().end(Closed {
            reason: CLOSE_PROVIDER_GONE.to_owned(),
            exit_code: None,
            signal: None,
        });
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl State {
    fn push(&mut self, item: Downstream) {
        if self.ended.is_some() {
            return;
        }
        self.items.push_back(item);
        if let Some(waker) = self.waker.take() {
            waker.wake();
        }
    }

    fn output(&mut self, payload: &[u8]) {
        let len = u32::try_from(payload.len()).unwrap_or(u32::MAX);
        self.window = self.window.saturating_sub(len);
        if self.paint_due && payload.first() == Some(&CAN) {
            // A paint is the screen herdr-core renders, never the program's own bytes, so it holds
            // no query the phone could answer late.
            self.push(Downstream::Reset(Reset { history_bytes: 0 }));
        }
        self.paint_due = self.window == 0;
        for chunk in payload.chunks(DATA_CHUNK_BYTES) {
            self.push(Downstream::Output(chunk.to_vec()));
        }
    }

    fn end(&mut self, closed: Closed) {
        if self.ended.is_none() {
            self.push(Downstream::Closed(closed.clone()));
            self.ended = Some(closed);
        }
    }

    /// This channel typed, resized, focused or claimed: herdr-core gives it the size.
    fn claimed(&mut self) {
        if let Sizing::Inferred { claimed, .. } = &mut self.sizing {
            *claimed = true;
            self.tell();
        }
    }

    /// Tells the phone the inferred size when it changed.
    fn tell(&mut self) {
        let grid = self.grid;
        let Sizing::Inferred {
            host,
            claimed,
            told,
        } = &mut self.sizing
        else {
            return;
        };
        let now = SizeControl {
            cols: host.0,
            rows: host.1,
            phone_leads: *claimed && *host == grid,
            repaint_follows: false,
        };
        if *told != Some(now) {
            *told = Some(now);
            self.push(Downstream::SizeControl(now));
        }
    }

    fn open_channel(&self) -> Result<u32, ReplyError> {
        match self.channel {
            Some(channel) if !self.detached && self.ended.is_none() => Ok(channel),
            _ => Err(ReplyError::new(
                ErrorKind::NotFound,
                "the channel is detached",
            )),
        }
    }
}

pub(super) struct StreamFeed {
    pub(super) stream: Arc<Stream>,
    pub(super) conn: Arc<Conn>,
}

impl Feed for StreamFeed {
    fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Downstream> {
        let mut state = self.stream.lock();
        let Some(item) = state.items.pop_front() else {
            if let Some(closed) = &state.ended {
                return Poll::Ready(Downstream::Closed(closed.clone()));
            }
            state.waker = Some(cx.waker().clone());
            return Poll::Pending;
        };
        if let Downstream::Output(bytes) = &item {
            state.owed += u32::try_from(bytes.len()).expect("an output chunk is 16 KiB at most");
            self.credit(&mut state);
        }
        Poll::Ready(item)
    }
}

impl StreamFeed {
    fn credit(&self, state: &mut State) {
        let Some(channel) = state.channel else {
            return;
        };
        let stalled = state.window < CREDIT_STEP;
        if (state.owed >= CREDIT_STEP || stalled)
            && self.conn.send(channel, CREDIT, &state.owed.to_le_bytes())
        {
            state.window = state.window.saturating_add(state.owed);
            state.owed = 0;
        }
    }
}

impl Drop for StreamFeed {
    fn drop(&mut self) {
        let channel = {
            let mut state = self.stream.lock();
            state.detached = true;
            state.channel.filter(|_| state.ended.is_none())
        };
        if let Some(channel) = channel {
            self.conn.leave(channel);
        }
    }
}

pub(super) struct StreamInput {
    pub(super) stream: Arc<Stream>,
    pub(super) conn: Arc<Conn>,
}

/// herdr-core leads by activity: the typing viewer that last sent DATA, RESIZE or FOCUS(1) sets
/// the size. A claim is a RESIZE to the phone's grid. There is no release: the size stays until
/// the Mac (or another screen) types, resizes or focuses there, so `Claim(false)` does nothing.
impl UpstreamHandle for StreamInput {
    fn send(&self, upstream: Upstream) -> Result<(), ReplyError> {
        let mut state = self.stream.lock();
        let channel = state.open_channel()?;
        let watches = self.stream.mode == AttachMode::Observe;
        match upstream {
            Upstream::Input(_) | Upstream::Claim(true) if watches => Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the channel only watches",
            )),
            Upstream::Input(bytes) => {
                state.claimed();
                self.conn.send_input(channel, DATA, &bytes)
            }
            Upstream::AutomaticInput(bytes) if state.automatic_input && !watches => {
                self.conn.send_input(channel, AUTOMATIC_INPUT, &bytes)
            }
            Upstream::Resize(size) if !watches => {
                state.grid = (size.cols, size.rows);
                state.claimed();
                self.control(channel, RESIZE, &wire::grid(size.cols, size.rows))
            }
            Upstream::Focus(focused) if !watches => {
                if focused {
                    state.claimed();
                }
                self.control(channel, FOCUS, &[u8::from(focused)])
            }
            Upstream::Facts(facts) => self.conn.send_input(channel, FACTS, &facts),
            Upstream::Claim(true) => {
                state.claimed();
                let (cols, rows) = state.grid;
                self.control(channel, RESIZE, &wire::grid(cols, rows))
            }
            // Without `automatic_input` herdr-core would take the replies as typing, which claims the
            // size; it answers the program's queries itself.
            Upstream::AutomaticInput(_)
            | Upstream::Resize(_)
            | Upstream::Focus(_)
            | Upstream::Claim(false) => Ok(()),
        }
    }
}

impl StreamInput {
    fn control(&self, channel: u32, kind: u8, payload: &[u8]) -> Result<(), ReplyError> {
        if self.conn.send(channel, kind, payload) {
            Ok(())
        } else {
            Err(ReplyError::new(
                ErrorKind::ProviderOffline,
                "herdr-core went away",
            ))
        }
    }
}

/// `exited` (with its code or signal) when the program ended, `closed` when it was killed, else the
/// terminal went with its holder or core.
fn closed_from(payload: &[u8]) -> Closed {
    let ended = serde_json::from_slice::<Ended>(payload).ok();
    let (reason, exit_code, signal) = match ended {
        Some(ended) => match ended.reason.as_str() {
            "exited" | "signaled" => (CLOSE_EXITED, ended.exit_code, ended.signal),
            "killed" => (CLOSE_CLOSED, None, None),
            _ => (CLOSE_PROVIDER_GONE, None, None),
        },
        None => (CLOSE_PROVIDER_GONE, None, None),
    };
    Closed {
        reason: reason.to_owned(),
        exit_code,
        signal,
    }
}

pub(super) fn grid_of(record: &Value) -> (u16, u16) {
    let side = |key: &str| {
        record[key]
            .as_u64()
            .and_then(|n| u16::try_from(n).ok())
            .unwrap_or_default()
    };
    (side("cols"), side("rows"))
}
