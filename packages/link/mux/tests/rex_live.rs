//! The Rex connector on the Mac's real Rex server, opt in with `BROSKI_TEST_REX=1`. It reads the
//! person's sessions and watches one of their terminals passively, proving that watching takes
//! nothing from them; everything that writes happens in a session the test makes and destroys.
//! It prints counts and shapes only, never what a terminal shows.

mod common;

use std::path::{Path, PathBuf};
use std::time::Duration;

use broski_mux::{
    AttachRequest, Attachment, CreateRequest, Discovery, Downstream, Feed, MuxHub, RexDiscovery,
    SendOutcome, SendRequest, Upstream,
};
use broski_mux_proto::{AttachMode, FullState, Owner, ProviderState, Resize, SendGate};
use common::rex_client::RawRex;
use common::{next_item, MemorySettings, WAIT};
use futures_util::FutureExt;
use serde_json::json;
use tokio::time::Instant;

const PROVIDER: &str = "rex:default";

fn socket() -> PathBuf {
    let home = std::env::var_os("HOME").expect("HOME");
    PathBuf::from(home).join("Library/Application Support/rex/server.sock")
}

#[tokio::test(flavor = "multi_thread")]
async fn rex_on_this_mac() {
    if std::env::var("BROSKI_TEST_REX").as_deref() != Ok("1") {
        eprintln!("skipped: set BROSKI_TEST_REX=1 to run against this Mac's Rex server");
        return;
    }
    let rex = RexDiscovery::from_env();
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        vec![Box::new(rex.clone())],
        common::home(),
    )
    .await;
    let state = until(&hub, "Rex connected", |state| {
        let rex = state
            .providers
            .iter()
            .find(|provider| provider.id == PROVIDER);
        rex.is_some_and(|rex| rex.state == ProviderState::Connected)
    })
    .await;
    if let Some((terminal, session)) = persons_terminal(&state) {
        watch_without_taking(&hub, &terminal, native(&session)).await;
    }

    let raw = RawRex::connect(&socket()).await;
    let label = format!("broski-test-{}", std::process::id());
    let made = raw.call("session.create", json!({"label": label})).await;
    let session = made["session_id"].as_str().expect("a session").to_owned();
    let outcome = std::panic::AssertUnwindSafe(in_own_session(&hub, &rex, &session))
        .catch_unwind()
        .await;
    raw.call("session.destroy", json!({"session_id": session}))
        .await;
    eprintln!("destroyed the test's own session");
    hub.shutdown().await;
    drop(raw);
    // Close frames, so Rex ends this test's clients now rather than holding them a minute.
    tokio::time::sleep(Duration::from_millis(500)).await;
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

/// The snapshot's shapes, and a terminal of the person's (one not in a session a test made).
fn persons_terminal(state: &FullState) -> Option<(String, String)> {
    let terminals: Vec<_> = state
        .terminals
        .iter()
        .filter(|t| t.provider == PROVIDER)
        .collect();
    let groups = state
        .groups
        .iter()
        .filter(|g| g.provider == PROVIDER)
        .count();
    eprintln!("snapshot: {groups} groups, {} terminals", terminals.len());
    let group = |id: Option<&String>| state.groups.iter().find(|g| Some(&g.id) == id);
    for terminal in &terminals {
        assert!(terminal.id.starts_with("rex:default/block:"));
        assert!(group(terminal.group.as_ref()).is_some_and(|window| window.parent.is_some()));
        assert!(terminal.cols > 0 && terminal.rows > 0);
    }
    terminals.iter().find_map(|terminal| {
        let session = group(group(terminal.group.as_ref())?.parent.as_ref())?;
        let ours = session.name.starts_with("broski-test-");
        (!ours).then(|| (terminal.id.clone(), session.id.clone()))
    })
}

/// A passive attach repaints and follows the person's terminal without one ownership change or
/// size request; the person's size and owner stay as they were.
async fn watch_without_taking(hub: &MuxHub, terminal: &str, session: &str) {
    let block = native(terminal);
    let raw = RawRex::connect(&socket()).await;
    let before = raw.terminal_size(session, block).await;
    let mut watching = hub
        .attach(terminal, request(AttachMode::Passive, 41, 13))
        .await
        .expect("attached");
    assert!(!watching.attached.leads, "a passive attach does not lead");
    let (painted, grid) = repaint(&mut watching).await;
    eprintln!("passive: a {painted}-byte repaint at {}x{}", grid.0, grid.1);
    drop(watching);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = raw.terminal_size(session, block).await;
    assert_eq!(
        before, after,
        "the size, owner and requested sizes are untouched"
    );
    assert!(
        raw.owner_changes(block).is_empty(),
        "no ownership change while watching"
    );
}

/// RESET, the size, then exactly the paint it counted: its length and the grid.
async fn repaint(attachment: &mut Attachment) -> (usize, (u16, u16)) {
    let feed = &mut attachment.attached.feed;
    let Downstream::Reset(reset) = next_item(feed).await else {
        panic!("a repaint starts with RESET")
    };
    let Downstream::SizeControl(grid) = next_item(feed).await else {
        panic!("the size before the paint")
    };
    assert!(!grid.phone_leads);
    let mut painted = 0;
    while painted < reset.history_bytes as usize {
        match next_item(feed).await {
            Downstream::Output(bytes) => painted += bytes.len(),
            Downstream::SizeControl(grid) => assert!(!grid.phone_leads),
            other => panic!("inside the paint: {other:?}"),
        }
    }
    (painted, (grid.cols, grid.rows))
}

async fn in_own_session(hub: &MuxHub, rex: &RexDiscovery, session: &str) {
    let group = format!("{PROVIDER}/{session}");
    until(hub, "the test's session as a group", |state| {
        state.groups.iter().any(|g| g.id == group)
    })
    .await;
    let cwd = tempfile::tempdir().expect("a folder");
    command_runs(hub, &group, cwd.path()).await;
    let id = make(hub, &group, cwd.path(), None).await;
    let state = hub.subscribe().0;
    let made = state
        .terminals
        .iter()
        .find(|t| t.id == id)
        .expect("reported at once");
    let window = state
        .groups
        .iter()
        .find(|g| Some(&g.id) == made.group.as_ref());
    assert_eq!(
        window.and_then(|g| g.parent.as_deref()),
        Some(group.as_str())
    );

    let mut typing = take_and_type(hub, &id).await;
    send_read_interrupt(hub, &id, &mut typing.attached.feed).await;
    let connector = rex.discover().await.pop().expect("the started connector");
    let uploaded = connector
        .upload(native(&id), "broski-upload.txt", b"hello\n".to_vec())
        .await;
    let uploaded = uploaded.expect("uploaded");
    assert!(uploaded.pasted && uploaded.path == "broski-upload.txt");
    screen_shows(hub, &id, "broski-upload.txt").await;
    typing
        .attached
        .input
        .send(Upstream::Input(b"\x15".to_vec()))
        .expect("line cleared");
    eprintln!("upload: Rex typed the file's path");
    close_and_undo(hub, &id, typing).await;
}

async fn make(hub: &MuxHub, group: &str, cwd: &Path, argv: Option<&[&str]>) -> String {
    let create = CreateRequest {
        cwd: cwd.to_string_lossy().into_owned(),
        argv: argv.map(|argv| argv.iter().map(|arg| (*arg).to_owned()).collect()),
        group: Some(group.to_owned()),
    };
    hub.create(Some(PROVIDER), create).await.expect("created")
}

/// A terminal made with a command runs it through the person's shell (the flavor's `command`).
async fn command_runs(hub: &MuxHub, group: &str, cwd: &Path) {
    let id = make(
        hub,
        group,
        cwd,
        Some(&["sh", "-c", "echo $((7*6))-argv; sleep 5"]),
    )
    .await;
    let mut watching = hub
        .attach(&id, request(AttachMode::Passive, 80, 24))
        .await
        .expect("attached");
    screen_shows(hub, &id, "42-argv").await;
    assert!(matches!(
        next_item(&mut watching.attached.feed).await,
        Downstream::Reset(_)
    ));
    eprintln!("create with a command: it ran");
}

/// An active attach takes the block and sizes it to the phone, then typing echoes.
async fn take_and_type(hub: &MuxHub, id: &str) -> Attachment {
    let mut typing = hub
        .attach(id, request(AttachMode::Active, 90, 30))
        .await
        .expect("attached");
    let attached = &mut typing.attached;
    assert!(attached.leads && (attached.cols, attached.rows) == (90, 30));
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(
            Instant::now() < deadline,
            "no SIZE_CONTROL that leads at 90x30"
        );
        if let Downstream::SizeControl(grid) = next_item(&mut attached.feed).await {
            if grid.phone_leads && (grid.cols, grid.rows) == (90, 30) {
                break;
            }
        }
    }
    until(hub, "this phone as owner", |state| {
        state
            .terminals
            .iter()
            .any(|t| t.id == id && t.owner == Some(Owner::ThisPhone) && t.cols == 90)
    })
    .await;
    eprintln!("active: leads at 90x30");
    attached
        .input
        .send(Upstream::Input(b"echo $((6*7))-marker\n".to_vec()))
        .expect("typed");
    see(&mut attached.feed, "42-marker").await;
    eprintln!("typed: the echo came back");
    typing
}

async fn send_read_interrupt(hub: &MuxHub, id: &str, feed: &mut Box<dyn Feed>) {
    let send = |text: &str, gate| SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    };
    let refused = hub.send(id, send("echo no", SendGate::RespectHuman)).await;
    assert_eq!(
        refused,
        Ok(SendOutcome::Unsupported),
        "Rex cannot tell when a person types"
    );
    let sent = hub
        .send(id, send("echo $((5*5))-sent", SendGate::RequireIdle))
        .await;
    assert_eq!(sent, Ok(SendOutcome::Sent));
    see(feed, "25-sent").await;
    let screen = hub.read_screen(id, 5).await.expect("the screen");
    assert!(screen.contains("25-sent") && screen.lines().count() <= 5);
    eprintln!("send_atomic and read_screen: ok");

    hub.send(id, send("sleep 30", SendGate::RequireIdle))
        .await
        .expect("sent");
    tokio::time::sleep(Duration::from_millis(500)).await;
    hub.interrupt(id).await.expect("interrupted");
    hub.send(id, send("echo $((3*3))-after", SendGate::RequireIdle))
        .await
        .expect("sent");
    see(feed, "9-after").await;
    eprintln!("interrupt: the sleep ended");
}

/// Closed with undo, the terminal stays held; undone, it comes back owned by nobody here.
async fn close_and_undo(hub: &MuxHub, id: &str, mut typing: Attachment) {
    hub.close(id, 30).await.expect("closed");
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut typing.attached.feed).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, "closed");
    until(hub, "the closed terminal held for undo", |state| {
        state
            .terminals
            .iter()
            .any(|t| t.id == id && t.undo_until_ms.is_some())
    })
    .await;
    drop(typing);
    eprintln!("close: held with undo");
    hub.undo_close(id).await.expect("undone");
    until(hub, "the terminal back, owned by nobody here", |state| {
        let back = |t: &&broski_mux_proto::Terminal| t.id == id && t.undo_until_ms.is_none();
        state
            .terminals
            .iter()
            .filter(back)
            .any(|t| t.owner != Some(Owner::ThisPhone))
    })
    .await;
    let mut watching = hub
        .attach(id, request(AttachMode::Passive, 80, 24))
        .await
        .expect("attached");
    assert!(matches!(
        next_item(&mut watching.attached.feed).await,
        Downstream::Reset(_)
    ));
    drop(watching);
    eprintln!("undo_close: the terminal came back and repaints");
    hub.close(id, 0).await.expect("closed for good");
    until(hub, "the terminal gone", |state| {
        !state.terminals.iter().any(|t| t.id == id)
    })
    .await;
}

async fn until(hub: &MuxHub, what: &str, test: impl Fn(&FullState) -> bool) -> FullState {
    let deadline = Instant::now() + WAIT;
    loop {
        let state = hub.subscribe().0;
        if test(&state) {
            return state;
        }
        assert!(Instant::now() < deadline, "never: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Output read until `needle` appears. A failure names the needle, never what the terminal showed.
async fn see(feed: &mut Box<dyn Feed>, needle: &str) {
    let deadline = Instant::now() + WAIT;
    let mut seen = Vec::new();
    while !seen
        .windows(needle.len())
        .any(|window| window == needle.as_bytes())
    {
        let left = deadline.saturating_duration_since(Instant::now());
        let item = tokio::time::timeout(left, std::future::poll_fn(|cx| feed.poll_next(cx)))
            .await
            .unwrap_or_else(|_| panic!("no {needle:?} in {} bytes of output", seen.len()));
        match item {
            Downstream::Output(bytes) => seen.extend(bytes),
            Downstream::Closed(closed) => panic!("closed ({}) before {needle:?}", closed.reason),
            Downstream::Reset(_) | Downstream::SizeControl(_) => {}
        }
    }
}

/// The screen as text, its wrapped lines joined, until it shows `needle`.
async fn screen_shows(hub: &MuxHub, terminal: &str, needle: &str) {
    let deadline = Instant::now() + WAIT;
    while !hub
        .read_screen(terminal, 10)
        .await
        .expect("the screen")
        .contains(needle)
    {
        assert!(
            Instant::now() < deadline,
            "the screen never showed {needle:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn request(mode: AttachMode, cols: u16, rows: u16) -> AttachRequest {
    let size = Resize {
        cols,
        rows,
        cell_w_px: 9,
        cell_h_px: 18,
    };
    AttachRequest {
        mode,
        size,
        facts: None,
    }
}

fn native(id: &str) -> &str {
    id.trim_start_matches("rex:default/")
}
