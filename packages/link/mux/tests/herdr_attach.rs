//! Attaching through the herdr-core connector, against a scripted herdr-core: the attach params
//! per mode, herdr-core's frames both ways, credit handed back as the feed is taken, a repaint
//! after falling behind, and the size inferred on a core without `size_control`.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, Attached, Downstream, MuxHub, Upstream};
use broski_mux_proto::{AttachMode, ErrorKind, Reset, SizeControl, CLOSE_EXITED};
use common::fake_herdr::{
    hello, terminal, FakeCore, AUTOMATIC_INPUT, CLOSE, DATA, FACTS, FOCUS, REPAINT, RESIZE,
    SIZE_CONTROL,
};
use common::{gather, grid, next_item, size_until};
use serde_json::{json, Value};

const T1: &str = "herdr-core:default/t1";
const FEATURES: [&str; 3] = ["framed", "automatic_input", "size_control"];
const WINDOW: usize = 256 * 1024;
/// The first attach's channel: herdr-core numbers channels per connection, and the event
/// subscription took the first.
const ACTIVE: u32 = 2;

async fn connected(features: &[&str]) -> (FakeCore, MuxHub) {
    let fake = FakeCore::start(hello(features), vec![terminal("t1", 120, 40)]).await;
    let hub = fake.connected().await;
    (fake, hub)
}

async fn attach(
    hub: &MuxHub,
    mode: AttachMode,
    cols: u16,
    rows: u16,
    facts: Option<Value>,
) -> Attached {
    let request = AttachRequest {
        mode,
        size: grid(cols, rows),
        facts: facts.map(|facts| facts.to_string().into_bytes()),
    };
    hub.attach(T1, request).await.expect("attached").attached
}

fn sent_on(fake: &FakeCore, channel: u32) -> Vec<(u8, Vec<u8>)> {
    let fake = fake.lock();
    let frames = fake
        .frames
        .iter()
        .filter(|(on, kind, _)| *on == channel && *kind != 1);
    frames
        .map(|(_, kind, payload)| (*kind, payload.clone()))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn maps_each_mode_and_every_frame() {
    let (fake, hub) = connected(&FEATURES).await;
    let facts = json!({"fg": "#d0d0d0", "bg": "#101010", "size": {"cols": 1, "rows": 1}});
    let mut active = attach(&hub, AttachMode::Active, 100, 30, Some(facts)).await;
    let params = fake.call("terminal.attach").await;
    assert_eq!(params["size_control"], true);
    assert_eq!(
        (params["resumed"].clone(), params["observe"].clone()),
        (json!(false), json!(false))
    );
    assert_eq!(
        (params["cols"].clone(), params["rows"].clone()),
        (json!(100), json!(30))
    );
    assert_eq!(
        params["display"],
        json!({"fg": "#d0d0d0", "bg": "#101010", "cell": [8, 16]})
    );
    assert!((active.cols, active.rows, active.leads) == (100, 30, true));
    let first = gather(&mut active.feed, Duration::from_millis(200)).await;
    assert_eq!(
        first,
        [
            Downstream::SizeControl(SizeControl {
                cols: 100,
                rows: 30,
                phone_leads: true,
                repaint_follows: false
            }),
            Downstream::Reset(Reset { history_bytes: 0 }),
            Downstream::Output(b"\x18paint of t1".to_vec()),
        ]
    );
    fake.output(ACTIVE, b"\x18 output that starts with CAN is not a paint");
    assert!(
        matches!(next_item(&mut active.feed).await, Downstream::Output(bytes) if bytes[0] == 0x18)
    );

    for upstream in [
        Upstream::Input(b"ls\r".to_vec()),
        Upstream::AutomaticInput(b"\x1b[?1;2c".to_vec()),
        Upstream::Resize(grid(90, 25)),
        Upstream::Focus(true),
        Upstream::Facts(br##"{"fg":"#ffffff"}"##.to_vec()),
        Upstream::Claim(true),
        Upstream::Claim(false),
    ] {
        active.input.send(upstream).expect("taken");
    }
    fake.until("every frame", |fake| (fake.frames.len() >= 7).then_some(()))
        .await;
    assert_eq!(
        sent_on(&fake, ACTIVE),
        [
            (DATA, b"ls\r".to_vec()),
            (AUTOMATIC_INPUT, b"\x1b[?1;2c".to_vec()),
            (RESIZE, vec![90, 0, 25, 0]),
            (FOCUS, vec![1]),
            (FACTS, br##"{"fg":"#ffffff"}"##.to_vec()),
            (RESIZE, vec![90, 0, 25, 0]),
        ],
        "a claim is a resize to the phone's grid; nothing gives the size back"
    );
    fake.frame(ACTIVE, SIZE_CONTROL, &[80, 0, 24, 0, 0]);
    let size = size_until(&mut active.feed, |_| true).await;
    assert_eq!((size.cols, size.rows, size.phone_leads), (80, 24, false));
    fake.frame(
        ACTIVE,
        CLOSE,
        br#"{"reason":"exited","exit_code":3,"signal":null}"#,
    );
    let closed = next_item(&mut active.feed).await;
    assert!(
        matches!(&closed, Downstream::Closed(c) if c.reason == CLOSE_EXITED && c.exit_code == Some(3)),
        "{closed:?}"
    );
    assert!(
        active.input.send(Upstream::Input(b"x".to_vec())).is_err(),
        "an ended channel takes nothing"
    );

    let passive = attach(&hub, AttachMode::Passive, 50, 20, None).await;
    let params = fake.call("terminal.attach").await;
    assert_eq!(params["resumed"], true);
    assert_eq!(
        (params["cols"].clone(), params["rows"].clone()),
        (json!(120), json!(40)),
        "joins at the terminal's grid"
    );
    assert!(!passive.leads);
    passive.input.send(Upstream::Claim(true)).expect("claimed");
    let claimed = fake
        .until("the claim", |fake| {
            fake.frames
                .iter()
                .find(|f| f.0 == ACTIVE + 1 && f.1 == RESIZE)
                .cloned()
        })
        .await;
    assert_eq!(
        claimed.2,
        vec![50, 0, 20, 0],
        "a claim sizes the terminal to the phone's grid"
    );

    let observer = attach(&hub, AttachMode::Observe, 50, 20, None).await;
    assert_eq!(fake.call("terminal.attach").await["observe"], true);
    let refused = observer
        .input
        .send(Upstream::Input(b"x".to_vec()))
        .expect_err("watch only");
    assert_eq!(refused.kind, ErrorKind::Unsupported);
    assert!(observer.input.send(Upstream::Claim(true)).is_err());
    drop(observer);
    fake.until("the detach", |fake| {
        fake.frames
            .iter()
            .find(|f| f.0 == ACTIVE + 2 && f.1 == CLOSE)
            .map(|_| ())
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn credits_as_the_feed_is_taken_and_repaints_after_falling_behind() {
    let (fake, hub) = connected(&FEATURES).await;
    let mut attached = attach(&hub, AttachMode::Active, 100, 30, None).await;
    let paint = b"\x18paint of t1".len();
    fake.output(ACTIVE, &vec![b'a'; 1 << 20]);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        fake.sent(ACTIVE),
        WINDOW,
        "no more than the window before the feed takes any"
    );

    let mut taken = 0;
    while taken < paint + (1 << 20) {
        if let Downstream::Output(bytes) = next_item(&mut attached.feed).await {
            assert!(bytes.len() <= 16 * 1024);
            taken += bytes.len();
        }
    }
    assert_eq!(
        fake.sent(ACTIVE),
        paint + (1 << 20),
        "credit handed back as it was taken"
    );

    for _ in 0..5 {
        fake.output(ACTIVE, &vec![b'b'; 1 << 20]);
    }
    let behind = fake.sent(ACTIVE);
    let mut after = Vec::new();
    while !after
        .iter()
        .any(|item| matches!(item, Downstream::Output(bytes) if bytes.starts_with(REPAINT)))
    {
        after.push(next_item(&mut attached.feed).await);
    }
    assert!(fake.sent(ACTIVE) - behind <= WINDOW + REPAINT.len());
    let reset = after
        .iter()
        .position(|item| matches!(item, Downstream::Reset(_)))
        .expect("a reset");
    assert!(
        matches!(&after[reset + 1], Downstream::Output(bytes) if bytes == REPAINT),
        "the repaint herdr-core sends a viewer 4 MiB behind comes after a reset"
    );
    assert_eq!(
        after
            .iter()
            .filter(|item| matches!(item, Downstream::Reset(_)))
            .count(),
        1
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn infers_the_size_on_a_core_without_size_control() {
    let (fake, hub) = connected(&["framed", "automatic_input"]).await;
    assert!(!hub.providers()[0].caps.size_control);
    let mut active = attach(&hub, AttachMode::Active, 100, 30, None).await;
    assert!(fake
        .call("terminal.attach")
        .await
        .get("size_control")
        .is_none());
    let first = gather(&mut active.feed, Duration::from_millis(200)).await;
    assert_eq!(
        first[0],
        Downstream::SizeControl(SizeControl {
            cols: 100,
            rows: 30,
            phone_leads: true,
            repaint_follows: false
        })
    );
    assert!(matches!(first[1], Downstream::Reset(_)));

    let size = |cols: u16, rows: u16, seq: u64| {
        json!({"jsonrpc": "2.0", "method": "event",
            "params": {"seq": seq, "type": "size", "terminal": "t1", "data": {"cols": cols, "rows": rows}}})
    };
    let resize = |cols: u16, rows: u16, seq: u64| {
        fake.lock().terminals[0]["cols"] = cols.into();
        fake.lock().terminals[0]["rows"] = rows.into();
        fake.event(size(cols, rows, seq));
    };
    resize(150, 45, 2);
    let resized = size_until(&mut active.feed, |_| true).await;
    assert_eq!(
        (resized.cols, resized.rows, resized.phone_leads),
        (150, 45, false),
        "another screen leads"
    );
    active
        .input
        .send(Upstream::Resize(grid(90, 25)))
        .expect("resized");
    resize(90, 25, 3);
    let resized = size_until(&mut active.feed, |_| true).await;
    assert_eq!(
        (resized.cols, resized.rows, resized.phone_leads),
        (90, 25, true),
        "this phone leads again"
    );

    let mut passive = attach(&hub, AttachMode::Passive, 50, 20, None).await;
    let told = size_until(&mut passive.feed, |_| true).await;
    assert_eq!((told.cols, told.rows, told.phone_leads), (90, 25, false));
}
