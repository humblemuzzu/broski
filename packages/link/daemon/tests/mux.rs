mod common;

use std::time::Duration;

use broski_link_core::{STREAM_BRIDGE, STREAM_MUX_CTRL, STREAM_MUX_DATA};
use broski_mux_proto::limits::{MAX_CONTROL_BYTES, MAX_MACHINE_CONTROL_BYTES};
use broski_mux_proto::{
    control_frame, Closed, ErrorKind, Frame, FromMachine, FullState, HelloAnswer, Kind, Outcome,
    ProviderState, Reply, CLOSE_UNSUPPORTED,
};
use common::daemon::{Options, TestDaemon};
use common::mux::{ask, refusal, request, result};
use common::phone::Phone;
use common::scenario::{pair_lan_phone, pair_lan_phone_with_caps};
use common::scripted::ScriptedBridge;
use serde_json::json;
use tokio::time::Instant;

const WAIT: Duration = Duration::from_secs(10);
const KIB: usize = 1024;
const MIB: usize = 1024 * KIB;

/// Steps until a mux frame arrives, counting and dropping the bridge messages met on the way.
async fn next_mux(phone: &mut Phone, bridge_bytes: &mut usize) -> Vec<u8> {
    let deadline = Instant::now() + WAIT;
    loop {
        let mut mux = None;
        for (stream, bytes) in std::mem::take(&mut phone.messages) {
            match stream {
                STREAM_BRIDGE => *bridge_bytes += bytes.len(),
                STREAM_MUX_CTRL if mux.is_none() => mux = Some(bytes),
                other => phone.messages.push((other, bytes)),
            }
        }
        if let Some(bytes) = mux {
            return bytes;
        }
        assert!(Instant::now() < deadline, "no mux frame arrived");
        phone.step().await;
    }
}

async fn instance_id(phone: &mut Phone) -> String {
    result::<HelloAnswer>(ask(phone, 1, "mux.hello", json!({})).await).instance_id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_machine_answers_mux_control_with_its_providers() {
    let daemon = TestDaemon::start(Options::default()).await;
    let mut phone = pair_lan_phone(&daemon).await;

    let hello: HelloAnswer = result(ask(&mut phone, 1, "mux.hello", json!({})).await);
    assert_eq!(hello.instance_id.len(), 32, "16 random bytes in hex");
    assert_eq!(hello.providers.len(), 1);
    assert_eq!(hello.providers[0].id, "broski");
    assert_eq!(hello.providers[0].state, ProviderState::Connected);

    let state: FullState = result(ask(&mut phone, 2, "mux.subscribe", json!({})).await);
    assert_eq!(state.providers, hello.providers);
    assert!(state.groups.is_empty() && state.terminals.is_empty());

    let refused = ask(&mut phone, 3, "mux.clipboard_set", json!({})).await;
    assert_eq!(refusal(&refused), ErrorKind::Unsupported);

    phone
        .send(
            STREAM_MUX_CTRL,
            &control_frame(br#"{"id":4,"method":"mux.hello"}"#),
        )
        .await;
    let invalid = next_mux(&mut phone, &mut 0).await;
    let invalid = FromMachine::decode(Frame::decode(&invalid).expect("frame").payload);
    assert!(
        matches!(&invalid, Ok(FromMachine::Reply(Reply { id: 4, outcome: Outcome::Error(error) })) if error.kind == ErrorKind::Invalid),
        "a request with a readable id is answered even when malformed: {invalid:?}"
    );

    let short_resize = Frame {
        channel: 8,
        kind: Kind::Resize,
        payload: &[80, 0, 24],
    };
    phone.send(STREAM_MUX_CTRL, &short_resize.encode()).await;
    let typed = Frame {
        channel: 7,
        kind: Kind::Data,
        payload: b"ls\r",
    };
    phone.send(STREAM_MUX_DATA, &typed.encode()).await;
    let closed = next_mux(&mut phone, &mut 0).await;
    let closed = Frame::decode(&closed).expect("frame");
    assert_eq!(
        (closed.channel, closed.kind),
        (7, Kind::Close),
        "a RESIZE of the wrong length is dropped, not answered"
    );
    assert_eq!(
        Closed::decode(closed.payload)
            .expect("a close reason")
            .reason,
        CLOSE_UNSUPPORTED
    );

    let mut second = pair_lan_phone(&daemon).await;
    assert_eq!(
        instance_id(&mut second).await,
        hello.instance_id,
        "one daemon, one instance"
    );
    let other = TestDaemon::start(Options::default()).await;
    let mut third = pair_lan_phone(&other).await;
    assert_ne!(instance_id(&mut third).await, hello.instance_id);

    other.stop().await;
    daemon.stop().await;
}

/// The bridge streams 16 MiB at a phone that asks 50 mux questions one after another. An answer
/// goes to the link ahead of a bridge message still waiting for it, but nothing preempts what the
/// link has already encoded: the bridge messages read before the answer, at most the read gate's
/// 8 MiB, cross first. So an answer can wait for half the flood to cross, never for all of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mux_answers_interleave_with_a_bridge_flood() {
    const FLOOD: usize = 16 * MIB;
    const QUESTIONS: u64 = 50;
    let daemon = TestDaemon::start(Options::default()).await;
    let bridge = ScriptedBridge::start(daemon.bridge_socket.clone()).await;
    bridge.stream(&vec![64 * KIB; FLOOD / (64 * KIB)]);
    let mut phone = pair_lan_phone(&daemon).await;

    let mut bridge_bytes = 0;
    let mut slowest = Duration::ZERO;
    let started = Instant::now();
    for id in 1..=QUESTIONS {
        let asked = Instant::now();
        phone
            .send(STREAM_MUX_CTRL, &request(id, "mux.hello", json!({})))
            .await;
        let answer = next_mux(&mut phone, &mut bridge_bytes).await;
        slowest = slowest.max(asked.elapsed());
        let frame = Frame::decode(&answer).expect("frame");
        assert!(matches!(
            FromMachine::decode(frame.payload),
            Ok(FromMachine::Reply(Reply { id: answered, .. })) if answered == id
        ));
    }
    let answered_at = bridge_bytes;
    let answering = started.elapsed();
    while bridge_bytes < FLOOD {
        assert!(started.elapsed() < WAIT * 3, "the flood never finished");
        for (stream, bytes) in std::mem::take(&mut phone.messages) {
            if stream == STREAM_BRIDGE {
                bridge_bytes += bytes.len();
            }
        }
        phone.step().await;
    }
    let flood = started.elapsed();
    eprintln!(
        "{QUESTIONS} answers in {answering:?} (slowest {slowest:?}) with {} KiB of the flood \
         read; the whole flood took {flood:?}",
        answered_at / KIB
    );
    assert!(
        answered_at < FLOOD,
        "every answer waited for the whole flood ({answering:?} for the answers, {flood:?} for the flood)"
    );
    assert!(
        slowest < flood / 2,
        "an answer took {slowest:?}, longer than half the flood ({flood:?})"
    );

    bridge.stop();
    daemon.stop().await;
}

/// Nested far past the JSON parser's own recursion limit, and still a few KiB: the request names
/// its id, so it is answered `invalid` once; the same nesting with no id is dropped unanswered.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_over_deep_request_is_answered_invalid_once() {
    let daemon = TestDaemon::start(Options::default()).await;
    let mut phone = pair_lan_phone(&daemon).await;
    let nested = format!("{}1{}", r#"{"a":"#.repeat(200), "}".repeat(200));
    let with_id = format!(r#"{{"id":9,"method":"mux.hello","params":{nested}}}"#);
    let without_id = format!(r#"{{"method":"mux.hello","params":{nested}}}"#);
    phone
        .send(STREAM_MUX_CTRL, &control_frame(with_id.as_bytes()))
        .await;
    phone
        .send(STREAM_MUX_CTRL, &control_frame(without_id.as_bytes()))
        .await;

    let refused = next_mux(&mut phone, &mut 0).await;
    let refused = FromMachine::decode(Frame::decode(&refused).expect("frame").payload);
    assert!(
        matches!(&refused, Ok(FromMachine::Reply(Reply { id: 9, outcome: Outcome::Error(error) })) if error.kind == ErrorKind::Invalid),
        "{refused:?}"
    );
    let next = ask(&mut phone, 10, "mux.hello", json!({})).await;
    assert!(matches!(next.outcome, Outcome::Result(_)), "{next:?}");

    daemon.stop().await;
}

/// A prompt too long for one request, past the request bound and past the bound of the machine's
/// own messages: each names its id, so each is answered `invalid` once instead of left to the
/// phone's deadline.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_oversized_request_is_answered_invalid_once() {
    let daemon = TestDaemon::start(Options::default()).await;
    let mut phone = pair_lan_phone(&daemon).await;
    for (id, len) in [(11, MAX_CONTROL_BYTES), (12, MAX_MACHINE_CONTROL_BYTES)] {
        let params = json!({"terminal": "broski/t1", "text": "x".repeat(len), "submit": true});
        let refused = ask(&mut phone, id, "mux.send", params).await;
        assert_eq!(refusal(&refused), ErrorKind::Invalid, "{len} bytes of text");
    }
    let next = ask(&mut phone, 13, "mux.hello", json!({})).await;
    assert!(matches!(next.outcome, Outcome::Result(_)), "{next:?}");
    assert!(
        phone.messages.is_empty(),
        "one answer each: {:?}",
        phone.messages
    );

    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_without_cap_mux_gets_no_mux_traffic_and_keeps_its_bridge() {
    let daemon = TestDaemon::start(Options::default()).await;
    let bridge = ScriptedBridge::start(daemon.bridge_socket.clone()).await;
    bridge.stream(&[100]);
    let mut phone = pair_lan_phone_with_caps(&daemon, 0).await;
    assert_eq!(phone.link.negotiated_caps(), 0);

    phone
        .send(STREAM_MUX_CTRL, &request(1, "mux.hello", json!({})))
        .await;
    phone.send(STREAM_BRIDGE, b"after the mux request").await;
    let (stream, bytes) = phone.next_message(WAIT).await;
    assert_eq!(
        (stream, bytes.len()),
        (STREAM_BRIDGE, 100),
        "the bridge reaches the phone"
    );
    let deadline = Instant::now() + WAIT;
    while !bridge
        .received()
        .iter()
        .any(|frame| frame == "after the mux request")
    {
        assert!(
            Instant::now() < deadline,
            "the bridge never got the phone's frame"
        );
        phone.step().await;
    }
    for _ in 0..10 {
        phone.step().await;
    }
    assert!(
        phone
            .messages
            .iter()
            .all(|(stream, _)| *stream != STREAM_MUX_CTRL),
        "the machine answered on a stream the phone never negotiated: {:?}",
        phone
            .messages
            .iter()
            .map(|(stream, _)| stream)
            .collect::<Vec<_>>()
    );

    bridge.stop();
    daemon.stop().await;
}
