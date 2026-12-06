//! The herdr-core connector against this Mac's own herdr-core, opt in with
//! `BROSKI_TEST_HERDR_CORE=1`. The person's terminals are only read: their list, and one observing
//! attach, which herdr-core never lets type or size. Typing, resizing, sending, interrupting,
//! uploading and closing happen only in a terminal the test creates in a temporary folder and
//! removes after, and the file it uploads is removed from where herdr-core put it.
//! Nothing a terminal shows is printed, only counts and sizes.

mod common;

use std::time::Duration;

use broski_mux::{
    Always, AttachRequest, Attached, CreateRequest, Downstream, LoginShell, MuxHub, SendOutcome,
    SendRequest, Upstream,
};
use broski_mux_proto::{AttachMode, FullState, ProviderState, SendGate, SizeControl};
use common::{
    gather, grid, read_until, size_of, state_until, unused_uploads, upload, MemorySettings,
};
use tokio::time::{sleep, Instant};

const PROVIDER: &str = "herdr-core:default";
/// How every paint of herdr-core's opens: CAN, then a soft reset.
const PAINT: &[u8] = b"\x18\x1b[!p";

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
        LoginShell::of_this_user().home,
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
    assert!(matches!(&items[2], Downstream::Output(paint) if paint.starts_with(PAINT)));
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
    type_and_resize(&hub, &own, &mut attached).await;
    follow_the_foreground(&hub, &own, &mut attached).await;
    send_and_read(&hub, &own, &mut attached).await;
    repaint_after_a_read_that_scrolls(&hub, &own, &mut attached).await;
    hub.interrupt(&own).await.expect("terminal.interrupt");
    eprintln!("interrupted");
    upload_into(&hub, &own).await;
}

/// A resize sends no replacement paint: herdr-core repaints only a viewer that fell behind, after
/// a read that scrolled a full-screen program, and an observer that asked for resize notices.
async fn type_and_resize(hub: &MuxHub, own: &str, attached: &mut Attached) {
    type_line(attached, "echo broski''-marker");
    read_until(&mut attached.feed, "broski-marker").await;
    eprintln!("typed and saw the echo");
    attached
        .input
        .send(Upstream::Resize(grid(90, 25)))
        .expect("resized");
    let items = gather(&mut attached.feed, Duration::from_millis(800)).await;
    let resized = items
        .iter()
        .filter_map(size_of)
        .next_back()
        .expect("a size");
    eprintln!("resized: {resized:?}, {} items", items.len());
    assert_eq!(
        (resized.cols, resized.rows, resized.phone_leads),
        (90, 25, true)
    );
    assert_eq!(resets(&items), 0, "a resize is not repainted");
    state_until(hub, "the grid reported", |state| {
        state
            .terminals
            .iter()
            .any(|terminal| terminal.id == own && (terminal.cols, terminal.rows) == (90, 25))
    })
    .await;
}

/// herdr-core tells what runs in a terminal and where by its `foreground` event, which its schema
/// does not list.
async fn follow_the_foreground(hub: &MuxHub, own: &str, attached: &mut Attached) {
    type_line(attached, "mkdir inner && cd inner && sleep 3");
    let sleeping = |asleep: bool| {
        move |state: &FullState| {
            state.terminals.iter().any(|terminal| {
                terminal.id == own
                    && terminal
                        .foreground
                        .as_ref()
                        .is_some_and(|running| (running.name == "sleep") == asleep)
                    && terminal
                        .cwd
                        .as_deref()
                        .is_some_and(|cwd| cwd.ends_with("/inner"))
            })
        }
    };
    state_until(hub, "sleep in the foreground", sleeping(true)).await;
    eprintln!("the foreground became sleep, in the new folder");
    state_until(hub, "the shell back in the foreground", sleeping(false)).await;
    eprintln!("the shell came back to the foreground, in the new folder");
}

async fn send_and_read(hub: &MuxHub, own: &str, attached: &mut Attached) {
    let started = Instant::now();
    let sent = hub
        .send(own, send("echo sent''-ok", SendGate::RespectHuman))
        .await;
    eprintln!("send: {sent:?} in {:?}", started.elapsed());
    assert_eq!(sent.expect("send"), SendOutcome::Sent);
    read_until(&mut attached.feed, "sent-ok").await;
    let idle = hub
        .send(own, send("echo never", SendGate::RequireIdle))
        .await;
    eprintln!("send to a terminal reporting no status, if idle: {idle:?}");
    assert_eq!(idle.expect("send"), SendOutcome::Busy);
    let screen = hub.read_screen(own, 20).await.expect("terminal.read");
    assert!(screen.contains("sent-ok"), "the screen reads back");
    eprintln!("read {} characters of screen", screen.chars().count());
}

/// A read of history from a full-screen program that takes the mouse wheel scrolls it, and
/// herdr-core repaints every viewer after, in the middle of their stream: a Reset, then the paint.
async fn repaint_after_a_read_that_scrolls(hub: &MuxHub, own: &str, attached: &mut Attached) {
    type_line(
        attached,
        "stty -echo -icanon; printf '\\033[?1049h\\033[?1000h'; echo full''-screen; cat >/dev/null",
    );
    read_until(&mut attached.feed, "full-screen").await;
    gather(&mut attached.feed, Duration::from_millis(300)).await;
    let read = hub.read_screen(own, 20).await.expect("terminal.read");
    let items = gather(&mut attached.feed, Duration::from_millis(800)).await;
    let paints = items
        .iter()
        .filter(|item| matches!(item, Downstream::Output(bytes) if bytes.starts_with(PAINT)))
        .count();
    eprintln!(
        "read {} characters of a full-screen program; then {} items: {paints} paints, {} resets",
        read.chars().count(),
        items.len(),
        resets(&items)
    );
    let reset = items
        .iter()
        .position(|item| matches!(item, Downstream::Reset(reset) if reset.history_bytes == 0))
        .expect("the repaint after the read comes as a Reset");
    assert!(
        matches!(&items[reset + 1], Downstream::Output(paint) if paint.starts_with(PAINT)),
        "the paint follows its Reset"
    );
}

fn type_line(attached: &Attached, line: &str) {
    let typed = format!("{line}\r").into_bytes();
    attached.input.send(Upstream::Input(typed)).expect("typed");
}

fn resets(items: &[Downstream]) -> usize {
    items
        .iter()
        .filter(|item| matches!(item, Downstream::Reset(_)))
        .count()
}

/// 1.5 MB in herdr-core's chunked put: it lands whole where herdr-core says, beside the terminal,
/// and is removed from there before anything is asserted of it.
async fn upload_into(hub: &MuxHub, own: &str) {
    assert!(
        hub.providers()[0].caps.native_upload,
        "the core takes pieces"
    );
    let bytes: Vec<u8> = (0..1_500_000u32).map(|i| (i % 251) as u8).collect();
    let uploaded = upload(hub, own, "broski-upload.bin", &bytes)
        .await
        .expect("put");
    let landed = std::fs::read(&uploaded.path);
    std::fs::remove_file(&uploaded.path).expect("the upload removed");
    assert!(!uploaded.pasted);
    assert_eq!(landed.expect("landed"), bytes);
    eprintln!("uploaded 1.5 MB in pieces; it landed whole and is removed");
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
