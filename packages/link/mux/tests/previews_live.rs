//! Previews on this Mac's real herdr-core (`BROSKI_TEST_HERDR_CORE=1`) and Rex (`BROSKI_TEST_REX=1`),
//! each opt in. Only a terminal the test makes is written to: it prints with nobody holding it,
//! then while held, and each time its preview follows. Nothing a preview shows is printed.

mod common;

use std::path::PathBuf;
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn herdr_core_previews_follow_a_terminal_that_prints() {
    const PROVIDER: &str = "herdr-core:default";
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
        .expect("herdr-core's default session");
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(Always(core))],
    )
    .await;
    state_until(&hub, "connected", |state| {
        state.providers[0].state == ProviderState::Connected
    })
    .await;
    let folder = tempfile::tempdir().expect("a folder");
    let create = CreateRequest {
        cwd: folder.path().to_string_lossy().into_owned(),
        argv: Some(vec!["/bin/sh".to_owned()]),
        group: None,
    };
    let own = hub.create(Some(PROVIDER), create).await.expect("created");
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
