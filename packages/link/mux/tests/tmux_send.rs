//! Sending into a tmux pane through the hub, against a real tmux server on a private socket: the
//! text pasted and Enter pressed on either route, Enter only after a paste that went in, the
//! gates, screen reads and Ctrl+C.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, Attached, MuxHub, SendOutcome, SendRequest, Upstream};
use broski_mux_proto::{AttachMode, Resize, SendGate};
use common::tmux::{terminal, until, Tmux};
use tokio::time::Instant;

fn send(text: &str, gate: SendGate) -> SendRequest {
    SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    }
}

async fn attach(hub: &MuxHub, pane: &str, mode: AttachMode) -> Attached {
    let size = Resize {
        cols: 80,
        rows: 24,
        cell_w_px: 8,
        cell_h_px: 16,
    };
    let request = AttachRequest {
        mode,
        size,
        facts: None,
    };
    let attachment = hub.attach(&terminal(pane), request).await;
    attachment.expect("attached").attached
}

/// Reads the pane through the hub until a line of it is `line`.
async fn read_until(hub: &MuxHub, pane: &str, line: &str) {
    let deadline = Instant::now() + common::WAIT;
    loop {
        let read = hub.read_screen(&terminal(pane), 5).await.expect("read");
        if read.lines().any(|shown| shown == line) {
            return;
        }
        assert!(Instant::now() < deadline, "no {line:?} in {read:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_send_pastes_then_presses_enter_on_either_route() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let id = terminal(&pane);
    let alone = hub.send(&id, send("echo one-$((40+2))", SendGate::RespectHuman));
    assert_eq!(alone.await.expect("sent"), SendOutcome::Sent);
    read_until(&hub, &pane, "one-42").await;

    let _watching = attach(&hub, &pane, AttachMode::Passive).await;
    let through_the_client = hub.send(&id, send("echo two-$((40+2))", SendGate::RespectHuman));
    assert_eq!(through_the_client.await.expect("sent"), SendOutcome::Sent);
    read_until(&hub, &pane, "two-42").await;
    let idle = hub.send(&id, send("true", SendGate::RequireIdle)).await;
    assert_eq!(
        idle.expect("answered"),
        SendOutcome::Unsupported,
        "tmux knows no agent status"
    );
}

/// tmux makes no buffer of an empty text, so its paste fails: the Enter after it must never be
/// pressed, on either route, and the control client must answer on in order. (The hub refuses an
/// empty text before any connector; this asks the connector itself.)
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enter_follows_only_a_paste_that_went_in() {
    let tmux = Tmux::start();
    let (hub, connector) = tmux.hub_and_connector().await;
    let pane = tmux.show("test", "#{pane_id}");
    let prompts = || {
        tmux.run(&["capture-pane", "-p", "-t", &pane])
            .matches('$')
            .count()
    };
    until("the prompt", || prompts() == 1).await;
    let empty = || send("", SendGate::RespectHuman);

    let alone = connector.send(&pane, empty()).await;
    assert!(alone.is_err(), "the one-shot paste fails: {alone:?}");
    let _watching = attach(&hub, &pane, AttachMode::Passive).await;
    let through_the_client = connector.send(&pane, empty()).await;
    assert!(through_the_client.is_err(), "{through_the_client:?}");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(prompts(), 1, "no Enter reached the shell");

    let next = send("echo after-$((1+1))", SendGate::RespectHuman);
    let next = hub.send(&terminal(&pane), next).await;
    assert_eq!(next.expect("answered in order"), SendOutcome::Sent);
    read_until(&hub, &pane, "after-2").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_send_waits_while_a_phone_types() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let typing = attach(&hub, &pane, AttachMode::Active).await;
    typing
        .input
        .send(Upstream::Input(b"#".to_vec()))
        .expect("typed");
    let busy = hub
        .send(&terminal(&pane), send("true", SendGate::RespectHuman))
        .await;
    assert_eq!(busy.expect("answered"), SendOutcome::HumanTyping);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ctrl_c_stops_the_program() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let shell = tmux.show(&pane, "#{pane_current_command}");
    tmux.type_line(&pane, "sleep 30");
    until("sleep runs", || {
        tmux.show(&pane, "#{pane_current_command}") == "sleep"
    })
    .await;
    hub.interrupt(&terminal(&pane)).await.expect("interrupted");
    until("sleep stops", || {
        tmux.show(&pane, "#{pane_current_command}") == shell
    })
    .await;
}
