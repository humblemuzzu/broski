//! The hub against a provider the test reports for: merging, numbering, lagging subscribers,
//! switches that persist, stale sinks, the bounds, and providers coming and going.

mod common;

use std::future::poll_fn;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use broski_mux::testing::Scripted;
use broski_mux::{Next, ProviderEvent, SendRequest, Subscription};
use broski_mux_proto::limits::{MAX_MACHINE_CONTROL_BYTES, MAX_TERMINALS};
use broski_mux_proto::{ErrorKind, Event, Group, ProviderState, Reply, SendGate};
use common::scripted::{attach_request, hub_with, terminal};
use common::{decode, next_event, MemorySettings};

fn group(id: &str, name: &str) -> Group {
    Group {
        id: id.into(),
        provider: String::new(),
        name: name.into(),
        cwd: None,
        parent: None,
        order: 0,
    }
}

/// The next `count` events, each checked to bring the state one `seq` further than `seq`.
async fn numbered(events: &mut Subscription, seq: u64, count: u64) -> Vec<Event> {
    let mut seen = Vec::new();
    for next in seq + 1..=seq + count {
        let event = next_event(events).await;
        assert_eq!(event.seq(), Some(next), "events are numbered without gaps");
        seen.push(event);
    }
    seen
}

#[tokio::test]
async fn reports_merge_under_scoped_ids_and_one_gapless_seq() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let (state, mut events) = hub.subscribe();
    assert_eq!(state.providers[0].state, ProviderState::Connected);
    tmux.emit(ProviderEvent::Snapshot {
        groups: vec![group("g1", "work\u{7}")],
        terminals: vec![terminal("%1", "vim"), terminal("%2", "zsh")],
    });
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%2", "zsh"))));
    tmux.emit(ProviderEvent::Removed("%1".into()));

    let seen = numbered(&mut events, state.seq, 4).await;
    let Event::GroupsChanged(groups) = &seen[0] else {
        panic!("{seen:?}")
    };
    assert_eq!(
        (groups.groups[0].id.as_str(), groups.groups[0].name.as_str()),
        ("tmux:default/g1", "work")
    );
    let Event::TerminalUpserted(first) = &seen[1] else {
        panic!("{seen:?}")
    };
    assert_eq!(first.terminal.id, "tmux:default/%1");
    assert_eq!(first.terminal.group.as_deref(), Some("tmux:default/g1"));
    assert!(
        matches!(&seen[3], Event::TerminalRemoved(removed) if removed.terminal == "tmux:default/%1")
    );
    let now = hub.subscribe().0;
    assert_eq!(now.seq, state.seq + 4, "an unchanged upsert is no event");
    let ids: Vec<&str> = now.terminals.iter().map(|t| t.id.as_str()).collect();
    assert_eq!(ids, ["tmux:default/%2"]);
}

#[tokio::test]
async fn a_subscriber_that_falls_behind_is_resynchronised_with_the_whole_state() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let (_, mut events) = hub.subscribe();
    for index in 0..2_000 {
        tmux.emit(ProviderEvent::Upserted(Box::new(terminal(
            "%1",
            &format!("title {index}"),
        ))));
    }
    assert!(matches!(
        poll_fn(|cx| events.poll_next(cx, |_| true)).await,
        Next::Lagged
    ));
    let Event::Resync(state) = decode(&events.resync()) else {
        panic!("a resync")
    };
    assert_eq!(state.terminals[0].title, "title 1999");

    tmux.emit(ProviderEvent::Removed("%1".into()));
    let event = next_event(&mut events).await;
    assert_eq!(
        event.seq(),
        Some(state.seq + 1),
        "the subscription reads on after the resync"
    );
}

#[tokio::test]
async fn a_provider_switched_off_stays_off_across_restarts() {
    let settings = MemorySettings::default();
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], settings.clone()).await;
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));

    hub.set_enabled("tmux:default", false)
        .expect("switched off");
    assert_eq!(tmux.stops.load(Ordering::Relaxed), 1);
    let state = hub.subscribe().0;
    assert_eq!(
        (state.providers[0].state, state.providers[0].enabled),
        (ProviderState::Disabled, false)
    );
    assert!(
        state.terminals.is_empty(),
        "a switched-off provider shows nothing"
    );
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%2", "late"))));
    assert!(
        hub.subscribe().0.terminals.is_empty(),
        "a report from before the switch is dropped"
    );
    let offline = hub
        .attach("tmux:default/%1", attach_request())
        .await
        .err()
        .expect("refused");
    assert_eq!(offline.kind, ErrorKind::ProviderOffline);
    assert!(settings.0.lock().expect("saved").contains("tmux:default"));

    let again = Scripted::new("tmux:default");
    let (restarted, _) = hub_with(&[Arc::clone(&again)], settings.clone()).await;
    assert_eq!(
        again.starts.load(Ordering::Relaxed),
        0,
        "it starts switched off"
    );
    restarted
        .set_enabled("tmux:default", true)
        .expect("switched on");
    assert_eq!(again.starts.load(Ordering::Relaxed), 1);
    assert!(settings.0.lock().expect("saved").is_empty());
    let missing = restarted
        .set_enabled("rex:default", true)
        .expect_err("unknown");
    assert_eq!(missing.kind, ErrorKind::NotFound);
}

/// Off means Broski touches nothing of that server: its source is not asked (no probe, no
/// listing) until a provider of it is switched on again, and what it found stays listed.
#[tokio::test]
async fn a_source_whose_providers_are_all_switched_off_is_not_asked() {
    let tmux = Scripted::new("tmux:default");
    let (hub, found) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let asked = || found.1.load(Ordering::Relaxed);
    assert_eq!(asked(), 1, "asked when the hub starts");
    hub.set_enabled("tmux:default", false)
        .expect("switched off");
    found.0.lock().expect("found").clear();
    hub.rescan().await;
    hub.rescan().await;
    assert_eq!(
        asked(),
        1,
        "a source whose providers are all off is not asked"
    );
    assert_eq!(
        hub.providers().len(),
        1,
        "and its provider stays, to be switched on"
    );

    found.0.lock().expect("found").push(Arc::clone(&tmux));
    hub.set_enabled("tmux:default", true).expect("switched on");
    assert_eq!(tmux.starts.load(Ordering::Relaxed), 2, "it starts at once");
    hub.rescan().await;
    assert_eq!(asked(), 2, "and its source is asked again");
}

#[tokio::test]
async fn a_provider_switched_off_before_the_start_is_found_once() {
    let settings = MemorySettings::default();
    settings
        .0
        .lock()
        .expect("settings")
        .insert("tmux:default".to_owned());
    let tmux = Scripted::new("tmux:default");
    let (hub, found) = hub_with(&[Arc::clone(&tmux)], settings).await;
    hub.rescan().await;
    assert_eq!(
        found.1.load(Ordering::Relaxed),
        1,
        "found once, to be listed"
    );
    assert!(!hub.providers()[0].enabled);
    assert_eq!(tmux.starts.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn an_empty_send_is_refused_before_it_reaches_a_provider() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[tmux], MemorySettings::default()).await;
    let request = SendRequest {
        text: String::new(),
        submit: true,
        gate: SendGate::RespectHuman,
    };
    let refused = hub.send("tmux:default/%1", request).await;
    assert_eq!(refused.expect_err("refused").kind, ErrorKind::Invalid);
}

#[tokio::test]
async fn the_state_never_outgrows_one_message() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    for index in 0..MAX_TERMINALS + 10 {
        tmux.emit(ProviderEvent::Upserted(Box::new(terminal(
            &format!("%{index}"),
            "t",
        ))));
    }
    assert_eq!(
        hub.subscribe().0.terminals.len(),
        MAX_TERMINALS,
        "the count is bounded"
    );

    let wide = Scripted::new("rex:default");
    let (wide_hub, _) = hub_with(&[Arc::clone(&wide)], MemorySettings::default()).await;
    let path = "\u{10348}".repeat(4096);
    for index in 0..400 {
        let mut record = terminal(&format!("b{index}"), &"\u{10348}".repeat(300));
        record.cwd = Some(path.clone());
        wide.emit(ProviderEvent::Upserted(Box::new(record)));
    }
    let state = wide_hub.subscribe().0;
    assert!(
        state.terminals.len() < 400,
        "terminals past the budget are left out"
    );
    assert_eq!(
        state.terminals[0].title.chars().count(),
        256,
        "a title is cut to its bound"
    );
    let reply = Reply::result(u64::MAX, serde_json::to_value(&state).expect("json")).encode();
    assert!(
        reply.len() <= MAX_MACHINE_CONTROL_BYTES,
        "{} bytes",
        reply.len()
    );
}

#[tokio::test]
async fn a_provider_its_source_no_longer_finds_leaves_with_its_terminals() {
    let tmux = Scripted::new("tmux:default");
    let (hub, found) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));
    let (_, mut events) = hub.subscribe();

    found.0.lock().expect("found").clear();
    hub.rescan().await;
    assert!(matches!(
        next_event(&mut events).await,
        Event::TerminalRemoved(_)
    ));
    assert!(
        matches!(next_event(&mut events).await, Event::ProvidersChanged(changed) if changed.providers.is_empty())
    );
    assert_eq!(tmux.stops.load(Ordering::Relaxed), 1);
    let gone = hub
        .attach("tmux:default/%1", attach_request())
        .await
        .err()
        .expect("refused");
    assert_eq!(gone.kind, ErrorKind::NotFound);

    found.0.lock().expect("found").push(Arc::clone(&tmux));
    hub.rescan().await;
    hub.rescan().await;
    assert_eq!(
        tmux.starts.load(Ordering::Relaxed),
        2,
        "found again, started once more"
    );
    assert_eq!(hub.providers().len(), 1);
}

#[tokio::test]
async fn a_sink_from_an_earlier_registration_reports_nowhere() {
    let tmux = Scripted::new("tmux:default");
    let (hub, found) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let old = tmux.sink();

    found.0.lock().expect("found").clear();
    hub.rescan().await;
    found.0.lock().expect("found").push(Arc::clone(&tmux));
    hub.rescan().await;
    assert_eq!(tmux.starts.load(Ordering::Relaxed), 2);

    old.emit(ProviderEvent::Upserted(Box::new(terminal("%9", "stale"))));
    assert!(
        hub.subscribe().0.terminals.is_empty(),
        "a report through the sink of the first registration is dropped"
    );
    tmux.emit(ProviderEvent::Upserted(Box::new(terminal("%1", "zsh"))));
    assert_eq!(hub.subscribe().0.terminals.len(), 1);
}

#[tokio::test]
async fn the_event_log_is_bounded_by_bytes_as_well_as_by_count() {
    let tmux = Scripted::new("tmux:default");
    let (hub, _) = hub_with(&[Arc::clone(&tmux)], MemorySettings::default()).await;
    let wide = |index: usize| {
        let mut record = terminal("%1", &format!("title {index}"));
        record.cwd = Some("\u{10348}".repeat(4_096));
        Box::new(record)
    };
    let (_, mut near) = hub.subscribe();
    for index in 0..200 {
        tmux.emit(ProviderEvent::Upserted(wide(index)));
    }
    for _ in 0..200 {
        next_event(&mut near).await;
    }

    let (_, mut far) = hub.subscribe();
    for index in 0..300 {
        tmux.emit(ProviderEvent::Upserted(wide(index)));
    }
    assert!(
        matches!(
            poll_fn(|cx| far.poll_next(cx, |_| true)).await,
            Next::Lagged
        ),
        "300 events of 16 KiB are past the log's 4 MiB, though under its count"
    );
}
