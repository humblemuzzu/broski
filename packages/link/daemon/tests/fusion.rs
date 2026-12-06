//! Fusion through the real daemon: a scripted terminal provider in its hub, a scripted bridge on
//! its feed, a phone over the real link watching the terminals, and the real relay pushing to a
//! local APNs. Links come from the bridge's `link_locate` answers; pushes from the terminals'
//! statuses, kept quiet for a session the bridge alerts about itself.

mod common;

use std::time::Duration;

use broski_link_daemon::durations::Durations;
use broski_mux_proto::{Event, FullState, HelloAnswer, LinkedSession, StatusState, Terminal};
use broski_relay::limits::Limits;
use common::apns::{ApnsMock, Sent};
use common::daemon::{Options, TestDaemon};
use common::feed::FakeFeed;
use common::mux::{ask, event, result};
use common::phone::Phone;
use common::provider::{terminal, ScriptedProvider};
use common::relay::TestRelay;
use common::scenario::{pair_lan_phone, quick_durations, Scenario, WAIT};
use common::sealed::open_notification;
use serde_json::{json, Value};

const SILENCE: Duration = Duration::from_millis(600);
const ID: &str = "script/t1";

fn durations() -> Durations {
    Durations {
        terminal_alert_grace: Duration::from_millis(100),
        reported_memory: Duration::from_millis(1_500),
        ..quick_durations()
    }
}

async fn subscribe(phone: &mut Phone) -> FullState {
    let _: HelloAnswer = result(ask(phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    result(ask(phone, 2, "mux.subscribe", json!({"previews": false})).await)
}

/// The next report of the test's terminal that `wanted` accepts.
async fn reported(phone: &mut Phone, wanted: impl Fn(&Terminal) -> bool) -> Terminal {
    let Event::TerminalUpserted(upserted) = event(phone, |event| {
        matches!(event, Event::TerminalUpserted(upserted) if upserted.terminal.id == ID && wanted(&upserted.terminal))
    })
    .await
    else {
        unreachable!("only an upsert is taken");
    };
    upserted.terminal
}

fn s1() -> LinkedSession {
    LinkedSession {
        backend: "claude-code".into(),
        session_id: "s-1".into(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_is_linked_to_the_session_the_bridge_names_until_another_program_is_in_front() {
    let (provider, sources) = ScriptedProvider::new();
    let daemon = TestDaemon::start(Options {
        durations: quick_durations(),
        mux_sources: Some(sources),
        ..Options::default()
    })
    .await;
    let feed = FakeFeed::start(daemon.bridge_socket.clone()).await;
    feed.await_feed(WAIT).await;
    feed.locate(4242, "claude-code", "s-1");
    let mut phone = pair_lan_phone(&daemon).await;
    subscribe(&mut phone).await;

    provider
        .snapshot(vec![terminal("t1", Some(4242), None)])
        .await;
    let asked = feed.await_of_type("link_locate", WAIT).await;
    assert_eq!(
        (&asked["pid"], &asked["cwd"], &asked["agent"]),
        (&json!(4242), &json!("/Users/me/src"), &json!("claude"))
    );
    reported(&mut phone, |terminal| terminal.linked == Some(s1())).await;

    let mut renamed = terminal("t1", Some(4242), None);
    renamed.title = "renamed".into();
    provider.snapshot(vec![renamed]).await;
    let kept = reported(&mut phone, |terminal| terminal.title == "renamed").await;
    assert_eq!(
        kept.linked,
        Some(s1()),
        "a provider's snapshot keeps the link"
    );

    provider
        .snapshot(vec![terminal("t1", Some(5555), None)])
        .await;
    let other = reported(&mut phone, |terminal| {
        terminal.foreground_pid() == Some(5555)
    })
    .await;
    assert_eq!(
        other.linked, None,
        "another program in front ends the link at once"
    );
    let asked = feed.await_of_type("link_locate", WAIT).await;
    assert_eq!(asked["pid"], 5555, "the new program is asked about");

    feed.stop().await;
    daemon.stop().await;
}

async fn pushing(linked: bool) -> (Scenario, ApnsMock, std::sync::Arc<ScriptedProvider>) {
    let apns = ApnsMock::start().await;
    let relay = TestRelay::start_with(apns.push_config().await, Limits::default()).await;
    let (provider, sources) = ScriptedProvider::new();
    let scenario = Scenario::start_with(relay, durations(), Some(sources)).await;
    if linked {
        scenario.feed.locate(4242, "claude-code", "s-1");
    }
    (scenario, apns, provider)
}

async fn status(provider: &ScriptedProvider, state: StatusState, at_ms: u64) {
    provider
        .snapshot(vec![terminal("t1", Some(4242), Some((state, at_ms)))])
        .await;
}

fn opened(sent: &Sent, scenario: &Scenario) -> Value {
    open_notification(&sent.data(), &scenario.machine)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_ask_and_finish_of_a_terminal_is_pushed_once_and_a_second_ask_is_its_own() {
    let (scenario, apns, provider) = pushing(false).await;
    status(&provider, StatusState::Working, 1).await;
    status(&provider, StatusState::Blocked, 2).await;
    let sent = apns.sent.wait(1, WAIT).await;
    let first = opened(&sent[0], &scenario);
    assert_eq!(
        (
            &first["kind"],
            &first["backend"],
            &first["session"],
            &first["terminal"]
        ),
        (
            &json!("attention"),
            &json!("terminal"),
            &json!(ID),
            &json!(ID)
        )
    );
    assert_eq!(
        (&first["title"], &first["body"]),
        (&json!("release notes"), &json!("Allow Bash? rm -rf build"))
    );
    let episode = first["request"]
        .as_str()
        .expect("an ask names its episode")
        .to_owned();
    assert_eq!(sent[0].header("apns-collapse-id"), format!("a-{episode}"));

    status(&provider, StatusState::Working, 3).await;
    status(&provider, StatusState::Blocked, 4).await;
    let sent = apns.sent.wait(2, WAIT).await;
    let second = opened(&sent[1], &scenario);
    assert_ne!(
        second["request"],
        json!(episode),
        "a later ask is not swallowed as the first"
    );

    status(&provider, StatusState::Done, 5).await;
    let sent = apns.sent.wait(3, WAIT).await;
    let done = opened(&sent[2], &scenario);
    assert_eq!(
        (&done["kind"], &done["request"]),
        (&json!("done"), &Value::Null)
    );
    assert_eq!(sent[2].header("apns-collapse-id"), format!("d-{ID}"));
    assert_eq!(
        apns.sent.quiet(SILENCE).await,
        3,
        "an iPhone is told nothing when an ask is over, and nothing is pushed twice"
    );
    scenario.stop().await;
}

fn runs(observed: bool) -> Value {
    json!({"type": "link_runs", "at": 0, "runs": [{
        "backend": "claude-code", "sessionId": "s-1", "title": "proj", "phase": "needsYou",
        "startedAt": 0, "observed": observed,
    }]})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linked_terminal_keeps_quiet_while_and_just_after_the_bridge_reports_its_session() {
    let (mut scenario, apns, provider) = pushing(true).await;
    subscribe(&mut scenario.phone).await;
    status(&provider, StatusState::Working, 1).await;
    reported(&mut scenario.phone, |terminal| {
        terminal.linked == Some(s1())
    })
    .await;

    assert!(scenario.feed.send(runs(true)));
    status(&provider, StatusState::Blocked, 2).await;
    assert_eq!(
        apns.sent.quiet(SILENCE).await,
        0,
        "the bridge pushes this ask itself"
    );
    assert!(scenario
        .feed
        .send(json!({"type": "link_runs", "at": 0, "runs": []})));
    status(&provider, StatusState::Done, 3).await;
    assert_eq!(
        apns.sent.quiet(SILENCE).await,
        0,
        "the bridge pushes this finish itself"
    );

    tokio::time::sleep(durations().reported_memory).await;
    status(&provider, StatusState::Blocked, 4).await;
    let sent = apns.sent.wait(1, WAIT).await;
    let alone = opened(&sent[0], &scenario);
    assert_eq!(
        (&alone["backend"], &alone["session"], &alone["terminal"]),
        (&json!("claude-code"), &json!("s-1"), &json!(ID)),
        "past the memory the terminal tells it, about its conversation"
    );

    assert!(scenario.feed.send(runs(false)));
    status(&provider, StatusState::Done, 5).await;
    let sent = apns.sent.wait(2, WAIT).await;
    assert_eq!(
        opened(&sent[1], &scenario)["kind"],
        "done",
        "a session the bridge only lists, and pushes nothing for, is no reason to keep quiet"
    );
    scenario.stop().await;
}
