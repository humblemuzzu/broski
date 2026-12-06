//! Previews through the real connectors, against the scripted herdr-core and the fake Rex: a
//! terminal that prints is read again and its new screen reaches a subscription that asked, from
//! the signs each server gives for a terminal nobody holds and from the output of one held; a read
//! that fails is tried again.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, MuxHub, Subscription};
use broski_mux_proto::AttachMode;
use common::fake_herdr::{hello, terminal, FakeCore};
use common::fake_rex::FakeRex;
use common::{grid, next_previews, read_until};
use serde_json::json;
use tokio::sync::watch;
use tokio::time::sleep;

/// A round of preview reads and the second a connector may hold a `Printed` back, with room.
const SETTLE: Duration = Duration::from_millis(2_500);

/// Reads previews until the hub is stopped, as the daemon runs it.
fn run(hub: &MuxHub) -> watch::Sender<bool> {
    let (stop, shutdown) = watch::channel(false);
    tokio::spawn(hub.clone().run(shutdown));
    stop
}

async fn next_text(watching: &mut Subscription, terminal: &str) -> String {
    loop {
        if let Some(preview) = next_previews(watching)
            .await
            .into_iter()
            .find(|preview| preview.terminal == terminal)
        {
            return preview.text;
        }
    }
}

fn observe() -> AttachRequest {
    AttachRequest {
        mode: AttachMode::Observe,
        size: grid(80, 24),
        facts: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_herdr_core_terminal_that_prints_is_read_again_and_a_failed_read_is_retried() {
    const T1: &str = "herdr-core:default/t1";
    let fake = FakeCore::start(
        hello(&["framed", "size_control"]),
        vec![terminal("t1", 120, 40)],
    )
    .await;
    fake.refuse("terminal.read", "not_found");
    let hub = fake.connected().await;
    let _stop = run(&hub);
    let (_, mut watching) = hub.subscribe_previews();
    let reads = |fake: &common::fake_herdr::Fake| {
        let count = fake
            .calls
            .iter()
            .filter(|(method, _)| method == "terminal.read");
        (count.count() >= 2).then_some(())
    };
    fake.until("the failed read tried again", reads).await;
    fake.answer("terminal.read", json!({"text": "$ make\n"}));
    assert_eq!(next_text(&mut watching, T1).await, "$ make");
    let screen_alone = |fake: &common::fake_herdr::Fake| {
        let mut reads = fake
            .calls
            .iter()
            .filter(|(method, _)| method == "terminal.read");
        reads.all(|(_, params)| params["lines"] == 0).then_some(())
    };
    fake.until(
        "previews reading the screen alone, which never scrolls a full-screen program",
        screen_alone,
    )
    .await;

    fake.answer("terminal.read", json!({"text": "$ make\nbuilding\n"}));
    fake.event(json!({"jsonrpc": "2.0", "method": "event",
        "params": {"seq": 2, "type": "title", "terminal": "t1", "data": {"title": "make"}}}));
    assert_eq!(
        next_text(&mut watching, T1).await,
        "$ make\nbuilding",
        "nobody holds it: its title, the sign herdr-core gives, marks it"
    );

    let mut held = hub.attach(T1, observe()).await.expect("attached").attached;
    read_until(&mut held.feed, "paint of t1").await;
    sleep(SETTLE).await;
    fake.answer("terminal.read", json!({"text": "$ make\nbuilding\nok\n"}));
    fake.output(2, b"ok\r\n");
    assert_eq!(
        next_text(&mut watching, T1).await,
        "$ make\nbuilding\nok",
        "held: its output marks it"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rex_terminal_that_prints_is_read_again() {
    const T1: &str = "rex:default/block:b1";
    let rex = FakeRex::start().await;
    let (hub, _rex) = rex.hub().await;
    let _stop = run(&hub);
    let (_, mut watching) = hub.subscribe_previews();
    assert_eq!(next_text(&mut watching, T1).await, "one\ntwo\nthree\nfour");

    let set_screen = |screen: &str| {
        let mut world = rex.world();
        world.blocks.get_mut("block:b1").expect("b1").screen = screen.to_owned();
    };
    set_screen("one\nbuilt");
    rex.block_event("block:b1", "bell", json!({}));
    assert_eq!(
        next_text(&mut watching, T1).await,
        "one\nbuilt",
        "nobody holds it: a bell, a sign Rex gives of what its program wrote, marks it"
    );

    let mut held = hub.attach(T1, observe()).await.expect("attached").attached;
    read_until(&mut held.feed, "live\r\n").await;
    sleep(SETTLE).await;
    set_screen("one\nbuilt\nshipped");
    rex.output("block:b1", b"shipped\r\n");
    assert_eq!(
        next_text(&mut watching, T1).await,
        "one\nbuilt\nshipped",
        "held: the output on its stream marks it"
    );
}
