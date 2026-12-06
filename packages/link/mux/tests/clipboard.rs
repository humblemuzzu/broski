//! What programs copy, Mac → phone: the hub hands a copy only to the subscribers attached to its
//! terminal, and of a flood of them only the first and the newest; a Broski terminal's OSC 52
//! becomes a copy and leaves its stream, a query with it; Rex's own copy events become copies, read
//! whole when too large for the event.

mod common;

use std::future::poll_fn;
use std::sync::Arc;
use std::task::Poll;
use std::time::Duration;

use broski_mux::testing::Scripted;
use broski_mux::{Next, ProviderEvent, Subscription, Upstream};
use broski_mux_proto::limits::MAX_CLIPBOARD_BYTES;
use broski_mux_proto::{AttachMode, Event};
use common::broski::machine;
use common::fake_rex::FakeRex;
use common::scripted::{hub_with, terminal};
use common::{decode, next_event, next_item, read_until, MemorySettings, WAIT};
use serde_json::json;
use tokio::time::{timeout, Instant};

/// The next copy the subscription reads as a phone attached to `attached` would, skipping other
/// events; `None` once nothing came for `quiet`.
async fn next_copy(
    subscription: &mut Subscription,
    attached: &str,
    quiet: Duration,
) -> Option<(String, String)> {
    loop {
        let next = poll_fn(|cx| subscription.poll_next(cx, |terminal| terminal == attached));
        match timeout(quiet, next).await.ok()? {
            Next::Event(json) => {
                if let Event::Clipboard(copy) = decode(&json) {
                    return Some((copy.terminal, copy.text));
                }
            }
            Next::Lagged => panic!("the subscription lagged"),
        }
    }
}

#[tokio::test]
async fn a_copy_reaches_only_the_subscribers_attached_to_its_terminal() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    tmux.emit(ProviderEvent::Snapshot {
        groups: Vec::new(),
        terminals: vec![terminal("%1", "vim"), terminal("%2", "zsh")],
    });
    let (_, mut watching_one) = hub.subscribe();
    let (_, mut watching_two) = hub.subscribe();
    let copy = |terminal: &str, text: String| ProviderEvent::Clipboard {
        terminal: terminal.to_owned(),
        text,
    };
    tmux.emit(copy("%1", "from one".to_owned()));
    tmux.emit(copy("%1", "x".repeat(MAX_CLIPBOARD_BYTES + 1)));
    tmux.emit(copy("%1", String::new()));
    tmux.emit(copy("%9", "a terminal the hub does not hold".to_owned()));
    tmux.emit(copy("%2", "from two".to_owned()));

    let quiet = Duration::from_millis(300);
    let seen = next_copy(&mut watching_one, "tmux:default/%1", quiet).await;
    assert_eq!(seen, Some(("tmux:default/%1".into(), "from one".into())));
    assert_eq!(
        next_copy(&mut watching_one, "tmux:default/%1", quiet).await,
        None,
        "too large, empty, unknown and another terminal's copies never reach it"
    );
    let seen = next_copy(&mut watching_two, "tmux:default/%2", quiet).await;
    assert_eq!(seen, Some(("tmux:default/%2".into(), "from two".into())));

    let (_, mut watching_none) = hub.subscribe();
    tmux.emit(copy("%1", "late".to_owned()));
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(
        matches!(watching_none.poll_next(&mut cx, |_| false), Poll::Pending),
        "a copy changes no state and is skipped by a subscriber attached to nothing"
    );
}

/// 1,000 copies of 32 KiB, 32 MB in all, would push every event out of the log (4 MiB) many times
/// over and resynchronise each subscriber; coalesced, the first comes at once and the newest when
/// its window ends, and nothing in between.
#[tokio::test]
async fn a_flood_of_copies_costs_the_log_the_first_and_the_newest() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    tmux.emit(ProviderEvent::Snapshot {
        groups: Vec::new(),
        terminals: vec![terminal("%1", "vim")],
    });
    let (_, mut watching) = hub.subscribe();
    let copy = |n: usize| format!("{n:04}{}", "x".repeat(MAX_CLIPBOARD_BYTES - 4));
    let flood: Vec<String> = (0..1_000).map(copy).collect();
    for text in flood {
        tmux.emit(ProviderEvent::Clipboard {
            terminal: "%1".to_owned(),
            text,
        });
    }
    let attached = "tmux:default/%1";
    let quiet = Duration::from_millis(600);
    let first = next_copy(&mut watching, attached, quiet).await;
    assert_eq!(first, Some((attached.into(), copy(0))));
    let newest = next_copy(&mut watching, attached, quiet).await;
    assert_eq!(newest, Some((attached.into(), copy(999))));
    assert_eq!(next_copy(&mut watching, attached, quiet).await, None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_broski_terminals_osc_52_is_offered_and_never_streamed_and_its_query_is_dropped() {
    let machine = machine().await;
    let id = machine.create(None).await;
    let caps = machine.hub.providers()[0].caps;
    assert!(caps.clipboard && !caps.native_upload);
    let (_, mut events) = machine.hub.subscribe();
    let mut attached = machine.attach(&id, AttachMode::Active, 80, 24).await;
    let command = "printf 'A\\033]52;c;aGVsbG8gZnJvbSB0aGUgTWFj\\007B\\033]52;c;?\\007C\\n'\r";
    attached
        .input
        .send(Upstream::Input(command.as_bytes().to_vec()))
        .expect("typed");
    let shown = read_until(&mut attached.feed, "ABC").await;
    assert!(
        !shown.contains("\x1b]52"),
        "OSC 52 reached the stream: {shown:?}"
    );

    let deadline = Instant::now() + WAIT;
    loop {
        assert!(Instant::now() < deadline, "no copy came");
        if let Event::Clipboard(copy) = next_event(&mut events).await {
            assert_eq!(
                (copy.terminal.as_str(), copy.text.as_str()),
                (id.as_str(), "hello from the Mac")
            );
            break;
        }
    }
    let late = machine.attach(&id, AttachMode::Observe, 80, 24).await;
    let replay = gather_output(late).await;
    assert!(
        replay.contains("ABC") && !replay.contains("\x1b]52"),
        "the ring kept OSC 52"
    );
}

/// The output of a fresh attach: the ring's replay.
async fn gather_output(mut attached: broski_mux::Attached) -> String {
    let mut bytes = Vec::new();
    while let Ok(item) = timeout(Duration::from_millis(300), async {
        next_item(&mut attached.feed).await
    })
    .await
    {
        if let broski_mux::Downstream::Output(output) = item {
            bytes.extend(output);
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

#[tokio::test]
async fn rex_copy_events_become_copies_read_whole_when_too_large_for_the_event() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    assert!(hub.providers()[0].caps.clipboard);
    let (_, mut events) = hub.subscribe();
    let block = "rex:default/block:b1";
    let quiet = Duration::from_millis(500);

    let small = json!({"text": "small", "id": 1, "bytes": 5});
    fake.block_event("block:b1", "clipboard_written", small);
    assert_eq!(
        next_copy(&mut events, block, WAIT).await,
        Some((block.into(), "small".into()))
    );

    let large = "y".repeat(MAX_CLIPBOARD_BYTES);
    fake.world().copies.insert(7, large.clone());
    let selected = json!({"id": 7, "bytes": large.len()});
    fake.block_event("block:b1", "selection_copied", selected);
    assert_eq!(
        next_copy(&mut events, block, WAIT).await,
        Some((block.into(), large))
    );
    assert!(
        fake.calls("com.superlogical.terminal.blob_read").len() > 1,
        "read in pages"
    );

    fake.world()
        .copies
        .insert(8, "z".repeat(MAX_CLIPBOARD_BYTES + 1));
    let oversized = json!({"id": 8, "bytes": MAX_CLIPBOARD_BYTES + 1});
    fake.block_event("block:b1", "clipboard_written", oversized);
    assert_eq!(
        next_copy(&mut events, block, quiet).await,
        None,
        "a copy past the bound is not offered"
    );
    assert!(
        fake.calls("com.superlogical.terminal.clipboard_read")
            .is_empty(),
        "nor read"
    );
}
