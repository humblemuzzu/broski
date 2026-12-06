//! Fusion's pushes through the real daemon: a scripted terminal provider's statuses pushed through
//! the real relay to a local APNs, only for a status the daemon saw begin, across a restart of the
//! daemon, a provider losing sight of its terminals, and a provider switched off and on.

mod common;

use broski_mux_proto::StatusState;
use common::fusion::{subscribe, Pushing, ID, SILENCE};
use common::provider::scripted;
use common::scenario::WAIT;
use serde_json::{json, Value};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_ask_and_finish_of_a_terminal_is_pushed_once_and_a_second_ask_is_its_own() {
    let t = Pushing::start(false).await;
    t.status(StatusState::Working, 1).await;
    t.status(StatusState::Blocked, 2).await;
    let sent = t.apns.sent.wait(1, WAIT).await;
    let first = t.opened(&sent[0]);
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

    t.status(StatusState::Working, 3).await;
    t.status(StatusState::Blocked, 4).await;
    let sent = t.apns.sent.wait(2, WAIT).await;
    let second = t.opened(&sent[1]);
    assert_ne!(
        second["request"],
        json!(episode),
        "a later ask is not swallowed as the first"
    );

    t.status(StatusState::Done, 5).await;
    let sent = t.apns.sent.wait(3, WAIT).await;
    let done = t.opened(&sent[2]);
    assert_eq!(
        (&done["kind"], &done["request"]),
        (&json!("done"), &Value::Null)
    );
    assert_eq!(sent[2].header("apns-collapse-id"), format!("d-{ID}"));
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        3,
        "an iPhone is told nothing when an ask is over, and nothing is pushed twice"
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_status_a_terminal_arrives_in_is_not_pushed() {
    let t = Pushing::start(false).await;
    let done = t.terminal("t1", StatusState::Done, 1);
    let failed = t.terminal("t2", StatusState::Error, 1);
    let blocked = t.terminal("t3", StatusState::Blocked, 1);
    t.provider.snapshot(vec![done, failed, blocked]).await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        0,
        "what a terminal was doing before the daemon saw it is no news"
    );

    t.status(StatusState::Working, 2).await;
    t.status(StatusState::Blocked, 3).await;
    let sent = t.apns.sent.wait(1, WAIT).await;
    assert_eq!(
        t.opened(&sent[0])["kind"],
        "attention",
        "what begins after is"
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restarted_daemon_pushes_nothing_for_the_statuses_it_finds() {
    let mut t = Pushing::start(false).await;
    t.status(StatusState::Working, 1).await;
    t.status(StatusState::Blocked, 2).await;
    t.apns.sent.wait(1, WAIT).await;

    let (provider, sources) = scripted();
    t.scenario.restart_daemon(sources).await;
    t.provider = provider;
    let still_asking = t.terminal("t1", StatusState::Blocked, 2);
    let finished = t.terminal("t2", StatusState::Done, 1);
    t.provider.snapshot(vec![still_asking, finished]).await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        1,
        "the ask already pushed is not pushed again, nor the finish before the restart"
    );

    t.status(StatusState::Done, 3).await;
    let sent = t.apns.sent.wait(2, WAIT).await;
    assert_eq!(
        t.opened(&sent[1])["kind"],
        "done",
        "the restarted daemon pushes what begins after it"
    );
    t.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_its_provider_lost_sight_of_is_pushed_only_what_began_meanwhile() {
    let mut t = Pushing::start(false).await;
    subscribe(&mut t.scenario.phone).await;
    t.status(StatusState::Working, 1).await;
    t.status(StatusState::Blocked, 2).await;
    t.apns.sent.wait(1, WAIT).await;

    t.lose_sight().await;
    t.regain_sight(vec![t.terminal("t1", StatusState::Blocked, 2)])
        .await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        1,
        "a terminal back in the ask it went in is not asked about again"
    );

    t.lose_sight().await;
    t.regain_sight(vec![t.terminal("t1", StatusState::Done, 5)])
        .await;
    let sent = t.apns.sent.wait(2, WAIT).await;
    assert_eq!(
        t.opened(&sent[1])["kind"],
        "done",
        "a finish while the provider could not see it is news"
    );

    t.switch(3, false).await;
    t.switch(4, true).await;
    t.status(StatusState::Error, 7).await;
    assert_eq!(
        t.apns.sent.quiet(SILENCE).await,
        2,
        "a provider switched on again starts from nothing: what it lists is new"
    );
    t.status(StatusState::Working, 8).await;
    t.status(StatusState::Blocked, 9).await;
    let sent = t.apns.sent.wait(3, WAIT).await;
    assert_eq!(t.opened(&sent[2])["kind"], "attention");
    t.stop().await;
}
