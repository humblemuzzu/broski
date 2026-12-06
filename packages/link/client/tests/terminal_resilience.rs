//! Terminal views and workspaces when things go wrong: a UI that stops pulling during a flood, and
//! a machine that restarts under a view.

mod common;

use std::sync::Arc;

use broski_client::broski_mux_proto::AttachMode;
use broski_client::{ClientError, LinkState, MachineStatus, MuxTerminalUpdate};
use broski_link_testkit::relay::TestRelay;
use common::terminals::{attach, create};
use common::{paired, phone, status_until, Mac};

/// The output a view holds for a UI that does not pull (the client's `MAX_VIEW_BYTES`).
const VIEW_BUDGET: usize = 1024 * 1024;
/// What the flood prints: three times the budget.
const FLOOD: usize = 3 * VIEW_BUDGET;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_view_the_ui_stops_pulling_drops_its_stream_whole_and_repaints_when_pulled_again() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;

    let mut idle = attach(&machine, &terminal, AttachMode::Observe);
    idle.until("the prompt", "$ ").await;
    let mut typing = attach(&machine, &terminal, AttachMode::Active);
    typing.until("the prompt", "$ ").await;
    let flood = format!("head -c {FLOOD} /dev/zero | tr '\\0' x; echo; echo flood-$((6*7))\n");
    typing.view.send_input(flood.into_bytes()).expect("typed");
    typing.until("the end of the flood", "flood-42").await;
    assert!(
        typing.bytes.len() > FLOOD,
        "a view that pulls gets every byte"
    );

    let marks = idle.marks.len();
    idle.until("the flood's end after the repaint", "flood-42")
        .await;
    let since: Vec<&MuxTerminalUpdate> = (idle.marks[marks..].iter())
        .filter(|mark| {
            matches!(
                mark,
                MuxTerminalUpdate::SizeControl { .. } | MuxTerminalUpdate::Reset { .. }
            )
        })
        .collect();
    assert!(
        matches!(
            since.as_slice(),
            [
                MuxTerminalUpdate::SizeControl { .. },
                MuxTerminalUpdate::Reset { .. },
                ..
            ]
        ),
        "the view attached again and starts from a repaint: {since:?}"
    );
    assert!(
        idle.largest <= VIEW_BUDGET && idle.bytes.len() <= VIEW_BUDGET,
        "no update and no repaint passes the budget: {} and {} bytes",
        idle.largest,
        idle.bytes.len()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_machine_that_restarts_ends_its_broski_terminals_and_the_workspace_follows_the_new_one() {
    let relay = TestRelay::start().await;
    let mut mac = Mac::on_relay(&relay).await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::new(Arc::clone(&machine).watch_terminals().expect("a workspace"));
    let terminal = create(&workspace, &mac.root()).await;
    let mut term = attach(&machine, &terminal, AttachMode::Passive);
    term.until("the prompt", "$ ").await;

    mac.stop_daemon().await;
    status_until(&machine, "the link to drop", |status| !connected(status)).await;
    let asking = Arc::clone(&workspace);
    let caught = tokio::spawn(async move { asking.rescan().await });
    mac.start_daemon().await;
    status_until(&machine, "a new link session", connected).await;
    assert_eq!(
        caught.await.expect("the request's task"),
        Err(ClientError::LinkReset),
        "a request the new link session never carried is lost with the old one"
    );

    let end = term.end("the terminal's end").await;
    assert!(
        matches!(
            end,
            MuxTerminalUpdate::Closed { .. } | MuxTerminalUpdate::Failed { .. }
        ),
        "a Broski terminal ends with its daemon: {end:?}"
    );
    let fresh = create(&workspace, &mac.root()).await;
    let snapshot = workspace.snapshot();
    assert!(snapshot.live, "subscribed again by itself");
    assert!(
        !snapshot.terminals.iter().any(|known| known.id == terminal),
        "the new daemon lists only its own terminals"
    );
    let mut term = attach(&machine, &fresh, AttachMode::Active);
    term.until("the new terminal's prompt", "$ ").await;
    term.view
        .send_input(b"echo back-$((3*3))\n".to_vec())
        .expect("typed");
    term.until("the echo", "back-9").await;
    relay.stop().await;
}

fn connected(status: &MachineStatus) -> bool {
    matches!(status.link.state, LinkState::Connected { .. })
}
