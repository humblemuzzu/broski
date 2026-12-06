use broski_mux_proto::{LinkedSession, Status, StatusState, Terminal};

use super::*;

fn terminal(status: Option<(StatusState, u64, &str)>) -> Terminal {
    Terminal {
        id: "herdr-core:default/t1fs".into(),
        provider: "herdr-core:default".into(),
        group: None,
        title: "release notes".into(),
        cwd: None,
        cols: 80,
        rows: 24,
        agent: Some("claude".into()),
        foreground: None,
        status: status.map(|(state, at_ms, msg)| Status {
            state,
            kind: None,
            progress: None,
            app: None,
            title: None,
            msg: Some(msg.into()),
            at_ms,
        }),
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}

fn change(before: Option<Terminal>, after: Option<Terminal>) -> TerminalChange {
    TerminalChange { before, after }
}

#[test]
fn entering_blocked_done_or_error_alerts_and_a_new_message_in_the_same_status_does_not() {
    let working = terminal(Some((StatusState::Working, 1, "thinking")));
    let blocked = terminal(Some((StatusState::Blocked, 2, "Allow Bash? rm -rf build")));
    let asked = alert(&change(Some(working), Some(blocked.clone()))).expect("an ask alerts");
    assert_eq!(asked.kind, Kind::Attention);
    assert_eq!(
        (asked.title.as_str(), asked.body.as_str()),
        ("release notes", "Allow Bash? rm -rf build")
    );
    assert!(asked.episode.starts_with("t-") && asked.episode.len() <= 40);

    let reworded = terminal(Some((StatusState::Blocked, 2, "Allow Bash? (y/n)")));
    assert_eq!(alert(&change(Some(blocked.clone()), Some(reworded))), None);

    let done = alert(&change(
        Some(blocked),
        Some(terminal(Some((StatusState::Done, 3, "")))),
    ))
    .expect("a finish alerts");
    assert_eq!((done.kind, done.body.as_str()), (Kind::Done, "Finished"));
    let failed = terminal(Some((StatusState::Error, 4, "rate limited")));
    assert_eq!(
        alert(&change(Some(terminal(None)), Some(failed))).map(|alert| alert.kind),
        Some(Kind::Failed)
    );
    let idle = terminal(Some((StatusState::Idle, 5, "")));
    assert_eq!(alert(&change(Some(terminal(None)), Some(idle))), None);
}

#[test]
fn only_an_episode_the_daemon_sees_begin_alerts() {
    let blocked = terminal(Some((StatusState::Blocked, 2, "Allow?")));
    assert_eq!(
        alert(&change(None, Some(blocked.clone()))),
        None,
        "a terminal new to the daemon arrives in a status that began unseen"
    );
    assert_eq!(
        alert(&change(Some(blocked.clone()), Some(blocked.clone()))),
        None,
        "one its provider lost sight of comes back in the episode it went in"
    );
    let done = terminal(Some((StatusState::Done, 5, "")));
    assert_eq!(
        alert(&change(Some(blocked.clone()), Some(done.clone()))).map(|alert| alert.kind),
        Some(Kind::Done),
        "an episode that began while its provider could not see it is news"
    );
    assert_eq!(
        alert(&change(Some(done), Some(blocked))),
        None,
        "an episode older than the one seen last is history"
    );
}

#[test]
fn leaving_an_ask_names_the_episode_its_alert_carried_and_a_second_ask_is_another_episode() {
    let first = terminal(Some((StatusState::Blocked, 10, "Allow?")));
    let asked = alert(&change(Some(terminal(None)), Some(first.clone()))).expect("alerts");
    let answered = terminal(Some((StatusState::Working, 11, "")));
    assert_eq!(
        unblocked(&change(Some(first.clone()), Some(answered.clone()))),
        Some(asked.episode.clone())
    );
    assert_eq!(
        unblocked(&change(Some(first.clone()), None)),
        Some(asked.episode.clone())
    );
    assert_eq!(
        unblocked(&change(Some(answered.clone()), Some(first.clone()))),
        None
    );

    let second = terminal(Some((StatusState::Blocked, 12, "Allow?")));
    let again = alert(&change(Some(answered), Some(second))).expect("alerts");
    assert_ne!(
        again.episode, asked.episode,
        "a later ask is never mistaken for the first"
    );
    assert_eq!(current(&first), Some(asked.episode));
}

#[test]
fn a_push_names_the_linked_conversation_else_the_terminal_and_its_resolve_matches_it() {
    let asked = alert(&change(
        Some(terminal(None)),
        Some(terminal(Some((StatusState::Blocked, 7, "Allow?")))),
    ))
    .expect("alerts");
    let alone = event(&asked, None);
    assert_eq!(
        (alone.backend, alone.session),
        (TERMINAL_BACKEND, "herdr-core:default/t1fs")
    );
    assert_eq!(alone.request, Some(asked.episode.as_str()));
    assert_eq!(alone.terminal, Some("herdr-core:default/t1fs"));

    let linked = LinkedSession {
        backend: "claude-code".into(),
        session_id: "s-1".into(),
    };
    let about = event(&asked, Some(&linked));
    assert_eq!((about.backend, about.session), ("claude-code", "s-1"));
    let sent = sent(&asked, Some(&linked));
    let resolve = resolved(&sent, 8);
    assert_eq!(
        resolve.collapse(),
        about.collapse(),
        "the resolve replaces the alert it answers"
    );
    assert_eq!((resolve.backend, resolve.session), ("claude-code", "s-1"));
    assert_eq!(resolve.terminal, Some("herdr-core:default/t1fs"));

    let done = alert(&change(
        Some(terminal(None)),
        Some(terminal(Some((StatusState::Done, 9, "ok")))),
    ))
    .expect("alerts");
    assert_eq!(event(&done, None).request, None, "a finish answers nothing");
}
