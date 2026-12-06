//! A terminal provider whose reports the test makes: the daemon's hub takes it as it takes
//! herdr-core or tmux, and the test says what runs in front and what the agent's status is.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use broski_link_daemon::{Always, Discovery};
use broski_mux::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, ProviderEvent, ProviderSink,
    SendOutcome, SendRequest, Uploaded,
};
use broski_mux_proto::{
    ErrorKind, Foreground, ProviderCaps, ProviderKind, ProviderState, ReplyError, Status,
    StatusState, Terminal,
};

pub const PROVIDER: &str = "script";

#[derive(Default)]
pub struct ScriptedProvider {
    sink: Mutex<Option<ProviderSink>>,
}

impl ScriptedProvider {
    /// The provider, and the sources a test daemon finds it through.
    pub fn new() -> (Arc<ScriptedProvider>, Vec<Box<dyn Discovery>>) {
        let provider = Arc::new(ScriptedProvider::default());
        let connector: Arc<dyn Connector> = provider.clone();
        (provider, vec![Box::new(Always(connector))])
    }

    pub async fn emit(&self, event: ProviderEvent) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(sink) = self.sink.lock().expect("sink").as_ref() {
                sink.emit(event);
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the hub never started the scripted provider"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    pub async fn snapshot(&self, terminals: Vec<Terminal>) {
        self.emit(ProviderEvent::Snapshot {
            groups: Vec::new(),
            terminals,
        })
        .await;
    }
}

/// A terminal `native` with `pid` in front and the agent's status `state` since `at_ms`.
pub fn terminal(native: &str, pid: Option<u32>, status: Option<(StatusState, u64)>) -> Terminal {
    Terminal {
        id: native.into(),
        provider: String::new(),
        group: None,
        title: "release notes".into(),
        cwd: Some("/Users/me/src".into()),
        cols: 80,
        rows: 24,
        agent: Some("claude".into()),
        foreground: pid.map(|pid| Foreground {
            pid: Some(pid),
            name: "claude".into(),
            argv: None,
        }),
        status: status.map(|(state, at_ms)| Status {
            state,
            kind: None,
            progress: None,
            app: Some("claude".into()),
            title: None,
            msg: Some("Allow Bash?\nrm -rf build".into()),
            at_ms,
        }),
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}

fn refused<T>() -> BoxFuture<'static, Result<T, ReplyError>> {
    Box::pin(async { Err(ReplyError::new(ErrorKind::Unsupported, "scripted")) })
}

impl Connector for ScriptedProvider {
    fn id(&self) -> &str {
        PROVIDER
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
        *self.sink.lock().expect("sink") = Some(sink);
    }
    fn stop(&self) {
        *self.sink.lock().expect("sink") = None;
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
