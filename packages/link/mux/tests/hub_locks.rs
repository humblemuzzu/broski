//! The hub never calls a connector while it holds its own lock: a connector whose caps sit behind
//! its own mutex, which reports while holding it from another thread and from inside every call
//! the hub makes, never deadlocks with the hub.

mod common;

use std::sync::{mpsc, Arc, Mutex};

use broski_mux::testing::refused;
use broski_mux::{
    Always, AttachRequest, Attached, BoxFuture, Connector, CreateRequest, MuxHub, ProviderEvent,
    ProviderSink, SendOutcome, SendRequest, Upload, UploadRequest,
};
use broski_mux_proto::{ProviderCaps, ProviderKind, ProviderState, ReplyError, SendGate};
use common::scripted::attach_request;
use common::{unused_uploads, MemorySettings, WAIT};

const ID: &str = "guarded";

#[derive(Default)]
struct Inner {
    sink: Option<ProviderSink>,
    caps: ProviderCaps,
}

#[derive(Default)]
struct Guarded(Mutex<Inner>);

impl Guarded {
    fn report(&self) {
        let inner = self.0.lock().expect("guarded");
        if let Some(sink) = &inner.sink {
            sink.emit(ProviderEvent::State {
                state: ProviderState::Connected,
                detail: None,
                caps: inner.caps,
            });
        }
    }

    fn refuse<T: Send + 'static>(&self) -> BoxFuture<'static, Result<T, ReplyError>> {
        self.report();
        refused()
    }
}

impl Connector for Guarded {
    fn id(&self) -> &str {
        self.report();
        ID
    }
    fn kind(&self) -> ProviderKind {
        self.report();
        ProviderKind::Rex
    }
    fn label(&self) -> &str {
        self.report();
        "Guarded"
    }
    fn start(&self, sink: ProviderSink) {
        let mut inner = self.0.lock().expect("guarded");
        inner.caps.create = true;
        inner.sink = Some(sink);
        drop(inner);
        self.report();
    }
    fn stop(&self) {
        self.report();
    }
    fn attach<'a>(
        &'a self,
        _: &'a str,
        _: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        self.refuse()
    }
    fn send<'a>(
        &'a self,
        _: &'a str,
        _: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        self.refuse()
    }
    fn read_screen<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<String, ReplyError>> {
        self.refuse()
    }
    fn interrupt<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        self.refuse()
    }
    fn create(&self, _: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        self.refuse()
    }
    fn close<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<(), ReplyError>> {
        self.refuse()
    }
    fn undo_close<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        self.refuse()
    }
    fn upload<'a>(
        &'a self,
        _: &'a str,
        _: UploadRequest,
    ) -> BoxFuture<'a, Result<Box<dyn Upload>, ReplyError>> {
        self.refuse()
    }
}

/// Every hub call that reaches a provider, while another thread reports holding the connector's
/// lock.
async fn drive() {
    let guarded = Arc::new(Guarded::default());
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(Always(Arc::clone(&guarded) as Arc<dyn Connector>))],
        common::home(),
    )
    .await;
    let reporter = {
        let guarded = Arc::clone(&guarded);
        std::thread::spawn(move || (0..2_000).for_each(|_| guarded.report()))
    };
    let terminal = format!("{ID}/t1");
    let send = SendRequest {
        text: "ls".to_owned(),
        submit: true,
        gate: SendGate::RespectHuman,
    };
    let upload = UploadRequest {
        name: "notes.txt".to_owned(),
        size: 2,
    };
    let create = CreateRequest {
        cwd: "/".to_owned(),
        argv: None,
        group: None,
    };
    for _ in 0..50 {
        hub.rescan().await;
        let _ = hub.subscribe();
        let _ = hub.status();
        let _ = hub.create(None, create.clone()).await;
        let _ = hub.attach(&terminal, attach_request()).await;
        let _ = hub.send(&terminal, send.clone()).await;
        let _ = hub.interrupt(&terminal).await;
        let _ = hub.read_screen(&terminal, 10).await;
        let _ = hub.close(&terminal, 0).await;
        let _ = hub.undo_close(&terminal).await;
        let _ = hub.upload(&terminal, upload.clone()).await;
        hub.set_enabled(ID, false).expect("switched off");
        hub.set_enabled(ID, true).expect("switched on");
    }
    reporter.join().expect("the reporter ran");
    let provider = hub.providers().remove(0);
    assert_eq!(provider.state, ProviderState::Connected);
    assert!(provider.caps.create, "the caps came with the report");
    hub.shutdown().await;
}

/// The hub runs on a thread of its own, so a deadlock fails the test instead of hanging it.
#[test]
fn a_connector_that_reports_holding_its_own_lock_never_deadlocks_the_hub() {
    let (done, finished) = mpsc::channel();
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a runtime")
            .block_on(drive());
        let _ = done.send(());
    });
    match finished.recv_timeout(WAIT) {
        Ok(()) => {}
        Err(mpsc::RecvTimeoutError::Timeout) => panic!("the hub and the connector deadlocked"),
        Err(mpsc::RecvTimeoutError::Disconnected) => panic!("the hub's thread panicked"),
    }
}
