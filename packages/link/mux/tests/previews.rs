//! The hub's preview reader against a provider that counts its screen reads: never while nobody
//! asked, only after a change, at most once a second each, only from providers that can read a
//! screen, never to a subscription that did not ask, no more once the last one that asked left, and
//! every one again to a subscription resynchronised after it lagged.

mod common;

use std::future::poll_fn;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use broski_mux::testing::Scripted;
use broski_mux::{MuxHub, Next, ProviderEvent, Subscription};
use broski_mux_proto::{Event, ProviderCaps, ProviderState};
use common::scripted::{hub_with, terminal};
use common::{decode, next_previews, MemorySettings};
use tokio::sync::watch;
use tokio::time::sleep;

fn reads(provider: &Scripted) -> usize {
    provider.reads.load(Ordering::Relaxed)
}

fn report_caps(provider: &Scripted, read_screen: bool) {
    provider.emit(ProviderEvent::State {
        state: ProviderState::Connected,
        detail: None,
        caps: ProviderCaps {
            read_screen,
            ..ProviderCaps::default()
        },
    });
}

/// A running hub over `providers`, each reporting one terminal `%1` whose screen reads `screen`.
async fn running(providers: &[Arc<Scripted>], screen: &str) -> (MuxHub, watch::Sender<bool>) {
    let (hub, _) = hub_with(providers, MemorySettings::default()).await;
    for provider in providers {
        *provider.screen.lock().expect("screen") = screen.to_owned();
        provider.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));
    }
    let (stop, shutdown) = watch::channel(false);
    tokio::spawn(hub.clone().run(shutdown));
    (hub, stop)
}

/// Every event the subscription holds now, without waiting for more.
fn drained(subscription: &mut Subscription) -> Vec<Event> {
    let mut cx = Context::from_waker(Waker::noop());
    let mut events = Vec::new();
    while let Poll::Ready(next) = subscription.poll_next(&mut cx, |_| true) {
        match next {
            Next::Event(json) => events.push(decode(&json)),
            Next::Lagged => panic!("the subscription lagged"),
        }
    }
    events
}

#[tokio::test(start_paused = true)]
async fn previews_are_read_only_while_a_subscription_asks_and_only_after_a_change() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _stop) = running(&[Arc::clone(&tmux)], "$ make\n\tok  \n\n\n").await;
    report_caps(&tmux, true);
    let (_, _plain) = hub.subscribe();
    sleep(Duration::from_secs(3)).await;
    assert_eq!(reads(&tmux), 0, "nobody asked for previews");

    let (_, mut watching) = hub.subscribe_previews();
    let previews = next_previews(&mut watching).await;
    assert_eq!(previews.len(), 1);
    assert_eq!(previews[0].terminal, "tmux:default/%1");
    assert_eq!(
        previews[0].text, "$ make\n ok",
        "trailing blank lines and spaces go"
    );
    assert_eq!(reads(&tmux), 1);
    sleep(Duration::from_secs(3)).await;
    assert_eq!(
        reads(&tmux),
        1,
        "a terminal that did not change is not read"
    );

    drop(watching);
    tmux.emit(ProviderEvent::Printed("%1".into()));
    sleep(Duration::from_secs(3)).await;
    assert_eq!(reads(&tmux), 1, "the last subscription that asked left");
}

#[tokio::test(start_paused = true)]
async fn a_terminal_that_prints_on_is_read_once_a_second_and_a_same_screen_is_not_sent_again() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _stop) = running(&[Arc::clone(&tmux)], "$ make").await;
    report_caps(&tmux, true);
    let (_, mut plain) = hub.subscribe();
    let (_, mut watching) = hub.subscribe_previews();
    next_previews(&mut watching).await;

    for _ in 0..30 {
        tmux.emit(ProviderEvent::Printed("%1".into()));
        sleep(Duration::from_millis(100)).await;
    }
    let busy = reads(&tmux) - 1;
    assert!(
        (2..=4).contains(&busy),
        "{busy} reads in 3 s of output: once a second at most"
    );
    assert!(
        drained(&mut watching).is_empty(),
        "a screen that reads the same is not sent again"
    );

    *tmux.screen.lock().expect("screen") = "$ make\nfailed".into();
    tmux.emit(ProviderEvent::Printed("%1".into()));
    assert_eq!(next_previews(&mut watching).await[0].text, "$ make\nfailed");
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "make"))));
    let seen = drained(&mut plain);
    assert!(
        !seen.is_empty() && seen.iter().all(|event| event.seq().is_some()),
        "previews never reach a subscription that did not ask: {seen:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_provider_that_cannot_read_its_screens_is_never_read() {
    let broski = Scripted::new("broski");
    let tmux = Scripted::new("tmux:default");
    let (hub, _stop) = running(&[Arc::clone(&broski), Arc::clone(&tmux)], "ok").await;
    report_caps(&broski, false);
    report_caps(&tmux, true);

    let (_, mut watching) = hub.subscribe_previews();
    let previews = next_previews(&mut watching).await;
    broski.emit(ProviderEvent::Printed("%1".into()));
    sleep(Duration::from_secs(3)).await;
    assert_eq!(
        previews
            .iter()
            .map(|preview| preview.terminal.as_str())
            .collect::<Vec<_>>(),
        vec!["tmux:default/%1"]
    );
    assert_eq!(reads(&broski), 0);
}

#[tokio::test(start_paused = true)]
async fn a_new_subscriber_gets_every_preview_again() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _stop) = running(&[Arc::clone(&tmux)], "idle").await;
    report_caps(&tmux, true);
    let (_, mut first) = hub.subscribe_previews();
    assert_eq!(next_previews(&mut first).await[0].text, "idle");

    let (_, mut second) = hub.subscribe_previews();
    assert_eq!(
        next_previews(&mut second).await[0].text,
        "idle",
        "a screen that did not change still reaches a subscriber that never saw it"
    );
}

#[tokio::test(start_paused = true)]
async fn a_subscriber_resynchronised_after_lagging_gets_every_preview_again() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _stop) = running(&[Arc::clone(&tmux)], "idle").await;
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%2", "zsh"))));
    report_caps(&tmux, true);
    let (_, mut watching) = hub.subscribe_previews();
    assert_eq!(next_previews(&mut watching).await.len(), 2);

    *tmux.screen.lock().expect("screen") = "built".into();
    tmux.emit(ProviderEvent::Printed("%1".into()));
    sleep(Duration::from_secs(2)).await;
    for index in 0..1_100 {
        tmux.emit(ProviderEvent::Upserted(Box::new(terminal(
            "%1",
            &format!("make {index}"),
        ))));
    }
    assert!(
        matches!(
            poll_fn(|cx| watching.poll_next(cx, |_| true)).await,
            Next::Lagged
        ),
        "the previews of %1 went out of the log unread"
    );
    assert!(matches!(decode(&watching.resync()), Event::Resync(_)));

    let mut previews = next_previews(&mut watching).await;
    previews.sort_by(|a, b| a.terminal.cmp(&b.terminal));
    let seen: Vec<(&str, &str)> = previews
        .iter()
        .map(|preview| (preview.terminal.as_str(), preview.text.as_str()))
        .collect();
    assert_eq!(
        seen,
        [("tmux:default/%1", "built"), ("tmux:default/%2", "built")],
        "a preview the subscriber skipped, and one it already had, are both sent again"
    );
}
