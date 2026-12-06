//! One Broski terminal: its process, read from the moment it starts whether or not anyone
//! watches, its one writer, and its end, reported once after the output settles.

use std::io;
use std::os::unix::process::ExitStatusExt;
use std::path::Path;
use std::process::ExitStatus;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use broski_mux_proto::{
    AttachMode, Closed, ErrorKind, Exit, ReplyError, SendGate, Terminal, CLOSE_CLOSED, CLOSE_EXITED,
};
use tokio::process::Child;
use tokio::sync::{mpsc, watch, Notify};
use tracing::debug;

use super::foreground;
use super::login::LoginShell;
use super::pty::{self, Grid, Pty};
use super::state::TermState;
use super::writer::Writer;
use crate::connector::{ProviderEvent, SendOutcome, SendRequest, HUMAN_QUIET};
use crate::report::{Reporter, Task};

const READ_CHUNK: usize = 64 * 1024;
const START_GRID: Grid = Grid {
    cols: 80,
    rows: 24,
    cell_w: 0,
    cell_h: 0,
};
/// From SIGTERM to SIGKILL: interactive shells ignore SIGTERM.
const KILL_GRACE: Duration = Duration::from_millis(300);
/// The output of a process that just ended is waited for until it was quiet this long, never
/// past the cap: a background job may hold the terminal open after the shell is gone.
const OUTPUT_QUIET: Duration = Duration::from_millis(100);
const OUTPUT_QUIET_CAP: Duration = Duration::from_secs(1);
const SETTLE_POLL: Duration = Duration::from_millis(10);
const CTRL_C: u8 = 0x03;

/// Signals reach the process only through the task that waits for it, so none is ever sent to a
/// pid that task has already reaped.
enum Signal {
    Winch,
    Terminate,
}

pub(super) struct Shared {
    pub(super) state: Mutex<TermState>,
    pty: Arc<Pty>,
    pub(super) writer: Writer,
    signals: mpsc::UnboundedSender<Signal>,
    exited: watch::Sender<bool>,
    pub(super) reporter: Reporter,
    /// Poked by every read of output: what runs in front may have changed.
    pub(super) printed: Notify,
}

/// A terminal in the provider's list; dropping it stops the reading and the writing.
pub(super) struct Slot {
    pub id: String,
    pub shared: Arc<Shared>,
    pub born: u64,
    _reader: Task,
    _writer: Task,
    _foreground: Task,
}

impl Slot {
    pub(super) fn start(
        id: String,
        shell: &LoginShell,
        cwd: &Path,
        argv: Option<&[String]>,
        reporter: Reporter,
        born: u64,
    ) -> io::Result<Slot> {
        let (pty, child) = pty::spawn(shell.command(cwd, argv), START_GRID)?;
        let pty = Arc::new(pty);
        let (writer, writer_task) = Writer::start(Arc::clone(&pty));
        let (signals, signals_rx) = mpsc::unbounded_channel();
        let record = Terminal {
            id: id.clone(),
            provider: String::new(),
            group: None,
            title: shell.title(argv),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            cols: START_GRID.cols,
            rows: START_GRID.rows,
            agent: None,
            foreground: None,
            status: None,
            owner: None,
            exited: None,
            undo_until_ms: None,
            linked: None,
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(TermState::new(START_GRID, record, child.id())),
            pty,
            writer,
            signals,
            exited: watch::channel(false).0,
            reporter,
            printed: Notify::new(),
        });
        tokio::spawn(watch_process(Arc::clone(&shared), child, signals_rx));
        let reader = Task(tokio::spawn(read_output(Arc::clone(&shared))));
        let foreground = Task(tokio::spawn(foreground::watch(Arc::clone(&shared))));
        Ok(Slot {
            id,
            shared,
            born,
            _reader: reader,
            _writer: writer_task,
            _foreground: foreground,
        })
    }
}

impl Shared {
    pub(super) fn lock(&self) -> MutexGuard<'_, TermState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn ended(&self) -> bool {
        self.lock().ended.is_some()
    }

    /// Reports the terminal as it is, under its lock, so reports of it reach the hub in order.
    pub(super) fn report(&self) {
        let state = self.lock();
        if state.gone.is_none() {
            self.reporter
                .emit(ProviderEvent::Upserted(Box::new(state.record.clone())));
        }
    }

    /// Makes `viewer` the leader and the terminal its grid. An observer never leads, and nobody
    /// leads a terminal that has ended.
    pub(super) fn lead(&self, state: &mut TermState, viewer: u64) {
        if live(state).is_err() {
            return;
        }
        let Some(entry) = state.viewers.get_mut(&viewer) else {
            return;
        };
        if entry.mode == AttachMode::Observe {
            return;
        }
        entry.mode = AttachMode::Active;
        let grid = entry.grid;
        state.leader = Some(viewer);
        if grid != state.grid {
            self.resize(state, grid);
        }
        state.mark();
    }

    pub(super) fn release(&self, state: &mut TermState, viewer: u64) {
        if state.leader == Some(viewer) {
            state.leader = None;
            state.mark();
        }
    }

    pub(super) fn detach(&self, viewer: u64) {
        let mut state = self.lock();
        state.viewers.remove(&viewer);
        self.release(&mut state, viewer);
    }

    pub(super) async fn send(&self, request: SendRequest) -> Result<SendOutcome, ReplyError> {
        let written = {
            let state = self.lock();
            live(&state)?;
            match request.gate {
                SendGate::RequireIdle => return Ok(SendOutcome::Unsupported),
                SendGate::RespectHuman
                    if state.human_at.is_some_and(|at| at.elapsed() < HUMAN_QUIET) =>
                {
                    return Ok(SendOutcome::HumanTyping)
                }
                SendGate::RespectHuman => {}
            }
            let bytes = state.paste.encode(&request.text);
            self.writer.paste(bytes, request.submit)?
        };
        written.await.map_err(|_| finished())?;
        Ok(SendOutcome::Sent)
    }

    pub(super) fn interrupt(&self) -> Result<(), ReplyError> {
        live(&self.lock())?;
        self.writer.write(vec![CTRL_C])
    }

    /// Ends the process (SIGTERM, then SIGKILL) and resolves once its end is reported.
    pub(super) async fn terminate(&self) {
        {
            let mut state = self.lock();
            if state.ended.is_some() {
                return;
            }
            state.closing = true;
        }
        let _ = self.signals.send(Signal::Terminate);
        let _ = self.exited.subscribe().wait_for(|exited| *exited).await;
    }

    /// Every viewer ends at once, told how the process ended when it did.
    pub(super) fn gone(&self) {
        let mut state = self.lock();
        let ended = state.ended.clone();
        state.gone = Some(ended.unwrap_or_else(|| closed(CLOSE_CLOSED, None)));
        state.wake_all();
    }

    fn resize(&self, state: &mut TermState, grid: Grid) {
        if let Err(error) = self.pty.resize(grid) {
            debug!(%error, "terminal not resized");
            return;
        }
        state.grid = grid;
        let _ = self.signals.send(Signal::Winch);
        if (state.record.cols, state.record.rows) != (grid.cols, grid.rows) {
            state.record.cols = grid.cols;
            state.record.rows = grid.rows;
            self.reporter
                .emit(ProviderEvent::Upserted(Box::new(state.record.clone())));
        }
    }

    fn end(&self, exit: Exit) {
        let mut state = self.lock();
        let reason = if state.closing {
            CLOSE_CLOSED
        } else {
            CLOSE_EXITED
        };
        state.ended = Some(closed(reason, Some(exit)));
        state.record.exited = Some(exit);
        state.record.foreground = None;
        state.wake_all();
        if state.gone.is_none() {
            self.reporter
                .emit(ProviderEvent::Upserted(Box::new(state.record.clone())));
        }
        drop(state);
        self.exited.send_replace(true);
    }
}

pub(super) fn live(state: &TermState) -> Result<(), ReplyError> {
    if state.ended.is_some() || state.gone.is_some() {
        return Err(finished());
    }
    Ok(())
}

fn finished() -> ReplyError {
    ReplyError::new(ErrorKind::Finished, "the terminal has ended")
}

fn closed(reason: &str, exit: Option<Exit>) -> Closed {
    Closed {
        reason: reason.to_owned(),
        exit_code: exit.and_then(|exit| exit.code),
        signal: exit.and_then(|exit| exit.signal),
    }
}

async fn read_output(shared: Arc<Shared>) {
    let mut buf = vec![0; READ_CHUNK];
    loop {
        match shared.pty.read(&mut buf).await {
            Ok(0) => break,
            Ok(read) => {
                let mut state = shared.lock();
                for text in state.output(&buf[..read]) {
                    let terminal = state.record.id.clone();
                    shared
                        .reporter
                        .emit(ProviderEvent::Clipboard { terminal, text });
                }
                drop(state);
                shared.printed.notify_one();
            }
            Err(error) => {
                debug!(%error, "terminal output stopped");
                break;
            }
        }
    }
    shared.lock().end_output();
}

async fn watch_process(
    shared: Arc<Shared>,
    mut child: Child,
    mut signals: mpsc::UnboundedReceiver<Signal>,
) {
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            Some(signal) = signals.recv() => match signal {
                Signal::Winch => send_signal(&child, libc::SIGWINCH),
                Signal::Terminate => break terminate(&mut child).await,
            },
        }
    };
    shared.lock().shell_pid = None;
    settle(&shared).await;
    let exit = match status {
        Ok(status) => exit_of(status),
        Err(error) => {
            debug!(%error, "terminal process lost");
            Exit {
                code: None,
                signal: None,
            }
        }
    };
    shared.end(exit);
}

async fn terminate(child: &mut Child) -> io::Result<ExitStatus> {
    send_signal(child, libc::SIGTERM);
    if let Ok(status) = tokio::time::timeout(KILL_GRACE, child.wait()).await {
        return status;
    }
    child.start_kill()?;
    child.wait().await
}

fn send_signal(child: &Child, signal: libc::c_int) {
    let Some(pid) = child.id().and_then(|pid| libc::pid_t::try_from(pid).ok()) else {
        return;
    };
    // SAFETY: kill takes plain integers; the pid is a child this task has not reaped yet.
    unsafe { libc::kill(pid, signal) };
}

/// Until the terminal closed, or nothing arrived for `OUTPUT_QUIET`, at most `OUTPUT_QUIET_CAP`.
async fn settle(shared: &Shared) {
    let began = Instant::now();
    loop {
        let quiet = {
            let state = shared.lock();
            let since = state.last_output.max(began);
            state.output_ended || since.elapsed() >= OUTPUT_QUIET
        };
        if quiet || began.elapsed() >= OUTPUT_QUIET_CAP {
            return;
        }
        tokio::time::sleep(SETTLE_POLL).await;
    }
}

fn exit_of(status: ExitStatus) -> Exit {
    Exit {
        code: status.code(),
        signal: status.signal(),
    }
}
