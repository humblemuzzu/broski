//! Previews on this Mac's real herdr-core (`BROSKI_TEST_HERDR_CORE=1`) and Rex (`BROSKI_TEST_REX=1`),
//! each opt in. Only a terminal the test makes is written to: it prints with nobody holding it,
//! then while held, and each time its preview follows; on herdr-core a full-screen program that
//! takes the mouse wheel is read without being scrolled. Nothing a preview shows is printed.

mod common;

use std::path::{Path, PathBuf};
use std::time::Duration;

use broski_mux::{
    Always, AttachRequest, CreateRequest, LoginShell, MuxHub, RexDiscovery, SendRequest,
    Subscription,
};
use broski_mux_proto::{AttachMode, ProviderState, SendGate};
use common::rex_client::RawRex;
use common::{grid, next_previews, state_until, unused_uploads, MemorySettings, WAIT};
use futures_util::FutureExt;
use serde_json::json;
use tokio::sync::watch;
use tokio::time::Instant;

/// Previews until one of `terminal` shows `needle`.
async fn preview_shows(watching: &mut Subscription, terminal: &str, needle: &str) {
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(
            Instant::now() < deadline,
            "no preview of {terminal} showed {needle:?}"
        );
        let previews = next_previews(watching).await;
        if previews
            .iter()
            .any(|preview| preview.terminal == terminal && preview.text.contains(needle))
        {
            return;
        }
    }
}

fn send(text: &str, gate: SendGate) -> SendRequest {
    SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    }
}

/// Reads previews until the sender is dropped, as the daemon runs the hub; the hub's providers
/// stop with it.
fn run(hub: &MuxHub) -> watch::Sender<bool> {
    let (stop, shutdown) = watch::channel(false);
    tokio::spawn(hub.clone().run(shutdown));
    stop
}

/// Prints a marker with nobody holding the terminal, then another while it is held, and sees each
/// reach its preview. `sign` is printed after the first marker: what tells the hub when nothing
/// holds the terminal.
async fn previews_follow(hub: &MuxHub, terminal: &str, gate: SendGate, sign: &str) {
    let (_, mut watching) = hub.subscribe_previews();
    let unheld = format!("echo unheld-$((4*4)); {sign}");
    hub.send(terminal, send(&unheld, gate)).await.expect("sent");
    preview_shows(&mut watching, terminal, "unheld-16").await;
    eprintln!("previews: followed output nobody held, by its sign");

    let request = AttachRequest {
        mode: AttachMode::Observe,
        size: grid(80, 24),
        facts: None,
    };
    let held = hub.attach(terminal, request).await.expect("attached");
    hub.send(terminal, send("echo held-$((5*5))", gate))
        .await
        .expect("sent");
    preview_shows(&mut watching, terminal, "held-25").await;
    eprintln!("previews: followed output while held");
    drop(held);
}

const HERDR_CORE: &str = "herdr-core:default";

/// A hub on this Mac's herdr-core, once connected; none unless `BROSKI_TEST_HERDR_CORE` is set.
async fn herdr_core_hub() -> Option<MuxHub> {
    if std::env::var_os("BROSKI_TEST_HERDR_CORE").is_none() {
        eprintln!("skipped: set BROSKI_TEST_HERDR_CORE=1 to run against this Mac's herdr-core");
        return None;
    }
    let mut found = Vec::new();
    for source in broski_mux::sources(LoginShell::of_this_user()) {
        found.extend(source.discover().await);
    }
    let core = found
        .into_iter()
        .find(|core| core.id() == HERDR_CORE)
        .expect("herdr-core's default session");
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(Always(core))],
        LoginShell::of_this_user().home,
    )
    .await;
    state_until(&hub, "connected", |state| {
        state.providers[0].state == ProviderState::Connected
    })
    .await;
    Some(hub)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn herdr_core_previews_follow_a_terminal_that_prints() {
    let Some(hub) = herdr_core_hub().await else {
        return;
    };
    let folder = tempfile::tempdir().expect("a folder");
    let create = CreateRequest {
        cwd: folder.path().to_string_lossy().into_owned(),
        argv: Some(vec!["/bin/sh".to_owned()]),
        group: None,
    };
    let own = hub.create(Some(HERDR_CORE), create).await.expect("created");
    let running = run(&hub);
    let title = r"printf '\033]0;broski-preview\007'";
    let followed =
        std::panic::AssertUnwindSafe(previews_follow(&hub, &own, SendGate::RespectHuman, title))
            .catch_unwind()
            .await;
    let closed = hub.close(&own, 0).await;
    eprintln!("closed own terminal: {closed:?}");
    drop(running);
    hub.shutdown().await;
    if let Err(panic) = followed {
        std::panic::resume_unwind(panic);
    }
    closed.expect("kill and rm");
}

/// A full-screen program that takes the mouse wheel, as `less --mouse` and agents' screens do,
/// writing every byte it is sent to `log`.
fn wheel_taker(log: &Path) -> Vec<String> {
    let program = format!(
        "printf '\\033[?1049h\\033[?1000h\\033[?1006hbroski-full-screen\\r\\n'; \
         stty raw -echo; exec cat > '{}'",
        log.display()
    );
    vec!["/bin/sh".to_owned(), "-c".to_owned(), program]
}

/// What reached the program, and whether a mouse report (SGR, as it asked for) was among it.
fn sent(log: &Path) -> (String, bool) {
    let sent = std::fs::read(log).unwrap_or_default();
    let wheeled = sent.windows(3).any(|bytes| bytes == b"\x1b[<");
    (
        String::from_utf8_lossy(&sent).escape_debug().to_string(),
        wheeled,
    )
}

/// herdr-core reads a full-screen program's history by scrolling it with the mouse wheel, which
/// moves what the person at the Mac sees. A preview reads every second, so it reads the screen
/// alone; a phone's `mux.read` with history still scrolls, which shows the program takes the wheel.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn herdr_core_previews_never_scroll_a_full_screen_program() {
    let Some(hub) = herdr_core_hub().await else {
        return;
    };
    let folder = tempfile::tempdir().expect("a folder");
    let log = folder.path().join("sent");
    let create = CreateRequest {
        cwd: folder.path().to_string_lossy().into_owned(),
        argv: Some(wheel_taker(&log)),
        group: None,
    };
    let own = hub.create(Some(HERDR_CORE), create).await.expect("created");
    let running = run(&hub);
    let checked = std::panic::AssertUnwindSafe(async {
        let (_, mut watching) = hub.subscribe_previews();
        preview_shows(&mut watching, &own, "broski-full-screen").await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let (bytes, wheeled) = sent(&log);
        assert!(
            !wheeled,
            "a preview read scrolled the program: it was sent \"{bytes}\""
        );
        eprintln!("previews: read the full-screen program and sent it nothing");

        hub.read_screen(&own, 64)
            .await
            .expect("a read with history");
        let deadline = Instant::now() + WAIT;
        let bytes = loop {
            match sent(&log) {
                (bytes, true) => break bytes,
                _ => assert!(
                    Instant::now() < deadline,
                    "a read with history never scrolled"
                ),
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        };
        eprintln!("mux.read with history: herdr-core scrolled the program: \"{bytes}\"");
    })
    .catch_unwind()
    .await;
    let closed = hub.close(&own, 0).await;
    eprintln!("closed own terminal: {closed:?}");
    drop(running);
    hub.shutdown().await;
    if let Err(panic) = checked {
        std::panic::resume_unwind(panic);
    }
    closed.expect("kill and rm");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn rex_previews_follow_a_terminal_that_prints() {
    if std::env::var("BROSKI_TEST_REX").as_deref() != Ok("1") {
        eprintln!("skipped: set BROSKI_TEST_REX=1 to run against this Mac's Rex server");
        return;
    }
    let rex = RexDiscovery::from_env();
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(rex)],
        common::home(),
    )
    .await;
    state_until(&hub, "Rex connected", |state| {
        state
            .providers
            .iter()
            .any(|provider| provider.state == ProviderState::Connected)
    })
    .await;
    let home = std::env::var_os("HOME").expect("HOME");
    let socket = PathBuf::from(home).join("Library/Application Support/rex/server.sock");
    let raw = RawRex::connect(&socket).await;
    let label = format!("broski-test-{}", std::process::id());
    let made = raw.call("session.create", json!({"label": label})).await;
    let session = made["session_id"].as_str().expect("a session").to_owned();
    let running = run(&hub);
    let followed = std::panic::AssertUnwindSafe(async {
        let group = format!("rex:default/{session}");
        state_until(&hub, "the test's session as a group", |state| {
            state.groups.iter().any(|g| g.id == group)
        })
        .await;
        let folder = tempfile::tempdir().expect("a folder");
        let create = CreateRequest {
            cwd: folder.path().to_string_lossy().into_owned(),
            argv: None,
            group: Some(group),
        };
        let own = hub.create(Some("rex:default"), create).await.expect("made");
        previews_follow(&hub, &own, SendGate::RequireIdle, r"printf '\a'").await;
    })
    .catch_unwind()
    .await;
    raw.call("session.destroy", json!({"session_id": session}))
        .await;
    eprintln!("destroyed the test's own session");
    drop(running);
    hub.shutdown().await;
    drop(raw);
    // Close frames, so Rex ends this test's clients now rather than holding them a minute.
    tokio::time::sleep(Duration::from_millis(500)).await;
    if let Err(panic) = followed {
        std::panic::resume_unwind(panic);
    }
}
