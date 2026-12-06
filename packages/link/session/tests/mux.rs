mod common;

use std::time::Duration;

use broski_link_session::{Paired, Route, SendFailure, Session, CAP_MUX, OUTBOUND_QUEUE_MAX};
use broski_link_testkit::daemon::{Home, TestDaemon};
use broski_link_testkit::forwarder::Forwarder;
use broski_mux_proto::{control_frame, Frame, FromMachine, HelloAnswer, Kind, Outcome, Request};
use common::bridge::BridgeStandIn;
use common::watch::{Watch, WAIT};
use common::{quick, Phone};
use serde_json::Map;
use tokio::time::Instant;

const FLOOD_CHANNEL: u32 = 7;
const CHUNK: usize = 16 * 1024;
const QUESTIONS: u64 = 20;

fn hello(id: u64) -> Vec<u8> {
    let request = Request {
        id,
        method: "mux.hello".to_owned(),
        params: Map::new(),
    };
    control_frame(&request.encode())
}

/// The answer to request `id` among the mux control frames from index `from` on.
fn answer(watch: &Watch, from: usize, id: u64) -> Option<HelloAnswer> {
    watch.mux_ctrl[from..].iter().find_map(|bytes| {
        let frame = Frame::decode(bytes).ok()?;
        if frame.channel != 0 {
            return None;
        }
        match FromMachine::decode(frame.payload).ok()? {
            FromMachine::Reply(reply) if reply.id == id => match reply.outcome {
                Outcome::Result(value) => serde_json::from_value(value).ok(),
                Outcome::Error(error) => panic!("mux.hello refused: {error:?}"),
            },
            _ => None,
        }
    })
}

/// Terminal output the deflate attempt cannot shrink, so the link's window sees its real size.
fn noise() -> Vec<u8> {
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    let mut payload = Vec::with_capacity(CHUNK);
    while payload.len() < CHUNK {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        payload.extend_from_slice(&state.to_le_bytes());
    }
    let frame = Frame {
        channel: FLOOD_CHANNEL,
        kind: Kind::Data,
        payload: &payload,
    };
    frame.encode()
}

/// Queues mux data until the bulk tier is full.
fn flood(session: &Session, frame: &[u8]) {
    while session.send_mux_data(frame.to_vec()).is_ok() {}
}

/// A phone paired over a LAN path that carries every byte `one_way` late in each direction.
async fn paired(one_way: Duration) -> (Home, TestDaemon, BridgeStandIn, Forwarder, Phone, Watch) {
    let home = Home::new();
    let daemon = TestDaemon::start(&home, None, true).await;
    let bridge = BridgeStandIn::start(&home.bridge_socket());
    let lan = Forwarder::start(daemon.lan()).await;
    lan.latency(one_way);
    let phone = Phone::new();
    let Paired { session, .. } = phone.pair(&daemon, vec![lan.route()], quick()).await;
    let mut watch = Watch::new(session);
    watch.connected_on(0, Route::Lan).await;
    (home, daemon, bridge, lan, phone, watch)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_negotiates_cap_mux_and_reaches_the_machines_mux_control() {
    let (_home, daemon, bridge, _lan, _phone, mut watch) = paired(Duration::ZERO).await;
    assert_ne!(watch.session.caps() & CAP_MUX, 0);

    watch.session.send_mux_ctrl(hello(1)).expect("queued");
    watch
        .until("the mux.hello answer", |watch| {
            answer(watch, 0, 1).is_some()
        })
        .await;
    let hello = answer(&watch, 0, 1).expect("answered");
    assert_eq!(hello.instance_id.len(), 32);
    let providers: Vec<&str> = hello
        .providers
        .iter()
        .map(|provider| provider.id.as_str())
        .collect();
    assert_eq!(
        providers,
        ["broski"],
        "the machine's own terminals are always there"
    );

    bridge.stop();
    daemon.stop().await;
}

#[tokio::test]
async fn mux_sends_are_refused_before_a_machine_negotiates_cap_mux() {
    let phone = Phone::new();
    let record = phone.record_nobody_serves();
    let session = Session::start(
        &phone.runtime,
        &phone.identity,
        record,
        common::options(quick()),
    )
    .expect("session");
    assert_eq!(session.caps(), 0);
    assert_eq!(
        session.send_mux_ctrl(hello(1)),
        Err(SendFailure::Unsupported)
    );
    assert_eq!(
        session.send_mux_data(noise()),
        Err(SendFailure::Unsupported)
    );
    session.close();
}

/// The phone keeps the bulk tier full of terminal-sized mux data (the machine answers each frame
/// with a CLOSE, as no channel is open) while it asks mux questions one after another. Every
/// question goes to the link ahead of that 8 MiB backlog, behind at most the bulk window the link
/// already holds, so no answer takes as long as half the backlog would to cross. Sent in one
/// queue, each question waits for all of it: measured at about 3.3 s slowest against 0.4 s with
/// the tiers, in a debug build.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mux_control_overtakes_a_mux_data_flood() {
    let (_home, daemon, bridge, _lan, _phone, mut watch) = paired(Duration::ZERO).await;
    let frame = noise();
    let mut slowest = Duration::ZERO;
    let started = Instant::now();
    for id in 1..=QUESTIONS {
        flood(&watch.session, &frame);
        let from = watch.mux_ctrl.len();
        let asked = Instant::now();
        watch.session.send_mux_ctrl(hello(id)).expect("queued");
        while answer(&watch, from, id).is_none() {
            assert!(asked.elapsed() < WAIT, "question {id} was never answered");
            flood(&watch.session, &frame);
            watch.pull(Duration::from_millis(5)).await;
        }
        slowest = slowest.max(asked.elapsed());
    }
    let elapsed = started.elapsed();
    let crossed = (watch.mux_ctrl.len() - QUESTIONS as usize) * CHUNK;
    assert!(crossed > 0, "the flood reached the machine");
    let half_backlog = elapsed.mul_f64((OUTBOUND_QUEUE_MAX / 2) as f64 / crossed as f64);
    eprintln!(
        "{QUESTIONS} answers in {elapsed:?}, slowest {slowest:?}, while {} MiB of mux data \
         crossed; half the backlog crosses in {half_backlog:?}",
        crossed / (1024 * 1024)
    );
    assert!(
        slowest < half_backlog,
        "an answer took {slowest:?}, longer than half the bulk backlog takes ({half_backlog:?})"
    );

    bridge.stop();
    daemon.stop().await;
}

/// Over a path with a 200 ms round trip the phone types a keystroke every 20 ms, so the link always
/// holds one unacked, and sends a bridge message larger than the bulk window, as an image
/// attachment is. It leaves at once: bulk waits only for the bulk bytes in flight, never for
/// keystrokes. Gated on everything unacked, it waited for as long as the typing went on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_bridge_message_crosses_while_the_phone_types() {
    const IMAGE: usize = 2 * 1024 * 1024;
    let (_home, daemon, bridge, _lan, _phone, mut watch) = paired(Duration::from_millis(100)).await;
    let key = Frame {
        channel: FLOOD_CHANNEL,
        kind: Kind::Data,
        payload: b"a",
    }
    .encode();
    watch.session.send_mux_ctrl(key.clone()).expect("queued");
    watch
        .session
        .send_bridge(vec![b'i'; IMAGE], Some("image".into()))
        .expect("queued");
    let sent = Instant::now();
    while !bridge.received().iter().any(|frame| frame.len() == IMAGE) {
        assert!(
            sent.elapsed() < WAIT,
            "the image never left while the phone typed"
        );
        let next_key = Instant::now() + Duration::from_millis(20);
        while Instant::now() < next_key {
            watch
                .pull(next_key.saturating_duration_since(Instant::now()))
                .await;
        }
        watch.session.send_mux_ctrl(key.clone()).expect("queued");
    }
    eprintln!(
        "the image reached the bridge {:?} after it was sent",
        sent.elapsed()
    );
    assert!(watch.failures.is_empty(), "{:?}", watch.failures);

    bridge.stop();
    daemon.stop().await;
}
