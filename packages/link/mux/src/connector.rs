//! What every terminal provider implements. The hub and the phone never branch on the provider,
//! only on the `ProviderCaps` it reports. Ids a connector reports and takes are its own; the hub
//! prefixes them with the provider id on the way out and strips the prefix on the way in.
//!
//! The hub never calls a connector while it holds its own lock, so a connector may report from
//! inside any of its methods and while holding any lock of its own.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use broski_mux_proto::{
    AttachMode, Closed, ErrorKind, Group, ProviderCaps, ProviderKind, ProviderState, ReplyError,
    Reset, Resize, SendGate, SizeControl, Status, Terminal, Uploaded,
};

use crate::hub::ProviderSink;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait Connector: Send + Sync + 'static {
    /// `broski`, `herdr-core:default`: unique on the machine, never containing `/`.
    fn id(&self) -> &str;
    fn kind(&self) -> ProviderKind;
    fn label(&self) -> &str;
    /// Starts reporting through `sink`: its state with what it can do, then what it has (a
    /// `Snapshot`, or one `Upserted` per terminal), then every change, until `stop`. It may report
    /// at once.
    fn start(&self, sink: ProviderSink);
    /// Stops reporting, and ends every channel attached through it with `CLOSE_PROVIDER_GONE`.
    fn stop(&self);
    /// The daemon is stopping: everything the provider runs for the daemon ends with it.
    fn shutdown(&self) -> BoxFuture<'_, ()> {
        self.stop();
        Box::pin(async {})
    }
    fn attach<'a>(
        &'a self,
        terminal: &'a str,
        request: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>>;
    fn send<'a>(
        &'a self,
        terminal: &'a str,
        request: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>>;
    /// The terminal's text: with `lines` 0 the screen alone, which reads only what is drawn
    /// (herdr-core fulfils a history read of a full-screen program by scrolling it); more reaches
    /// that far back into the history too.
    fn read_screen<'a>(
        &'a self,
        terminal: &'a str,
        lines: u32,
    ) -> BoxFuture<'a, Result<String, ReplyError>>;
    /// Ctrl+C, as the program would read it from a keyboard.
    fn interrupt<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>>;
    /// The new terminal's id.
    fn create(&self, request: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>>;
    fn close<'a>(
        &'a self,
        terminal: &'a str,
        undo_secs: u32,
    ) -> BoxFuture<'a, Result<(), ReplyError>>;
    fn undo_close<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>>;
    /// A file for the terminal, its bytes written as they arrive. Called only for a provider whose
    /// caps say `native_upload`; the hub keeps the file itself for any other.
    fn upload<'a>(
        &'a self,
        terminal: &'a str,
        request: UploadRequest,
    ) -> BoxFuture<'a, Result<Box<dyn Upload>, ReplyError>> {
        let _ = (terminal, request);
        Box::pin(async {
            Err(ReplyError::new(
                ErrorKind::Unsupported,
                "the provider takes no uploads itself",
            ))
        })
    }
}

/// A file of exactly `size` bytes, named `name` (the phone's name for it, unchecked).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UploadRequest {
    pub name: String,
    pub size: u64,
}

/// One file on its way, written in order. Dropped before `finish`, it is given up and nothing of
/// it stays.
pub trait Upload: Send {
    fn write<'a>(&'a mut self, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), ReplyError>>;
    /// Every byte was written: where the file landed.
    fn finish(self: Box<Self>) -> BoxFuture<'static, Result<Uploaded, ReplyError>>;
}

/// What a connector reports through its `ProviderSink`, with its own ids.
#[derive(Clone, Debug, PartialEq)]
pub enum ProviderEvent {
    /// What the provider can do comes with its state, so a connector that finds a method missing
    /// reports its state again without that capability. Until its first report a provider can do
    /// nothing.
    State {
        state: ProviderState,
        detail: Option<String>,
        caps: ProviderCaps,
    },
    /// Everything the provider has, replacing what it reported before.
    Snapshot {
        groups: Vec<Group>,
        terminals: Vec<Terminal>,
    },
    Groups(Vec<Group>),
    Upserted(Box<Terminal>),
    Removed(String),
    Status {
        terminal: String,
        status: Option<Status>,
    },
    /// The terminal printed since it last said so, so its preview is read again. Once a second is
    /// as often as it is read.
    Printed(String),
    /// A program in the terminal copied `text` (at most `MAX_CLIPBOARD_BYTES`): offered to the
    /// phones attached to it.
    Clipboard {
        terminal: String,
        text: String,
    },
}

#[derive(Clone, Debug, PartialEq)]
pub struct AttachRequest {
    pub mode: AttachMode,
    /// The phone's grid and cell size.
    pub size: Resize,
    /// The phone's display facts as JSON, as a FACTS frame carries them.
    pub facts: Option<Vec<u8>>,
}

/// Between a paste and its Enter, so a program that would read an Enter arriving with the paste
/// as part of it sees the paste end first. herdr-core waits the same before its Enter.
pub(crate) const PASTE_GAP: Duration = Duration::from_millis(200);
/// Someone who typed this recently is still typing: `respect_human` waits for them.
pub(crate) const HUMAN_QUIET: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendRequest {
    /// Never empty: the hub refuses that before any connector sees it.
    pub text: String,
    pub submit: bool,
    pub gate: SendGate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendOutcome {
    Sent,
    HumanTyping,
    Busy,
    Blocked,
    Unsupported,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CreateRequest {
    /// Where the terminal starts. A connector is always handed an absolute path to a folder: the
    /// hub puts the person's home in place of anything else, so every provider opens a terminal
    /// with no folder in the same place.
    pub cwd: String,
    pub argv: Option<Vec<String>>,
    pub group: Option<String>,
}

/// One attach: its output pulled through `feed`, its input pushed through `input`. Dropping it
/// detaches.
pub struct Attached {
    pub cols: u16,
    pub rows: u16,
    pub leads: bool,
    pub feed: Box<dyn Feed>,
    pub input: Box<dyn UpstreamHandle>,
}

/// The output of one attach, in byte order. Flow control is by the reader: the daemon polls only
/// while the phone's link can take more, so a connector that must credit its own upstream does so
/// as items are taken, never as they arrive.
pub trait Feed: Send {
    /// `Output` items carry at most `limits::DATA_CHUNK_BYTES`. `Closed` is the last item.
    fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Downstream>;
}

pub trait UpstreamHandle: Send {
    fn send(&self, upstream: Upstream) -> Result<(), ReplyError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Downstream {
    Output(Vec<u8>),
    /// Applies to the bytes after it.
    SizeControl(SizeControl),
    /// What follows is a full repaint: the phone resets its emulator first. Its `history_bytes`
    /// of `Output` after it are history the phone answers no queries in: a provider that repaints
    /// from its raw output counts that output; one that paints the screen it renders counts its
    /// paint, or 0.
    Reset(Reset),
    Closed(Closed),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Upstream {
    /// Typed by the person: it claims the size and counts as human typing.
    Input(Vec<u8>),
    /// The emulator's replies to the program's queries: never a claim, never human typing.
    AutomaticInput(Vec<u8>),
    Resize(Resize),
    Focus(bool),
    Facts(Vec<u8>),
    /// `true` takes the size for this channel, `false` gives it back.
    Claim(bool),
}

/// A source of providers: what it finds now, at start, on `mux.rescan` and on the hub's watch.
pub trait Discovery: Send + Sync {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>>;
}

/// A provider that is always there.
pub struct Always(pub Arc<dyn Connector>);

impl Discovery for Always {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        let found = vec![Arc::clone(&self.0)];
        Box::pin(async move { found })
    }
}
