//! What a fresh link session does to the requests its device asked before it, through the real
//! daemon and link with a scripted provider that holds its calls back while the link starts over:
//! a change the person asked of the Mac (a close) runs to its end and only its answer is dropped, a
//! read is dropped whole, and the device's `MAX_IN_FLIGHT` holds across its sessions, so a
//! reconnect loop cannot pile work up on the Mac.

mod common;

use std::ops::Range;
use std::sync::{Arc, PoisonError};
use std::time::Duration;

use broski_link_core::{Link, CONFIG, STREAM_MUX_CTRL};
use broski_mux::testing::Scripted;
use broski_mux_proto::limits::MAX_IN_FLIGHT;
use broski_mux_proto::{ErrorKind, Event, FullState, HelloAnswer, Outcome, ReadAnswer};
use common::daemon::{Options, TestDaemon};
use common::fusion::ID;
use common::mux::{ask, event, idle, refusal, replies, reply, request, result, WAIT};
use common::phone::Phone;
use common::provider::{scripted, terminal};
use common::scenario::pair_lan_phone;
use serde_json::{json, Value};
use tokio::time::Instant;

/// Long enough for an answer on its way to reach the phone.
const SETTLE: Duration = Duration::from_millis(300);

async fn start() -> (TestDaemon, Phone, Arc<Scripted>) {
    let (provider, sources) = scripted();
    let options = Options {
        mux_sources: Some(sources),
        ..Options::default()
    };
    let daemon = TestDaemon::start(options).await;
    let phone = pair_lan_phone(&daemon).await;
    provider.snapshot(vec![terminal("t1", None, None)]).await;
    (daemon, phone, provider)
}

/// The phone's link starts over in a new session, which has seen nothing of the old one.
async fn fresh_session(phone: &mut Phone, daemon: &TestDaemon) {
    phone.link = Link::client(CONFIG);
    assert_eq!(
        phone.connect_lan(daemon.lan(), WAIT).await,
        Some(false),
        "a fresh session"
    );
    phone.messages.clear();
}

/// Steps the phone's link until the daemon's work makes `done` true.
async fn until(phone: &mut Phone, what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !done() {
        assert!(Instant::now() < deadline, "{what}");
        phone.step().await;
    }
}

async fn send_all(phone: &mut Phone, ids: Range<u64>, method: &str, params: &Value) {
    for id in ids {
        phone
            .send(STREAM_MUX_CTRL, &request(id, method, params.clone()))
            .await;
    }
}

fn close() -> Value {
    json!({"terminal": ID})
}

fn read() -> Value {
    json!({"terminal": ID, "lines": 0})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_close_asked_just_before_a_fresh_session_still_closes_and_answers_no_one() {
    const CLOSE: u64 = 7;
    let (daemon, mut phone, provider) = start().await;
    provider.hold();
    phone
        .send(STREAM_MUX_CTRL, &request(CLOSE, "mux.close", close()))
        .await;
    until(&mut phone, "the close never reached the provider", || {
        provider.waiting() == 1
    })
    .await;

    fresh_session(&mut phone, &daemon).await;
    let state: FullState = result(ask(&mut phone, 1, "mux.subscribe", json!({})).await);
    assert!(
        state.terminals.iter().any(|listed| listed.id == ID),
        "the close is still under way"
    );
    provider.let_through();
    event(
        &mut phone,
        |event| matches!(event, Event::TerminalRemoved(removed) if removed.terminal == ID),
    )
    .await;
    let closes = provider
        .closes
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    assert_eq!(closes, ["t1"], "the provider closed the terminal once");
    let state: FullState = result(ask(&mut phone, 2, "mux.subscribe", json!({})).await);
    assert!(state.terminals.is_empty(), "the hub lists it no more");

    idle(&mut phone, SETTLE).await;
    assert_eq!(
        replies(&phone, CLOSE),
        0,
        "the old session's answer never reaches the new one"
    );
    let _: HelloAnswer = result(ask(&mut phone, CLOSE, "mux.hello", json!({})).await);
    idle(&mut phone, SETTLE).await;
    assert_eq!(
        replies(&phone, CLOSE),
        0,
        "the id the new session took again is answered once, by its own request"
    );

    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_asked_just_before_a_fresh_session_is_dropped_with_it() {
    const READ: u64 = 7;
    let (daemon, mut phone, provider) = start().await;
    provider.hold();
    phone
        .send(STREAM_MUX_CTRL, &request(READ, "mux.read", read()))
        .await;
    until(&mut phone, "the read never reached the provider", || {
        provider.waiting() == 1
    })
    .await;

    fresh_session(&mut phone, &daemon).await;
    until(&mut phone, "the read went on without its session", || {
        provider.waiting() == 0
    })
    .await;
    provider.let_through();
    idle(&mut phone, SETTLE).await;
    assert_eq!(replies(&phone, READ), 0, "nothing answers it");

    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_daemons_shutdown_ends_a_change_its_session_left() {
    let (daemon, mut phone, provider) = start().await;
    provider.hold();
    phone
        .send(STREAM_MUX_CTRL, &request(7, "mux.close", close()))
        .await;
    until(&mut phone, "the close never reached the provider", || {
        provider.waiting() == 1
    })
    .await;
    fresh_session(&mut phone, &daemon).await;

    daemon.stop().await;
    let deadline = Instant::now() + WAIT;
    while provider.waiting() > 0 {
        assert!(Instant::now() < deadline, "the change outlived the daemon");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Closes held in one session still count in the next ones until they end; reads there are
/// refused as well. Once the closes end, the device's requests are taken again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_device_holds_at_most_max_in_flight_requests_across_a_reconnect_loop() {
    const FIRST: Range<u64> = 1_000..1_040;
    const SECOND: Range<u64> = 2_000..2_030;
    let (daemon, mut phone, provider) = start().await;
    provider.hold();
    send_all(&mut phone, FIRST, "mux.close", &close()).await;
    until(
        &mut phone,
        "the first closes never reached the provider",
        || provider.waiting() == FIRST.count(),
    )
    .await;

    fresh_session(&mut phone, &daemon).await;
    send_all(&mut phone, SECOND, "mux.close", &close()).await;
    let admitted = (MAX_IN_FLIGHT - FIRST.count()) as u64;
    for id in SECOND.start + admitted..SECOND.end {
        assert_eq!(refusal(&reply(&mut phone, id).await), ErrorKind::Capacity);
    }
    until(&mut phone, "the second session's closes never ran", || {
        provider.waiting() == MAX_IN_FLIGHT
    })
    .await;
    assert!(
        (SECOND.start..SECOND.start + admitted).all(|id| replies(&phone, id) == 0),
        "a held close is not answered"
    );

    for round in 0..3 {
        fresh_session(&mut phone, &daemon).await;
        let refused = ask(&mut phone, 3_000 + round, "mux.read", read()).await;
        assert_eq!(refusal(&refused), ErrorKind::Capacity, "round {round}");
    }
    assert_eq!(provider.waiting(), MAX_IN_FLIGHT, "no session added work");

    provider.let_through();
    let answered = taken_again(&mut phone).await;
    assert_eq!(answered.text, "");
    idle(&mut phone, SETTLE).await;
    assert!(
        FIRST.chain(SECOND).all(|id| replies(&phone, id) == 0),
        "no answer of an older session reaches the newest"
    );

    daemon.stop().await;
}

/// A read asked until the device has room for it again, as its closes end.
async fn taken_again(phone: &mut Phone) -> ReadAnswer {
    let deadline = Instant::now() + WAIT;
    let mut id = 4_000;
    loop {
        let reply = ask(phone, id, "mux.read", read()).await;
        match &reply.outcome {
            Outcome::Error(error) if error.kind == ErrorKind::Capacity => {}
            _ => return result(reply),
        }
        assert!(Instant::now() < deadline, "the device never had room again");
        id += 1;
    }
}
