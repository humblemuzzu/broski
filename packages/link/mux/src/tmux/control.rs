//! A tmux control-mode client (`tmux -C attach`), read line by line. Every command is answered by
//! one block, in the order sent; its answer is handed to its callback in the reader, at its place
//! in the stream, so whatever the callback adds to a channel lands exactly between the output
//! tmux sent before the command ran and the output after.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use broski_mux_proto::{ErrorKind, ReplyError};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot};

use super::protocol::{self, Guard, Notification};
use super::server::{self, Cmd, RunError, Server};

/// One line from tmux; the rest of a longer one is dropped.
const MAX_LINE: usize = 1024 * 1024;
/// One block of an answer; past it the oldest lines go, so a capture keeps the screen.
const MAX_BLOCK: usize = 2 * 1024 * 1024;
/// Commands written to tmux and not yet taken; past it, more is refused.
const MAX_QUEUED: usize = 1024 * 1024;
/// tmux answers a line it cannot parse with one error block, however many commands it held.
const PARSE_ERROR: &[u8] = b"parse error";
/// From closing the client's input to killing it: tmux ends a control client at its input's end.
const EXIT_GRACE: Duration = Duration::from_secs(2);

pub(super) type Block = Vec<Vec<u8>>;
/// Each command's block, or the first error.
pub(super) type Reply = Result<Vec<Block>, String>;
pub(super) type OnReply = Box<dyn FnOnce(Reply) + Send>;

/// What the client reports outside answers, called from its reader.
pub(super) trait Events: Send + Sync {
    fn output(&self, pane: u32, bytes: &[u8]);
    /// Some of the pane's output was dropped: a line past its bound.
    fn lost(&self, pane: u32);
    fn paused(&self, pane: u32);
    fn continued(&self, pane: u32);
    fn layout(&self, window: u32);
    fn structure(&self);
    /// The client is gone: tmux exited, the session ended, or the client moved to another one.
    fn ended(&self);
}

struct Pending {
    blocks: usize,
    answered: Vec<Block>,
    error: Option<String>,
    on_reply: Option<OnReply>,
}

#[derive(Default)]
struct Queue {
    pending: VecDeque<Pending>,
    ended: bool,
}

enum Write {
    Line(Vec<u8>),
    Pause(Duration),
    /// Everything sent before is written; then the client's input closes and it ends.
    Close,
}

/// Commands to one control client, answered in order.
pub(super) struct Commands {
    queue: Mutex<Queue>,
    writes: mpsc::UnboundedSender<Write>,
    queued: Arc<AtomicUsize>,
}

pub(super) struct Answer(oneshot::Receiver<Reply>);

impl Answer {
    pub(super) async fn lines(self) -> Result<Vec<Vec<u8>>, ReplyError> {
        let reply = self
            .0
            .await
            .map_err(|_| ReplyError::new(ErrorKind::ProviderOffline, "the tmux client ended"))?;
        match reply {
            Ok(blocks) => Ok(blocks.into_iter().flatten().collect()),
            Err(message) => Err(RunError::Failed(message).into()),
        }
    }
}

/// What the client's tasks take when it starts.
pub(super) struct Wiring {
    writes: mpsc::UnboundedReceiver<Write>,
    queued: Arc<AtomicUsize>,
}

impl Commands {
    pub(super) fn new() -> (Arc<Commands>, Wiring) {
        let (writes, receiver) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let commands = Commands {
            queue: Mutex::new(Queue::default()),
            writes,
            queued: Arc::clone(&queued),
        };
        let wiring = Wiring {
            writes: receiver,
            queued,
        };
        (Arc::new(commands), wiring)
    }

    pub(super) fn submit(&self, cmds: &[Cmd], on_reply: Option<OnReply>) -> Result<(), ReplyError> {
        self.submit_after(None, cmds, on_reply)
    }

    /// `pause` holds back these commands and everything sent after them, so nothing of this
    /// client's lands in between.
    pub(super) fn submit_after(
        &self,
        pause: Option<Duration>,
        cmds: &[Cmd],
        on_reply: Option<OnReply>,
    ) -> Result<(), ReplyError> {
        let line = server::line(cmds);
        let mut queue = self.lock();
        if queue.ended {
            return Err(ReplyError::new(
                ErrorKind::ProviderOffline,
                "the tmux client ended",
            ));
        }
        if self.queued.load(Ordering::Relaxed) + line.len() > MAX_QUEUED {
            return Err(ReplyError::new(
                ErrorKind::Capacity,
                "tmux is not taking input",
            ));
        }
        self.queued.fetch_add(line.len(), Ordering::Relaxed);
        queue.pending.push_back(Pending {
            blocks: cmds.len(),
            answered: Vec::with_capacity(cmds.len()),
            error: None,
            on_reply,
        });
        if let Some(pause) = pause {
            let _ = self.writes.send(Write::Pause(pause));
        }
        let _ = self.writes.send(Write::Line(line));
        Ok(())
    }

    /// The lines every command printed.
    pub(super) async fn run(&self, cmds: &[Cmd]) -> Result<Vec<Vec<u8>>, ReplyError> {
        self.ask(None, cmds)?.lines().await
    }

    /// Sent now, answered when awaited: what is asked next is sent after it.
    pub(super) fn ask(&self, pause: Option<Duration>, cmds: &[Cmd]) -> Result<Answer, ReplyError> {
        let (sender, answer) = oneshot::channel();
        let on_reply: OnReply = Box::new(move |reply| {
            let _ = sender.send(reply);
        });
        self.submit_after(pause, cmds, Some(on_reply))?;
        Ok(Answer(answer))
    }

    /// No more commands: what was sent still reaches tmux, then the client ends.
    pub(super) fn close(&self) {
        let _ = self.writes.send(Write::Close);
    }

    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// One block of the oldest command waiting; its callback runs once all its blocks are in.
    fn answer(&self, block: Block, error: bool) {
        let done = {
            let mut queue = self.lock();
            let Some(pending) = queue.pending.front_mut() else {
                return;
            };
            if error && pending.error.is_none() {
                let first = block.first().map(Vec::as_slice).unwrap_or_default();
                pending.error = Some(String::from_utf8_lossy(first).into_owned());
                if first.starts_with(PARSE_ERROR) {
                    pending.blocks = 1;
                }
            }
            pending.answered.push(block);
            pending.blocks -= 1;
            if pending.blocks > 0 {
                return;
            }
            queue.pending.pop_front().expect("the front was there")
        };
        if let Some(on_reply) = done.on_reply {
            on_reply(done.error.map_or(Ok(done.answered), Err));
        }
    }

    /// Every command still waiting fails, and so does every one sent from now on.
    fn end(&self) {
        self.close();
        let pending = {
            let mut queue = self.lock();
            queue.ended = true;
            std::mem::take(&mut queue.pending)
        };
        for pending in pending {
            if let Some(on_reply) = pending.on_reply {
                on_reply(Err("the tmux client ended".to_owned()));
            }
        }
    }
}

/// Attaches a control client to `session` and starts reading it. Its tasks are never aborted:
/// commands sent just before it closes, a channel's last keystrokes, still reach tmux, and the
/// writer ends the process within `EXIT_GRACE` of `Commands::close`.
pub(super) fn start(
    server: &Server,
    session: u32,
    commands: Arc<Commands>,
    wiring: Wiring,
    events: Arc<dyn Events>,
) -> std::io::Result<()> {
    let mut child = server.control(session)?;
    let stdin = child.stdin.take().expect("stdin is piped");
    let stdout = child.stdout.take().expect("stdout is piped");
    tokio::spawn(write(child, stdin, wiring));
    tokio::spawn(read(stdout, session, commands, events));
    Ok(())
}

async fn write(mut child: Child, mut stdin: ChildStdin, mut wiring: Wiring) {
    while let Some(write) = wiring.writes.recv().await {
        match write {
            Write::Pause(pause) => tokio::time::sleep(pause).await,
            Write::Line(line) => {
                let written = stdin.write_all(&line).await;
                wiring.queued.fetch_sub(line.len(), Ordering::Relaxed);
                if written.is_err() {
                    break;
                }
            }
            Write::Close => break,
        }
    }
    drop(stdin);
    if tokio::time::timeout(EXIT_GRACE, child.wait())
        .await
        .is_err()
    {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

/// An answer block being read.
struct Open {
    guard: Guard,
    lines: VecDeque<Vec<u8>>,
    bytes: usize,
}

async fn read(stdout: ChildStdout, session: u32, commands: Arc<Commands>, events: Arc<dyn Events>) {
    let mut lines = BufReader::with_capacity(64 * 1024, stdout);
    let mut open: Option<Open> = None;
    while let Some((line, cut)) = next_line(&mut lines).await {
        if let Some(block) = &mut open {
            match protocol::closes(&line, &block.guard) {
                Some(error) => {
                    let block = open.take().expect("a block is open");
                    if block.guard.ours {
                        commands.answer(block.lines.into(), error);
                    }
                }
                None if block.guard.ours => keep(block, line),
                None => {}
            }
            continue;
        }
        match dispatch(&line, cut, session, events.as_ref()) {
            Step::On => {}
            Step::Open(guard) => {
                open = Some(Open {
                    guard,
                    lines: VecDeque::new(),
                    bytes: 0,
                });
            }
            Step::Stop => break,
        }
    }
    commands.end();
    events.ended();
}

enum Step {
    On,
    Open(Guard),
    Stop,
}

/// A line outside any block. A client moved to another session reads that session's panes, so
/// it ends like one whose session ended.
fn dispatch(line: &[u8], cut: bool, session: u32, events: &dyn Events) -> Step {
    match protocol::notification(line) {
        Notification::Begin(guard) => return Step::Open(guard),
        Notification::Output { pane, bytes } => {
            events.output(pane, &bytes);
            if cut {
                events.lost(pane);
            }
        }
        Notification::Pause(pane) => events.paused(pane),
        Notification::Continue(pane) => events.continued(pane),
        Notification::LayoutChange(window) => events.layout(window),
        Notification::Structure => events.structure(),
        Notification::SessionChanged(id) if id == session => {}
        Notification::SessionChanged(_) | Notification::Exit => return Step::Stop,
        Notification::Other => {}
    }
    Step::On
}

fn keep(block: &mut Open, line: Vec<u8>) {
    block.bytes += line.len();
    block.lines.push_back(line);
    while block.bytes > MAX_BLOCK {
        let oldest = block
            .lines
            .pop_front()
            .expect("over the bound means not empty");
        block.bytes -= oldest.len();
    }
}

/// The next line without its newline, and whether it was cut at `MAX_LINE`; `None` at the end.
async fn next_line(reader: &mut BufReader<ChildStdout>) -> Option<(Vec<u8>, bool)> {
    let mut line = Vec::new();
    let mut cut = false;
    loop {
        let buffer = reader.fill_buf().await.ok()?;
        if buffer.is_empty() {
            return None;
        }
        let newline = buffer.iter().position(|&byte| byte == b'\n');
        let chunk = &buffer[..newline.unwrap_or(buffer.len())];
        let room = MAX_LINE - line.len();
        cut |= chunk.len() > room;
        line.extend_from_slice(&chunk[..chunk.len().min(room)]);
        let used = newline.map_or(buffer.len(), |at| at + 1);
        reader.consume(used);
        if newline.is_some() {
            return Some((line, cut));
        }
    }
}
