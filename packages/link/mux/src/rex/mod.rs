//! Rex, whose server keeps terminals running: its sessions and windows are groups, the terminal
//! blocks in its windows are terminals. Broski watches and types into them over Rex's control
//! WebSocket and one data stream per watched block, written against the installed server's own
//! protocol reference (`/llms.txt`, API revision 24). Doc: `docs/architecture/terminals.md` §5.

mod clipboard;
mod control;
mod data;
mod discovery;
mod events;
mod facts;
mod hold;
mod lane;
mod methods;
mod mirror;
mod paint;
mod pump;
mod rpc;
mod state;
mod status;
mod stream;
mod sync;
mod tap;
mod upload;
mod viewer;
mod wire;
mod ws;

use std::sync::{Arc, Mutex, PoisonError};

use broski_mux_proto::{ProviderCaps, ProviderKind, ReplyError};

use crate::connector::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, SendOutcome, SendRequest, Upload,
    UploadRequest,
};
use crate::hub::ProviderSink;
use crate::report::Task;
pub use discovery::RexDiscovery;
use state::Shared;

const ID: &str = "rex:default";
const LABEL: &str = "Rex";
/// Rex has no path for emulator replies apart from typing, and needs none: its server runs the
/// terminal and answers the program's queries itself, so a phone's replies would be answered twice.
const CAPS: ProviderCaps = ProviderCaps {
    passive_attach: true,
    size_control: true,
    size_release: true,
    automatic_input: false,
    atomic_send: true,
    undo_close: true,
    native_upload: true,
    status: true,
    groups: true,
    create: true,
    read_screen: true,
    clipboard: true,
};

/// What the server's terminal blocks can do, `has` naming the block methods they provide. A copy
/// is told by Rex's own `clipboard_written` and `selection_copied` events, read whole with
/// `clipboard_read` and `blob_read` when too large for the event.
fn caps(has: impl Fn(&str) -> bool) -> ProviderCaps {
    ProviderCaps {
        size_control: has("resize"),
        size_release: has("resize"),
        atomic_send: has("write"),
        native_upload: has("upload_begin"),
        status: has("program_status"),
        read_screen: has("format"),
        clipboard: has("clipboard_read") && has("blob_read"),
        ..CAPS
    }
}

pub struct RexServer {
    shared: Arc<Shared>,
    run: Mutex<Option<Task>>,
}

impl RexServer {
    fn new(shared: Arc<Shared>) -> RexServer {
        RexServer {
            shared,
            run: Mutex::new(None),
        }
    }

    fn set_run(&self, run: Option<Task>) {
        *self.run.lock().unwrap_or_else(PoisonError::into_inner) = run;
    }
}

impl Connector for RexServer {
    fn id(&self) -> &str {
        ID
    }

    fn kind(&self) -> ProviderKind {
        ProviderKind::Rex
    }

    fn label(&self) -> &str {
        LABEL
    }

    fn start(&self, sink: ProviderSink) {
        self.shared.report.set(Some(sink));
        let shared = Arc::clone(&self.shared);
        self.set_run(Some(Task(tokio::spawn(sync::run(shared)))));
    }

    /// The control connection closes with a close frame, so Rex ends this client at once: its
    /// attachments and the blocks it owned go with it.
    fn stop(&self) {
        self.shared.report.set(None);
        self.set_run(None);
        self.shared.stop();
    }

    fn attach<'a>(
        &'a self,
        terminal: &'a str,
        request: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        Box::pin(async move {
            let at = self.shared.at(terminal)?;
            viewer::attach(&self.shared, at, request).await
        })
    }

    fn send<'a>(
        &'a self,
        terminal: &'a str,
        request: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        Box::pin(
            async move { methods::send(&self.shared, &self.shared.at(terminal)?, request).await },
        )
    }

    fn read_screen<'a>(
        &'a self,
        terminal: &'a str,
        lines: u32,
    ) -> BoxFuture<'a, Result<String, ReplyError>> {
        Box::pin(async move {
            methods::read_screen(&self.shared, &self.shared.at(terminal)?, lines).await
        })
    }

    fn interrupt<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move { methods::interrupt(&self.shared, &self.shared.at(terminal)?).await })
    }

    fn create(&self, request: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        Box::pin(methods::create(&self.shared, request))
    }

    fn close<'a>(
        &'a self,
        terminal: &'a str,
        undo_secs: u32,
    ) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move {
            methods::close(&self.shared, &self.shared.at(terminal)?, undo_secs).await
        })
    }

    fn undo_close<'a>(&'a self, terminal: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(methods::undo_close(&self.shared, terminal))
    }

    fn upload<'a>(
        &'a self,
        terminal: &'a str,
        request: UploadRequest,
    ) -> BoxFuture<'a, Result<Box<dyn Upload>, ReplyError>> {
        Box::pin(
            async move { upload::begin(&self.shared, &self.shared.at(terminal)?, request).await },
        )
    }
}
