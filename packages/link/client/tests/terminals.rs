//! The machine's terminals through the client, against the real daemon and real Broski terminals
//! running `/bin/sh` in a temp HOME: a workspace that lists, creates and sends, views that watch,
//! take the size, type, send and interrupt, and the ends a view can have.

mod common;

use std::sync::Arc;
use std::time::Duration;

use broski_client::broski_mux_proto::{AttachMode, ErrorKind, ProviderState, SendGate};
use broski_client::{ClientError, Machine, MuxTerminalUpdate, MuxWorkspace, CAP_MUX};
use broski_link_testkit::WAIT;
use common::terminals::{attach, create, snapshot_until, Term};
use common::{paired, phone, Mac};
use tokio::time::{sleep, Instant};

/// What the phone's own typing waits out before a prompt may be sent: the human-typing gate.
const TYPING_GATE: Duration = Duration::from_millis(3_200);

async fn attached_channels(mac: &Mac) -> u64 {
    let status = mac.daemon().ask(serde_json::json!({"cmd": "status"})).await;
    status["mux"]["channels"]
        .as_u64()
        .expect("the channel count")
}

async fn channels_until(mac: &Mac, count: u64) {
    let deadline = Instant::now() + WAIT;
    while attached_channels(mac).await != count {
        assert!(Instant::now() < deadline, "{count} channels never remained");
        sleep(Duration::from_millis(20)).await;
    }
}

fn leading(update: &MuxTerminalUpdate) -> bool {
    matches!(
        update,
        MuxTerminalUpdate::SizeControl {
            cols: 80,
            rows: 24,
            leads: true
        }
    )
}

/// The size is the Mac's until the phone takes it: resize first, then claim, then the keystrokes.
async fn take_the_size_and_type(term: &mut Term) {
    let before: Vec<&MuxTerminalUpdate> = term.marks.iter().collect();
    assert!(
        matches!(before.first(), Some(MuxTerminalUpdate::Title { .. })),
        "the view starts from the workspace's title: {before:?}"
    );
    assert!(
        before
            .iter()
            .all(|mark| !matches!(mark, MuxTerminalUpdate::SizeControl { leads: true, .. })),
        "a passive view never leads"
    );
    let reset = before
        .iter()
        .position(|mark| matches!(mark, MuxTerminalUpdate::Reset { .. }));
    let size = before
        .iter()
        .position(|mark| matches!(mark, MuxTerminalUpdate::SizeControl { .. }));
    assert!(
        size < reset && reset.is_some(),
        "the attach's size, then the repaint: {before:?}"
    );

    term.view.resize(80, 24, 8, 16).expect("resized");
    term.view.claim(true).await.expect("the size taken");
    term.until_mark("the phone leading", leading).await;
    term.view
        .send_input(b"stty size; echo typed-$((40+2))\n".to_vec())
        .expect("typed");
    term.until(
        "the echo, then a prompt naming no host or user",
        "typed-42\r\n$ ",
    )
    .await;
    assert!(
        term.text().contains("24 80"),
        "the shell has the phone's grid"
    );
}

/// A prompt is refused while someone types and sent once they stopped, the view's way and the
/// workspace's, which needs no view of the terminal; Ctrl+C stops a command.
async fn send_and_interrupt(term: &mut Term, workspace: &MuxWorkspace) {
    let terminal = term.view.terminal();
    let prompt = "echo sent-$((1+1))".to_owned();
    let refused = term
        .view
        .send(prompt.clone(), true, SendGate::RespectHuman)
        .await;
    assert!(
        matches!(
            refused,
            Err(ClientError::Mux {
                kind: ErrorKind::HumanTyping,
                ..
            })
        ),
        "{refused:?}"
    );
    let idle = workspace
        .send(
            terminal.clone(),
            prompt.clone(),
            true,
            SendGate::RequireIdle,
        )
        .await;
    assert!(
        matches!(
            idle,
            Err(ClientError::Mux {
                kind: ErrorKind::Unsupported,
                ..
            })
        ),
        "a Broski terminal reports no agent status: {idle:?}"
    );
    sleep(TYPING_GATE).await;
    workspace
        .send(terminal, prompt, true, SendGate::RespectHuman)
        .await
        .expect("sent");
    term.until("the prompt's command", "sent-2").await;

    term.view.send_input(b"sleep 30\n".to_vec()).expect("typed");
    sleep(Duration::from_millis(300)).await;
    term.view.interrupt().await.expect("interrupted");
    term.view
        .send_input(b"echo after-$((2+3))\n".to_vec())
        .expect("typed");
    term.until("the shell back from the sleep", "after-5").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_lists_creates_watches_types_into_and_closes_a_broski_terminal() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine: Arc<Machine> = paired(&phone, &mac).await;
    assert_ne!(
        machine.caps() & CAP_MUX,
        0,
        "the machine serves terminals over the link"
    );

    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let first = snapshot_until(&workspace, "the machine's answer", |snapshot| snapshot.live).await;
    let broski = (first.providers.iter())
        .find(|provider| provider.id == "broski")
        .expect("Broski terminals");
    assert_eq!(broski.state, ProviderState::Connected);
    assert!(broski.caps.create && !broski.caps.read_screen);
    assert!(first.terminals.is_empty());

    let terminal = create(&workspace, &mac.root()).await;
    let mut term = attach(&machine, &terminal, AttachMode::Passive);
    term.until("the prompt", "$ ").await;
    take_the_size_and_type(&mut term).await;
    send_and_interrupt(&mut term, &workspace).await;

    workspace.close(terminal.clone(), 0).await.expect("closed");
    let end = term.end("the close").await;
    assert!(
        matches!(&end, MuxTerminalUpdate::Closed { reason, .. } if reason == "closed"),
        "{end:?}"
    );
    assert_eq!(
        term.view.next_update().await,
        None,
        "nothing follows the end"
    );
    snapshot_until(&workspace, "the terminal gone", |snapshot| {
        !snapshot.terminals.iter().any(|known| known.id == terminal)
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_ends_the_view_and_a_view_dropped_while_attaching_lets_its_channel_go() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;

    drop(attach(&machine, &terminal, AttachMode::Passive));
    let mut term = attach(&machine, &terminal, AttachMode::Active);
    term.until("the prompt", "$ ").await;
    channels_until(&mac, 1).await;

    term.view.send_input(b"exit 3\n".to_vec()).expect("typed");
    let end = term.end("the exit").await;
    assert_eq!(
        end,
        MuxTerminalUpdate::Closed {
            reason: "exited".to_owned(),
            exit_code: Some(3),
            signal: None
        }
    );
    channels_until(&mac, 0).await;
    let refused = term.view.send_input(b"x".to_vec());
    assert!(
        matches!(refused, Err(ClientError::InvalidRequest { .. })),
        "{refused:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_view_whose_provider_is_switched_off_and_on_attaches_again_by_itself() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;
    let mut term = attach(&machine, &terminal, AttachMode::Active);
    term.until("the prompt", "$ ").await;
    term.view
        .send_input(b"echo before-$((2*2))\n".to_vec())
        .expect("typed");
    term.until("the echo", "before-4").await;

    let switch = |on: bool| workspace.set_provider_enabled("broski".to_owned(), on);
    switch(false).await.expect("switched off");
    term.until_mark("the view saying it attaches again", |update| {
        matches!(update, MuxTerminalUpdate::Reattaching)
    })
    .await;
    assert!(
        term.view.send_input(b"lost".to_vec()).is_err(),
        "a keystroke while the view attaches again is refused, never dropped unseen"
    );
    snapshot_until(&workspace, "the provider off", |snapshot| {
        snapshot.terminals.is_empty()
    })
    .await;
    switch(true).await.expect("switched on");

    term.until_mark("the repaint once the provider is back", |update| {
        matches!(update, MuxTerminalUpdate::Reset { .. })
    })
    .await;
    term.until("the replay of what the shell printed", "before-4")
        .await;
    term.view
        .send_input(b"echo after-$((3*3))\n".to_vec())
        .expect("typed into the view attached again");
    term.until("the echo", "after-9").await;
}
