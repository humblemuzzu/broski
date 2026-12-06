//! What one terminal holds under its lock: its output, its viewers and who of them leads the size.

use std::collections::BTreeMap;
use std::task::Waker;
use std::time::Instant;

use broski_mux_proto::{AttachMode, Closed, Terminal};

use super::paste::PasteMode;
use super::pty::Grid;
use crate::clipboard::Osc52;
use crate::ring::Ring;

/// The output kept for a viewer that attaches late or falls behind.
const RING_BYTES: usize = 512 * 1024;

pub(super) struct TermState {
    pub ring: Ring,
    pub viewers: BTreeMap<u64, Viewer>,
    next_viewer: u64,
    /// The active channel that last typed, resized, focused or claimed; its grid is the terminal's.
    pub leader: Option<u64>,
    pub grid: Grid,
    pub paste: PasteMode,
    /// Takes OSC 52 out of the output before anything keeps it.
    osc52: Osc52,
    pub human_at: Option<Instant>,
    pub last_output: Instant,
    pub output_ended: bool,
    /// A close was asked for: the end is reported as `closed`, not `exited`.
    pub closing: bool,
    /// What every viewer is told once it has read everything: the process ended.
    pub ended: Option<Closed>,
    /// The terminal is gone: every viewer is told at once.
    pub gone: Option<Closed>,
    pub record: Terminal,
    /// Until it is reaped: a pid read after that may already be another process's.
    pub shell_pid: Option<u32>,
}

pub(super) struct Viewer {
    pub mode: AttachMode,
    pub grid: Grid,
    /// Set when the provider is switched off: this viewer ends, the terminal does not.
    pub closed: Option<Closed>,
    waker: Option<Waker>,
}

impl TermState {
    pub(super) fn new(grid: Grid, record: Terminal, shell_pid: Option<u32>) -> TermState {
        TermState {
            ring: Ring::new(RING_BYTES, grid.cols, grid.rows),
            viewers: BTreeMap::new(),
            next_viewer: 1,
            leader: None,
            grid,
            paste: PasteMode::default(),
            osc52: Osc52::default(),
            human_at: None,
            last_output: Instant::now(),
            output_ended: false,
            closing: false,
            ended: None,
            gone: None,
            record,
            shell_pid,
        }
    }

    pub(super) fn add_viewer(&mut self, mode: AttachMode, grid: Grid) -> u64 {
        let id = self.next_viewer;
        self.next_viewer += 1;
        let viewer = Viewer {
            mode,
            grid,
            closed: None,
            waker: None,
        };
        self.viewers.insert(id, viewer);
        id
    }

    /// What the program printed, without its OSC 52; the texts it copied.
    pub(super) fn output(&mut self, bytes: &[u8]) -> Vec<String> {
        let scanned = self.osc52.scan(bytes);
        self.keep(&scanned.output);
        scanned.copies
    }

    /// The output ended: what was held as the start of an OSC 52 is output after all.
    pub(super) fn end_output(&mut self) {
        let held = self.osc52.flush();
        self.keep(&held);
        self.output_ended = true;
    }

    fn keep(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.ring.append(bytes);
        self.paste.scan(bytes);
        self.last_output = Instant::now();
        self.wake_all();
    }

    /// Why the viewer's channel ends now, if it does.
    pub(super) fn closed(&self, viewer: u64) -> Option<Closed> {
        self.gone.clone().or_else(|| {
            self.viewers
                .get(&viewer)
                .and_then(|viewer| viewer.closed.clone())
        })
    }

    pub(super) fn close_viewers(&mut self, closed: &Closed) {
        for viewer in self.viewers.values_mut() {
            viewer.closed = Some(closed.clone());
        }
        self.wake_all();
    }

    /// Whose emulator answers the program's queries: the leader's, else the first viewer that may
    /// type, so a query is answered once.
    pub(super) fn answers_queries(&self, viewer: u64) -> bool {
        match self.leader {
            Some(leader) => leader == viewer,
            None => self
                .viewers
                .iter()
                .find(|(_, viewer)| viewer.mode != AttachMode::Observe)
                .is_some_and(|(id, _)| *id == viewer),
        }
    }

    pub(super) fn park(&mut self, viewer: u64, waker: &Waker) {
        if let Some(viewer) = self.viewers.get_mut(&viewer) {
            if !viewer
                .waker
                .as_ref()
                .is_some_and(|parked| parked.will_wake(waker))
            {
                viewer.waker = Some(waker.clone());
            }
        }
    }

    pub(super) fn wake_all(&mut self) {
        for viewer in self.viewers.values_mut() {
            if let Some(waker) = viewer.waker.take() {
                waker.wake();
            }
        }
    }

    /// Records the grid and leader in the output when either changed, and tells every viewer.
    pub(super) fn mark(&mut self) {
        if self.ring.mark(self.grid.cols, self.grid.rows, self.leader) {
            self.wake_all();
        }
    }
}
