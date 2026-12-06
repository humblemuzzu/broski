//! The herdr-core connector against this Mac's own herdr-core, opt in with
//! `BROSKI_TEST_HERDR_CORE=1`. The person's terminals are only read: their list, and one observing
//! attach, which herdr-core never lets type or size. Typing, resizing, sending, interrupting and
//! closing happen only in a terminal the test creates in a temporary folder and removes after.
//! Nothing a terminal shows is printed, only counts and sizes.

mod common;

use std::time::Duration;

use broski_mux::{
    Always, AttachRequest, Attached, CreateRequest, Downstream, LoginShell, MuxHub, SendOutcome,
    SendRequest, Upstream,
};
use broski_mux_proto::{AttachMode, FullState, ProviderState, SendGate, SizeControl};
use common::{
    gather, grid, read_until, size_of, size_until, state_until, unused_uploads, upload,
    MemorySettings,
};
use tokio::time::{sleep, Instant};

const PROVIDER: &str = "herdr-core:default";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_macs_own_herdr_core() {
    if std::env::var_os("BROSKI_TEST_HERDR_CORE").is_none() {
        eprintln!("skipped: set BROSKI_TEST_HERDR_CORE=1 to run against this Mac's herdr-core");
        return;
    }
    let mut found = Vec::new();
    for source in broski_mux::sources(LoginShell::of_this_user()) {
        found.extend(source.discover().await);
    }
    let core = found
        .into_iter()
        .find(|core| core.id() == PROVIDER)
        .expect("the daemon's sources find herdr-core's default session");
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(Always(core))],
    )
    .await;
    let state = state_until(&hub, "connected", |state| {
        state.providers[0].state == ProviderState::Connected
    })
    .await;
    report_list(&state);
    observe_one(&hub, &state).await;
    let folder = tempfile::tempdir().expect("a folder");
    let own = hub
        .create(
            Some(PROVIDER),
            CreateRequest {
                cwd: folder.path().to_string_lossy().into_owned(),
                argv: Some(vec!["/bin/sh".to_owned()]),
                group: None,
            },
        )
        .await
        .expect("terminal.run");
    let driven = tokio::spawn(drive_own(hub.clone(), own.clone())).await;
    let closed = hub.close(&own, 0).await;
    eprintln!("closed own terminal: {closed:?}");
    state_until(&hub, "own terminal removed", |state| {
        state.terminals.iter().all(|terminal| terminal.id != own)
    })
    .await;
    if let Err(panic) = driven {
        std::panic::resume_unwind(panic.into_panic());
    }
    closed.expect("kill and rm");
}

fn report_list(state: &FullState) {
    let provider = &state.providers[0];
    let live = state
        .terminals
        .iter()
        .filter(|t| t.exited.is_none())
        .count();
    let grouped = state.terminals.iter().filter(|t| t.group.is_some()).count();
    let with_status = state
        .terminals
        .iter()
        .filter(|t| t.status.is_some())
        .count();
    let with_agent = state.terminals.iter().filter(|t| t.agent.is_some()).count();
    eprintln!("caps: {:?}", provider.caps);
    eprintln!(
        "listed {} terminals ({live} live, {grouped} grouped, {with_status} with status, \
         {with_agent} with agent), {} groups",
        state.terminals.len(),
        state.groups.len()
    );
    assert!(!state.terminals.is_empty(), "herdr-core lists terminals");
    for terminal in &state.terminals {
        assert!(terminal.id.starts_with(&format!("{PROVIDER}/")));
        assert!(
            !terminal.id[PROVIDER.len() + 1..].contains('/'),
            "no other machine's terminal"
        );
        assert!(terminal.cols > 0 && terminal.rows > 0);
    }
    let ids: Vec<&str> = state.groups.iter().map(|group| group.id.as_str()).collect();
    for terminal in &state.terminals {
        if let Some(group) = &terminal.group {
            assert!(
                ids.contains(&group.as_str()),
                "a terminal's group is listed"
            );
        }
    }
}

/// An observing attach to a terminal the person runs: a paint and its size, and the terminal's
/// grid the same after as before.
async fn observe_one(hub: &MuxHub, state: &FullState) {
    let own = std::env::var("HC_TERMINAL_ID").ok();
    let watched = state
        .terminals
        .iter()
        .filter(|terminal| terminal.exited.is_none())
        .find(|terminal| Some(&terminal.id[PROVIDER.len() + 1..]) != own.as_deref())
        .expect("a live terminal to watch");
    let before = (watched.cols, watched.rows);
    let mut attached = attach(hub, &watched.id, AttachMode::Observe, 41, 11).await;
    assert_eq!((attached.cols, attached.rows), before);
    assert!(!attached.leads);
    let items = gather(&mut attached.feed, Duration::from_millis(1500)).await;
    let sizes: Vec<SizeControl> = items.iter().filter_map(size_of).collect();
    let resets = items
        .iter()
        .filter(|item| matches!(item, Downstream::Reset(_)))
        .count();
    let painted: usize = items.iter().map(output_len).sum();
    eprintln!(
        "observed: {} items, sizes {sizes:?}, {resets} reset, {painted} bytes",
        items.len()
    );
    assert!(
        matches!(items[0], Downstream::SizeControl(_)),
        "the size comes first"
    );
    assert_eq!(
        (sizes[0].cols, sizes[0].rows, sizes[0].phone_leads),
        (before.0, before.1, false)
    );
    assert!(matches!(items[1], Downstream::Reset(reset) if reset.history_bytes == 0));
    assert!(matches!(&items[2], Downstream::Output(paint) if paint[0] == 0x18));
    drop(attached);
    sleep(Duration::from_millis(500)).await;
    let (now, _) = hub.subscribe();
    let after = now
        .terminals
        .iter()
        .find(|terminal| terminal.id == watched.id)
        .map(|terminal| (terminal.cols, terminal.rows));
    eprintln!("watched terminal grid before {before:?}, after {after:?}");
    assert_eq!(after, Some(before), "observing never resizes");
}

async fn drive_own(hub: MuxHub, own: String) {
    let mut attached = attach(&hub, &own, AttachMode::Active, 100, 30).await;
    assert!(attached.leads);
    let first = gather(&mut attached.feed, Duration::from_millis(300)).await;
    let sizes: Vec<SizeControl> = first.iter().filter_map(size_of).collect();
    eprintln!("own terminal attached: sizes {sizes:?}");
    assert_eq!(
        (sizes[0].cols, sizes[0].rows, sizes[0].phone_leads),
        (100, 30, true)
    );
    attached
        .input
        .send(Upstream::Input(b"echo broski''-marker\r".to_vec()))
        .expect("typed");
    read_until(&mut attached.feed, "broski-marker").await;
    eprintln!("typed and saw the echo");
    attached
        .input
        .send(Upstream::Resize(grid(90, 25)))
        .expect("resized");
    let resized = size_until(&mut attached.feed, |size| {
        (size.cols, size.rows) == (90, 25)
    })
    .await;
    eprintln!("resized: {resized:?}");
    assert!(resized.phone_leads);
    state_until(&hub, "the grid reported", |state| {
        state
            .terminals
            .iter()
            .any(|terminal| terminal.id == own && (terminal.cols, terminal.rows) == (90, 25))
    })
    .await;
    let started = Instant::now();
    let sent = hub
        .send(&own, send("echo sent''-ok", SendGate::RespectHuman))
        .await;
    eprintln!("send: {sent:?} in {:?}", started.elapsed());
    assert_eq!(sent.expect("send"), SendOutcome::Sent);
    read_until(&mut attached.feed, "sent-ok").await;
    let idle = hub
        .send(&own, send("echo never", SendGate::RequireIdle))
        .await;
    eprintln!("send to a terminal reporting no status, if idle: {idle:?}");
    assert_eq!(idle.expect("send"), SendOutcome::Busy);
    let screen = hub.read_screen(&own, 20).await.expect("terminal.read");
    assert!(screen.contains("sent-ok"), "the screen reads back");
    eprintln!("read {} characters of screen", screen.chars().count());
    hub.interrupt(&own).await.expect("terminal.interrupt");
    eprintln!("interrupted");
    upload_into(&hub, &own).await;
}

/// 1.5 MB in herdr-core's chunked put: it lands whole where herdr-core says, beside the terminal.
async fn upload_into(hub: &MuxHub, own: &str) {
    assert!(
        hub.providers()[0].caps.native_upload,
        "the core takes pieces"
    );
    let bytes: Vec<u8> = (0..1_500_000u32).map(|i| (i % 251) as u8).collect();
    let uploaded = upload(hub, own, "broski-upload.bin", &bytes)
        .await
        .expect("put");
    assert!(!uploaded.pasted);
    assert_eq!(std::fs::read(&uploaded.path).expect("landed"), bytes);
    eprintln!("uploaded 1.5 MB in pieces; it landed whole");
}

async fn attach(hub: &MuxHub, terminal: &str, mode: AttachMode, cols: u16, rows: u16) -> Attached {
    let request = AttachRequest {
        mode,
        size: grid(cols, rows),
        facts: None,
    };
    hub.attach(terminal, request)
        .await
        .expect("attached")
        .attached
}

fn output_len(item: &Downstream) -> usize {
    match item {
        Downstream::Output(bytes) => bytes.len(),
        _ => 0,
    }
}

fn send(text: &str, gate: SendGate) -> SendRequest {
    SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    }
}
