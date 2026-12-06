//! A terminal provider whose terminals the test sets: the daemon's hub takes it beside Broski's own
//! terminals as it takes herdr-core, so a phone test can see an agent's status (OSC 7501) that no
//! real shell under test reports. It opens nothing and streams nothing.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use broski_link_daemon::{Always, Discovery};
use broski_mux::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, ProviderEvent, ProviderSink,
    SendOutcome, SendRequest, Uploaded,
};
use broski_mux_proto::{
    ErrorKind, ProviderCaps, ProviderKind, ProviderState, ReplyError, Terminal,
};
use tokio::time::Instant;

use crate::WAIT;

pub const SCRIPTED_PROVIDER: &str = "script";

#[derive(Default)]
pub struct ScriptedTerminals {
    sink: Mutex<Option<ProviderSink>>,
}

impl ScriptedTerminals {
    pub fn new() -> Arc<ScriptedTerminals> {
        Arc::new(ScriptedTerminals::default())
    }

    pub(crate) fn source(self: &Arc<Self>) -> Box<dyn Discovery> {
        let connector: Arc<dyn Connector> = self.clone();
        Box::new(Always(connector))
    }

    /// Reports `terminals` as everything the provider has, once the hub started it.
    pub async fn set(&self, terminals: Vec<Terminal>) {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(sink) = self.lock().as_ref() {
                sink.emit(ProviderEvent::Snapshot {
                    groups: Vec::new(),
                    terminals,
                });
                return;
            }
            assert!(
                Instant::now() < deadline,
                "the hub never started the scripted terminals"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<ProviderSink>> {
        self.sink.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn refused<T>() -> BoxFuture<'static, Result<T, ReplyError>> {
    Box::pin(async { Err(ReplyError::new(ErrorKind::Unsupported, "scripted")) })
}

impl Connector for ScriptedTerminals {
    fn id(&self) -> &str {
        SCRIPTED_PROVIDER
    }
    fn kind(&self) -> ProviderKind {
        ProviderKind::HerdrCore
    }
    fn label(&self) -> &str {
        "Scripted"
    }
    fn start(&self, sink: ProviderSink) {
        let caps = ProviderCaps {
            status: true,
            ..ProviderCaps::default()
        };
        sink.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
            caps,
        });
        *self.lock() = Some(sink);
    }
    fn stop(&self) {
        *self.lock() = None;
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
    fn read_screen<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<String, ReplyError>> {
        refused()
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
