//! A provider whose reports the test makes, and a source that finds whatever the test puts in it.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use broski_mux::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, MuxHub, ProviderEvent,
    ProviderSink, SendOutcome, SendRequest, Uploaded,
};
use broski_mux_proto::{
    AttachMode, ErrorKind, ProviderCaps, ProviderKind, ProviderState, ReplyError, Resize, Terminal,
};

use super::MemorySettings;

/// Reports through the sink the hub gave it; the sink of its latest start is kept. Its screens all
/// read as `screen`, and it counts the reads.
#[derive(Default)]
pub struct Scripted {
    id: &'static str,
    pub sink: Mutex<Option<ProviderSink>>,
    pub starts: AtomicUsize,
    pub stops: AtomicUsize,
    pub screen: Mutex<String>,
    pub reads: AtomicUsize,
}

impl Scripted {
    pub fn new(id: &'static str) -> Arc<Scripted> {
        Arc::new(Scripted {
            id,
            ..Scripted::default()
        })
    }

    pub fn emit(&self, event: ProviderEvent) {
        self.sink
            .lock()
            .expect("sink")
            .as_ref()
            .expect("started")
            .emit(event);
    }
}

pub fn refused<T>() -> BoxFuture<'static, Result<T, ReplyError>> {
    Box::pin(async { Err(ReplyError::new(ErrorKind::Unsupported, "scripted")) })
}

impl Connector for Scripted {
    fn id(&self) -> &str {
        self.id
    }
    fn kind(&self) -> ProviderKind {
        ProviderKind::Tmux
    }
    fn label(&self) -> &str {
        "Scripted"
    }
    fn start(&self, sink: ProviderSink) {
        sink.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
            caps: ProviderCaps::default(),
        });
        *self.sink.lock().expect("sink") = Some(sink);
        self.starts.fetch_add(1, Ordering::Relaxed);
    }
    fn stop(&self) {
        self.stops.fetch_add(1, Ordering::Relaxed);
    }
    fn attach<'a>(
        &'a self,
        _: &'a str,
        _: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        refused()
    }
    fn send<'a>(
        &'a self,
        _: &'a str,
        _: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        refused()
    }
    /// Reports from inside the read, which deadlocks a hub that reads under its own lock.
    fn read_screen<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<String, ReplyError>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.emit(ProviderEvent::Printed("unknown".into()));
        let screen = self.screen.lock().expect("screen").clone();
        Box::pin(async move { Ok(screen) })
    }
    fn interrupt<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        refused()
    }
    fn create(&self, _: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        refused()
    }
    fn close<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<(), ReplyError>> {
        refused()
    }
    fn undo_close<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        refused()
    }
    fn upload<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: Vec<u8>,
    ) -> BoxFuture<'a, Result<Uploaded, ReplyError>> {
        refused()
    }
}

/// A source that finds whatever the test put in it, and counts how often it was asked.
#[derive(Clone, Default)]
pub struct Found(pub Arc<Mutex<Vec<Arc<Scripted>>>>, pub Arc<AtomicUsize>);

impl Discovery for Found {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        self.1.fetch_add(1, Ordering::Relaxed);
        let found = self
            .0
            .lock()
            .expect("found")
            .iter()
            .map(|c| Arc::clone(c) as Arc<dyn Connector>)
            .collect();
        Box::pin(async move { found })
    }
}

pub fn terminal(id: &str, title: &str) -> Terminal {
    Terminal {
        id: id.to_owned(),
        provider: String::new(),
        group: Some("g1".to_owned()),
        title: title.to_owned(),
        cwd: None,
        cols: 80,
        rows: 24,
        agent: None,
        foreground: None,
        status: None,
        owner: None,
        exited: None,
        undo_until_ms: None,
    }
}

pub async fn hub_with(providers: &[Arc<Scripted>], settings: MemorySettings) -> (MuxHub, Found) {
    let found = Found::default();
    found
        .0
        .lock()
        .expect("found")
        .extend(providers.iter().cloned());
    let hub = MuxHub::start(
        Box::new(settings),
        vec![Box::new(found.clone())],
        super::home(),
    )
    .await;
    (hub, found)
}

pub fn attach_request() -> AttachRequest {
    AttachRequest {
        mode: AttachMode::Passive,
        size: Resize {
            cols: 80,
            rows: 24,
            cell_w_px: 0,
            cell_h_px: 0,
        },
        facts: None,
    }
}
