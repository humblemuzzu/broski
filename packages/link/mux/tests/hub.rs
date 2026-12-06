//! The hub against a provider the test reports for: merging, numbering, lagging subscribers,
//! switches that persist, the bounds, and providers coming and going.

mod common;

use std::future::poll_fn;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use broski_mux::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, MuxHub, Next,
    ProviderEvent, ProviderSink, SendOutcome, SendRequest, Uploaded,
};
use broski_mux_proto::limits::{MAX_MACHINE_CONTROL_BYTES, MAX_TERMINALS};
use broski_mux_proto::{
    ErrorKind, Event, Group, ProviderCaps, ProviderKind, ProviderState, Reply, ReplyError, Terminal,
};
use common::{decode, next_event, MemorySettings};

/// A provider whose reports the test makes through the sink the hub gave it.
#[derive(Default)]
struct Scripted {
    id: &'static str,
    sink: Mutex<Option<ProviderSink>>,
    starts: AtomicUsize,
    stops: AtomicUsize,
}

impl Scripted {
    fn new(id: &'static str) -> Arc<Scripted> {
        Arc::new(Scripted {
            id,
            ..Scripted::default()
        })
    }

    fn emit(&self, event: ProviderEvent) {
        self.sink
            .lock()
            .expect("sink")
            .as_ref()
            .expect("started")
            .emit(event);
    }
}

fn refused<T>() -> BoxFuture<'static, Result<T, ReplyError>> {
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
    fn caps(&self) -> ProviderCaps {
        ProviderCaps::default()
    }
    fn start(&self, sink: ProviderSink) {
        sink.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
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

/// A source that finds whatever the test put in it.
#[derive(Clone, Default)]
struct Found(Arc<Mutex<Vec<Arc<Scripted>>>>);

impl Discovery for Found {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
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

fn terminal(id: &str, title: &str) -> Terminal {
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

async fn hub_with(providers: &[Arc<Scripted>], settings: MemorySettings) -> (MuxHub, Found) {
    let found = Found::default();
    found
        .0
        .lock()
        .expect("found")
        .extend(providers.iter().cloned());
    let hub = MuxHub::start(Box::new(settings), vec![Box::new(found.clone())]).await;
    (hub, found)
}

#[tokio::test]
async fn reports_merge_under_scoped_ids_and_one_gapless_seq() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let (state, mut events) = hub.subscribe();
    assert_eq!(state.providers[0].state, ProviderState::Connected);

    let group = Group {
        id: "g1".into(),
        provider: String::new(),
        name: "work\u{7}".into(),
        cwd: None,
        parent: None,
        order: 0,
    };
    tmux.emit(ProviderEvent::Snapshot {
        groups: vec![group],
        terminals: vec![terminal("%1", "vim"), terminal("%2", "zsh")],
    });
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%2", "zsh"))));
    tmux.emit(ProviderEvent::Removed("%1".into()));

    let mut seq = state.seq;
    let mut seen = Vec::new();
    for _ in 0..4 {
        let event = next_event(&mut events).await;
        seq += 1;
        assert_eq!(event.seq(), seq, "events are numbered without gaps");
        seen.push(event);
    }
    let Event::GroupsChanged(groups) = &seen[0] else {
        panic!("{seen:?}")
    };
    assert_eq!(
        (groups.groups[0].id.as_str(), groups.groups[0].name.as_str()),
        ("tmux:default/g1", "work")
    );
    let Event::TerminalUpserted(first) = &seen[1] else {
        panic!("{seen:?}")
    };
    assert_eq!(first.terminal.id, "tmux:default/%1");
    assert_eq!(first.terminal.group.as_deref(), Some("tmux:default/g1"));
    assert!(
        matches!(&seen[3], Event::TerminalRemoved(removed) if removed.terminal == "tmux:default/%1")
    );

    let now = hub.subscribe().0;
    assert_eq!(now.seq, seq, "an unchanged upsert is no event");
    assert_eq!(
        now.terminals
            .iter()
            .map(|t| t.id.as_str())
            .collect::<Vec<_>>(),
        ["tmux:default/%2"]
    );
}

#[tokio::test]
async fn a_subscriber_that_falls_behind_is_resynchronised_with_the_whole_state() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let (_, mut events) = hub.subscribe();
    for index in 0..2_000 {
        tmux.emit(ProviderEvent::Upserted(Box::new(terminal(
            "%1",
            &format!("title {index}"),
        ))));
    }
    assert!(matches!(
        poll_fn(|cx| events.poll_next(cx)).await,
        Next::Lagged
    ));
    let Event::Resync(state) = decode(&events.resync()) else {
        panic!("a resync")
    };
    assert_eq!(state.terminals[0].title, "title 1999");

    tmux.emit(ProviderEvent::Removed("%1".into()));
    let event = next_event(&mut events).await;
    assert_eq!(
        event.seq(),
        state.seq + 1,
        "the subscription reads on after the resync"
    );
}

#[tokio::test]
async fn a_provider_switched_off_stays_off_across_restarts() {
    let settings = MemorySettings::default();
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], settings.clone()).await;
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));

    hub.set_enabled("tmux:default", false)
        .expect("switched off");
    assert_eq!(tmux.stops.load(Ordering::Relaxed), 1);
    let state = hub.subscribe().0;
    assert_eq!(
        (state.providers[0].state, state.providers[0].enabled),
        (ProviderState::Disabled, false)
    );
    assert!(
        state.terminals.is_empty(),
        "a switched-off provider shows nothing"
    );
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%2", "late"))));
    assert!(
        hub.subscribe().0.terminals.is_empty(),
        "a report from before the switch is dropped"
    );
    let offline = hub
        .attach("tmux:default/%1", attach_request())
        .await
        .err()
        .expect("refused");
    assert_eq!(offline.kind, ErrorKind::ProviderOffline);
    assert!(settings.0.lock().expect("saved").contains("tmux:default"));

    let again = Scripted::new("tmux:default");
    let (restarted, _) = hub_with(&[Arc::clone(&again)], settings.clone()).await;
    assert_eq!(
        again.starts.load(Ordering::Relaxed),
        0,
        "it starts switched off"
    );
    restarted
        .set_enabled("tmux:default", true)
        .expect("switched on");
    assert_eq!(again.starts.load(Ordering::Relaxed), 1);
    assert!(settings.0.lock().expect("saved").is_empty());
    let missing = restarted
        .set_enabled("rex:default", true)
        .expect_err("unknown");
    assert_eq!(missing.kind, ErrorKind::NotFound);
}

#[tokio::test]
async fn the_state_never_outgrows_one_message() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    for index in 0..MAX_TERMINALS + 10 {
        tmux.emit(ProviderEvent::Upserted(Box::new(terminal(
            &format!("%{index}"),
            "t",
        ))));
    }
    assert_eq!(
        hub.subscribe().0.terminals.len(),
        MAX_TERMINALS,
        "the count is bounded"
    );

    let wide = Scripted::new("rex:default");
    let (wide_hub, _) = hub_with(&[Arc::clone(&wide)], MemorySettings::default()).await;
    let path = "\u{10348}".repeat(4096);
    for index in 0..400 {
        let mut record = terminal(&format!("b{index}"), &"\u{10348}".repeat(300));
        record.cwd = Some(path.clone());
        wide.emit(ProviderEvent::Upserted(Box::new(record)));
    }
    let state = wide_hub.subscribe().0;
    assert!(
        state.terminals.len() < 400,
        "terminals past the budget are left out"
    );
    assert_eq!(
        state.terminals[0].title.chars().count(),
        256,
        "a title is cut to its bound"
    );
    let reply = Reply::result(u64::MAX, serde_json::to_value(&state).expect("json")).encode();
    assert!(
        reply.len() <= MAX_MACHINE_CONTROL_BYTES,
        "{} bytes",
        reply.len()
    );
}

#[tokio::test]
async fn a_provider_its_source_no_longer_finds_leaves_with_its_terminals() {
    let tmux = Scripted::new("tmux:default");
    let (hub, found) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));
    let (_, mut events) = hub.subscribe();

    found.0.lock().expect("found").clear();
    hub.rescan().await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::TerminalRemoved(_)
    ));
    assert!(
        matches!(next_event(&mut events).await, Event::ProvidersChanged(changed) if changed.providers.is_empty())
    );
    assert_eq!(tmux.stops.load(Ordering::Relaxed), 1);
    let gone = hub
        .attach("tmux:default/%1", attach_request())
        .await
        .err()
        .expect("refused");
    assert_eq!(gone.kind, ErrorKind::NotFound);

    found.0.lock().expect("found").push(Arc::clone(&tmux));
    hub.rescan().await;
    hub.rescan().await;
    assert_eq!(
        tmux.starts.load(Ordering::Relaxed),
        2,
        "found again, started once more"
    );
    assert_eq!(hub.providers().len(), 1);
}

fn attach_request() -> AttachRequest {
    AttachRequest {
        mode: broski_mux_proto::AttachMode::Passive,
        size: broski_mux_proto::Resize {
            cols: 80,
            rows: 24,
            cell_w_px: 0,
            cell_h_px: 0,
        },
        facts: None,
    }
}
