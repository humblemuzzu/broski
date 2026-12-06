//! The Rex connector against a fake Rex server, through the hub: the picture and its events, the
//! snapshot skipped and repainted, a passive attach that never takes the block, typing one write
//! at a time in order, taking and giving back the size, and a stream resumed, started over, or
//! one Rex cannot serve.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, Attachment, Downstream, MuxHub, Upstream};
use broski_mux_proto::{AttachMode, Owner, Resize, StatusState, CLOSE_UNSUPPORTED};
use common::fake_rex::world::NONCE;
use common::fake_rex::FakeRex;
use common::next_item;
use serde_json::json;

const T1: &str = "rex:default/block:b1";

fn request(mode: AttachMode, cols: u16, rows: u16) -> AttachRequest {
    AttachRequest {
        mode,
        size: Resize {
            cols,
            rows,
            cell_w_px: 9,
            cell_h_px: 18,
        },
        facts: None,
    }
}

/// The repaint every attach starts with; the paint's bytes.
async fn painted(attachment: &mut Attachment) -> Vec<u8> {
    let feed = &mut attachment.attached.feed;
    let Downstream::Reset(reset) = next_item(feed).await else {
        panic!("a repaint starts with RESET")
    };
    assert!(matches!(next_item(feed).await, Downstream::SizeControl(_)));
    let mut paint = Vec::new();
    while paint.len() < reset.history_bytes as usize {
        match next_item(feed).await {
            Downstream::Output(bytes) => paint.extend(bytes),
            other => panic!("inside the paint: {other:?}"),
        }
    }
    assert_eq!(
        paint.len(),
        reset.history_bytes as usize,
        "RESET counts the paint"
    );
    paint
}

/// Output until it ends with `tail`, everything after the paint.
async fn output_until(attachment: &mut Attachment, tail: &[u8]) -> Vec<u8> {
    let mut seen = Vec::new();
    while !seen.ends_with(tail) {
        match next_item(&mut attachment.attached.feed).await {
            Downstream::Output(bytes) => seen.extend(bytes),
            Downstream::SizeControl(_) => {}
            other => panic!("before {tail:?}: {other:?}"),
        }
    }
    seen
}

async fn size_control(attachment: &mut Attachment, cols: u16, rows: u16, leads: bool) {
    loop {
        if let Downstream::SizeControl(grid) = next_item(&mut attachment.attached.feed).await {
            if (grid.cols, grid.rows, grid.phone_leads) == (cols, rows, leads) {
                return;
            }
        }
    }
}

/// No call that would take the block or size it.
fn never_took(fake: &FakeRex) {
    let methods = fake.methods();
    let taking = [
        "session.own_block",
        "session.disown_block",
        "com.superlogical.terminal.resize",
    ];
    for method in taking {
        assert!(
            !methods.iter().any(|m| m == method),
            "a passive attach sent {method}"
        );
    }
}

/// The block was taken for this client, then sized to the phone's grid and cells.
fn took_then_sized(fake: &FakeRex, cols: u16, rows: u16) {
    let methods = fake.methods();
    let took = methods.iter().position(|m| m == "session.own_block");
    let sized = methods
        .iter()
        .position(|m| m == "com.superlogical.terminal.resize");
    assert!(took.is_some() && took < sized, "{methods:?}");
    let args = &fake.calls("com.superlogical.terminal.resize")[0]["args"];
    let expected = json!({"columns": cols, "rows": rows, "cell_width_px": 9, "cell_height_px": 18});
    assert_eq!(args, &expected);
}

async fn until(hub: &MuxHub, what: &str, test: impl Fn(&broski_mux_proto::Terminal) -> bool) {
    let deadline = tokio::time::Instant::now() + common::WAIT;
    while !hub.subscribe().0.terminals.iter().any(&test) {
        assert!(tokio::time::Instant::now() < deadline, "never: {what}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn sessions_and_windows_are_groups_and_terminals_carry_their_facts() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let state = hub.subscribe().0;
    let caps = state.providers[0].caps;
    assert!(caps.passive_attach && caps.undo_close && caps.native_upload && caps.status);
    assert!(
        !caps.automatic_input,
        "Rex answers the program's queries itself"
    );
    let window = state
        .groups
        .iter()
        .find(|g| g.id == "rex:default/window:w1")
        .expect("the window");
    assert_eq!(
        (window.name.as_str(), window.parent.as_deref()),
        ("editor", Some("rex:default/session:s1"))
    );
    let terminal = &state.terminals[0];
    assert_eq!(terminal.id, T1);
    assert_eq!(
        (terminal.title.as_str(), terminal.cwd.as_deref()),
        ("vim", Some("/Users/me/My Code"))
    );
    assert_eq!((terminal.cols, terminal.rows), (120, 40));
    assert_eq!(terminal.agent.as_deref(), Some("claude"));
    assert_eq!(
        terminal.status.as_ref().map(|s| s.state),
        Some(StatusState::Working)
    );
    assert_eq!(terminal.owner, Some(Owner::AnotherScreen));
}

#[tokio::test]
async fn events_change_the_terminals_they_name_and_a_new_window_brings_its_own() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    fake.block_event("block:b1", "title_changed", json!({"title": "htop"}));
    let blocked = json!({"state": "blocked", "kind": "permission", "app": "claude",
        "updated_at": "2026-12-06T10:00:05Z"});
    fake.block_event(
        "block:b1",
        "program_status_changed",
        json!({"id": "", "record": blocked, "reason": "report"}),
    );
    until(&hub, "a new title and status", |t| {
        t.title == "htop"
            && t.status
                .as_ref()
                .is_some_and(|s| s.state == StatusState::Blocked)
    })
    .await;
    let (_, block) = fake.world().add_window("session:s1");
    let id = format!("rex:default/{block}");
    until(&hub, "a new window's terminal", |t| {
        t.id == id && t.agent.as_deref() == Some("claude")
    })
    .await;
}

#[tokio::test]
async fn a_passive_attach_skips_the_snapshot_repaints_and_never_takes_the_block() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut watching = hub
        .attach(T1, request(AttachMode::Passive, 100, 30))
        .await
        .expect("attached");
    let attached = &watching.attached;
    assert_eq!(
        (attached.cols, attached.rows, attached.leads),
        (120, 40, false)
    );
    assert_eq!(painted(&mut watching).await, b"<paint of block:b1>");

    let mut live = format!(
        "\x1b_rex1;{};{{\"type\":\"resize\",\"cols\":3,\"rows\":3}}\x1b\\",
        NONCE - 1
    )
    .into_bytes();
    live.extend(b"after");
    fake.output("block:b1", &live);
    let seen = output_until(&mut watching, b"after").await;
    assert!(
        seen.ends_with(&live),
        "a program's look-alike record is its output"
    );
    let text = String::from_utf8_lossy(&seen);
    assert!(
        !text.contains("GHOSTSNP") && !text.contains("theme"),
        "no snapshot, no record of ours: {text:?}"
    );

    never_took(&fake);

    assert_eq!(fake.calls("session.attach").len(), 1);
    drop(watching);
    fake.until("the stream ended and the session let go", |world| {
        world.calls.iter().any(|(m, _)| m == "STREAM_ENDED")
            && world.calls.iter().any(|(m, _)| m == "session.detach")
    })
    .await;
}

#[tokio::test]
async fn typing_goes_out_one_write_at_a_time_in_the_order_typed() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut typing = hub
        .attach(T1, request(AttachMode::Active, 90, 30))
        .await
        .expect("attached");
    let attached = &typing.attached;
    assert_eq!(
        (attached.cols, attached.rows, attached.leads),
        (90, 30, true)
    );
    took_then_sized(&fake, 90, 30);
    size_control(&mut typing, 90, 30, true).await;

    let typed: Vec<String> = (0..40).map(|i| format!("k{i};")).collect();
    for keys in &typed {
        typing
            .attached
            .input
            .send(Upstream::Input(keys.clone().into_bytes()))
            .expect("typed");
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let expected = typed.concat();
    fake.until("every keystroke written", |world| {
        world.written() == expected
    })
    .await;
    let world = fake.world();
    assert_eq!(
        world.max_in_flight, 1,
        "Rex runs writes in any order: one at a time"
    );
    let writes = world
        .calls
        .iter()
        .filter(|(m, _)| m == "com.superlogical.terminal.write")
        .count();
    assert!(
        writes < typed.len(),
        "{writes} writes for {} keystrokes",
        typed.len()
    );
}

#[tokio::test]
async fn a_claim_takes_the_size_and_a_release_gives_it_back() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut channel = hub
        .attach(T1, request(AttachMode::Passive, 100, 30))
        .await
        .expect("attached");
    painted(&mut channel).await;
    let input = &channel.attached.input;
    input
        .send(Upstream::Resize(request(AttachMode::Passive, 101, 31).size))
        .expect("kept");
    input.send(Upstream::Claim(true)).expect("claimed");
    size_control(&mut channel, 101, 31, true).await;
    channel
        .attached
        .input
        .send(Upstream::Resize(request(AttachMode::Active, 110, 32).size))
        .expect("resized");
    size_control(&mut channel, 110, 32, true).await;
    until(&hub, "this phone as owner", |t| {
        t.id == T1 && t.owner == Some(Owner::ThisPhone)
    })
    .await;

    channel
        .attached
        .input
        .send(Upstream::Claim(false))
        .expect("released");
    size_control(&mut channel, 110, 32, false).await;
    fake.until("the block given back", |world| {
        world.calls.iter().any(|(m, _)| m == "session.disown_block")
    })
    .await;
    channel
        .attached
        .input
        .send(Upstream::Resize(request(AttachMode::Passive, 50, 10).size))
        .expect("kept");
    tokio::time::sleep(Duration::from_millis(50)).await;
    let sizes = fake.calls("com.superlogical.terminal.resize");
    assert_eq!(
        sizes.len(),
        2,
        "a channel that gave the size back resizes nothing"
    );
}

#[tokio::test]
async fn a_dropped_stream_resumes_and_one_rex_starts_over_is_repainted() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut watching = hub
        .attach(T1, request(AttachMode::Passive, 80, 24))
        .await
        .expect("attached");
    painted(&mut watching).await;
    fake.output("block:b1", b"one");
    output_until(&mut watching, b"one").await;

    fake.drop_stream("block:b1");
    fake.output("block:b1", b"two");
    let seen = output_until(&mut watching, b"two").await;
    assert_eq!(
        seen, b"two",
        "resumed from the exact byte: nothing twice, nothing lost"
    );
    assert_eq!(fake.calls("RESUME").len(), 1);

    fake.close_stream("block:b1", 1013);
    painted(&mut watching).await;
    assert_eq!(
        fake.calls("data.connect").len(),
        2,
        "a new ticket for the new stream"
    );
    fake.until("the new stream", |world| {
        world.streams.contains_key("block:b1")
    })
    .await;
    fake.output("block:b1", b"three");
    output_until(&mut watching, b"three").await;

    fake.close_stream("block:b1", 4000);
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut watching.attached.feed).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, "closed");
}

#[tokio::test]
async fn a_block_rex_cannot_stream_ends_the_channel_unsupported() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut watching = hub
        .attach(T1, request(AttachMode::Passive, 80, 24))
        .await
        .expect("attached");
    painted(&mut watching).await;
    fake.close_stream("block:b1", 1008);
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut watching.attached.feed).await {
            break closed;
        }
    };
    assert_eq!(
        closed.reason, CLOSE_UNSUPPORTED,
        "1008: the block has no terminal stream"
    );
}
