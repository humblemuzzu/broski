//! Fusion's links through the real daemon: a scripted terminal provider in its hub, a scripted
//! bridge on its feed answering `link_locate` about the process group in front (real jobs, so the
//! daemon reads real groups), and a phone over the real link watching the terminals; and a linked
//! terminal kept quiet for a session the bridge alerts about itself.

mod common;

use std::sync::Arc;

use broski_mux::testing::{Job, Scripted};
use broski_mux_proto::StatusState;
use common::daemon::{Options, TestDaemon};
use common::feed::FakeFeed;
use common::fusion::{durations, in_status, reported, s1, subscribe, Pushing, ID, SILENCE};
use common::phone::Phone;
use common::provider::{scripted, terminal};
use common::scenario::{pair_lan_phone, quick_durations, WAIT};
use serde_json::{json, Value};

async fn linking() -> (TestDaemon, FakeFeed, Phone, Arc<Scripted>) {
    let (provider, sources) = scripted();
    let daemon = TestDaemon::start(Options {
        durations: quick_durations(),
        mux_sources: Some(sources),
        ..Options::default()
    })
    .await;
    let feed = FakeFeed::start(daemon.bridge_socket.clone()).await;
    feed.await_feed(WAIT).await;
    let mut phone = pair_lan_phone(&daemon).await;
    subscribe(&mut phone).await;
    (daemon, feed, phone, provider)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_is_linked_to_the_session_its_process_group_runs_until_another_is_in_front() {
    let (daemon, feed, mut phone, provider) = linking().await;
    let job = Job::start();
    feed.locate(job.group(), "claude-code", "s-1");

    provider
        .snapshot(vec![terminal("t1", Some(job.program), None)])
        .await;
    let asked = feed.await_of_type("link_locate", WAIT).await;
    assert_eq!(
        (&asked["group"], &asked["cwd"], &asked["agent"]),
        (
            &json!(job.group()),
            &json!("/Users/me/src"),
            &json!("claude")
        ),
        "a provider that names a program its launcher started is asked about the launcher's group"
    );
    reported(&mut phone, |terminal| terminal.linked == Some(s1())).await;

    let mut renamed = terminal("t1", Some(job.program), None);
    renamed.title = "renamed".into();
    provider.snapshot(vec![renamed]).await;
    let kept = reported(&mut phone, |terminal| terminal.title == "renamed").await;
    assert_eq!(
        kept.linked,
        Some(s1()),
        "a provider's snapshot keeps the link"
    );

    let other = Job::start();
    provider
        .snapshot(vec![terminal("t1", Some(other.group()), None)])
        .await;
    let replaced = reported(&mut phone, |terminal| {
        terminal.foreground_pid() == Some(other.group())
    })
    .await;
    assert_eq!(
        replaced.linked, None,
        "another program in front ends the link at once"
    );
    let asked = feed.await_of_type("link_locate", WAIT).await;
    assert_eq!(
        asked["group"],
        other.group(),
        "the new group is asked about"
    );

    feed.stop().await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bridge_that_cannot_tell_leaves_the_link_and_only_a_definite_none_ends_it() {
    let (daemon, feed, mut phone, provider) = linking().await;
    let job = Job::start();
    let at = |state, at_ms| vec![terminal("t1", Some(job.group()), Some((state, at_ms)))];
    feed.locate(job.group(), "claude-code", "s-1");
    provider.snapshot(at(StatusState::Working, 1)).await;
    reported(&mut phone, |terminal| terminal.linked == Some(s1())).await;

    feed.cannot_tell(job.group());
    provider.snapshot(at(StatusState::Blocked, 2)).await;
    let asked = feed.await_of_type("link_locate", WAIT).await;
    assert_eq!(asked["group"], job.group());
    tokio::time::sleep(SILENCE).await;

    feed.forget(job.group());
    provider.snapshot(at(StatusState::Working, 3)).await;
    let working = reported(&mut phone, in_status(StatusState::Working, 3)).await;
    assert_eq!(
        working.linked,
        Some(s1()),
        "a bridge that could not tell leaves the link as it was"
    );
    let unlinked = reported(&mut phone, |terminal| terminal.linked.is_none()).await;
    assert!(
        in_status(StatusState::Working, 3)(&unlinked),
        "a bridge that names no session ends it"
    );

    feed.stop().await;
    daemon.stop().await;
}

fn runs(observed: bool) -> Value {
    json!({"type": "link_runs", "at": 0, "runs": [{
        "backend": "claude-code", "sessionId": "s-1", "title": "proj", "phase": "needsYou",
        "startedAt": 0, "observed": observed,
    }]})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_linked_terminal_keeps_quiet_while_and_just_after_the_bridge_reports_its_session() {
    let mut t = Pushing::start(true).await;
    subscribe(&mut t.scenario.phone).await;
    t.status(StatusState::Working, 1).await;
    reported(&mut t.scenario.phone, |terminal| {
        terminal.linked == Some(s1())
    })
    .await;

    assert!(t.scenario.feed.send(runs(true)));
    t.status(StatusState::Blocked, 2).await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        0,
        "the bridge pushes this ask itself"
    );
    assert!(t
        .scenario
        .feed
        .send(json!({"type": "link_runs", "at": 0, "runs": []})));
    t.status(StatusState::Done, 3).await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        0,
        "the bridge pushes this finish itself"
    );

    tokio::time::sleep(durations().reported_memory).await;
    t.status(StatusState::Blocked, 4).await;
    let sent = t.apns.sent.wait(1, WAIT).await;
    let alone = t.opened(&sent[0]);
    assert_eq!(
        (&alone["backend"], &alone["session"], &alone["terminal"]),
        (&json!("claude-code"), &json!("s-1"), &json!(ID)),
        "past the memory the terminal tells it, about its conversation"
    );

    assert!(t.scenario.feed.send(runs(false)));
    t.status(StatusState::Done, 5).await;
    let sent = t.apns.sent.wait(2, WAIT).await;
    assert_eq!(
        t.opened(&sent[1])["kind"],
        "done",
        "a session the bridge only lists, and pushes nothing for, is no reason to keep quiet"
    );
    t.stop().await;
}
