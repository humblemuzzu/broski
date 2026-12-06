use broski_mux_proto::{
    Event, FullState, Preview, Previews, Terminal, TerminalRemoved, TerminalUpserted,
};

use super::model::{Applied, Model};

fn terminal(id: &str, title: &str) -> Terminal {
    Terminal {
        id: id.to_owned(),
        provider: "tmux:default".to_owned(),
        group: None,
        title: title.to_owned(),
        cwd: None,
        cols: 80,
        rows: 24,
        agent: None,
        foreground: None,
        status: None,
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}

fn state(seq: u64, terminals: Vec<Terminal>) -> FullState {
    FullState {
        seq,
        providers: Vec::new(),
        groups: Vec::new(),
        terminals,
    }
}

fn upserted(seq: u64, id: &str, title: &str) -> Event {
    Event::TerminalUpserted(Box::new(TerminalUpserted {
        seq,
        terminal: terminal(id, title),
    }))
}

fn previews(id: &str, text: &str) -> Event {
    Event::Previews(Previews {
        previews: vec![Preview {
            terminal: id.to_owned(),
            text: text.to_owned(),
        }],
    })
}

fn titles(model: &Model, watcher: u64) -> Vec<String> {
    let snapshot = model.snapshot(watcher);
    snapshot
        .terminals
        .into_iter()
        .map(|known| known.title)
        .collect()
}

/// A model with one watcher, subscribed as of `seq` with `terminals`.
fn live(seq: u64, terminals: Vec<Terminal>, previews: bool) -> (Model, u64) {
    let mut model = Model::default();
    let watcher = model.watch();
    model.set_previews(watcher, previews);
    assert!(model.needs_subscribe());
    model.asking(1, previews);
    assert!(model.answered(1, state(seq, terminals)).is_some());
    (model, watcher)
}

/// What applying `event` did, named.
fn apply(model: &mut Model, event: Event) -> String {
    match model.apply(event) {
        Applied::Terminals(ids) => ids.join(","),
        Applied::Other => "other".to_owned(),
        Applied::Gap => "gap".to_owned(),
    }
}

#[test]
fn events_apply_in_seq_order_and_a_gap_asks_for_the_state_again() {
    let mut model = Model::default();
    let watcher = model.watch();
    model.asking(7, false);
    assert_eq!(apply(&mut model, upserted(1, "t/1", "early")), "other");
    let old = model.answered(6, state(4, Vec::new()));
    assert!(old.is_none(), "an older subscription's answer");
    assert!(model
        .answered(7, state(4, vec![terminal("t/1", "zsh")]))
        .is_some());
    assert!(model.snapshot(watcher).live);

    assert_eq!(apply(&mut model, upserted(4, "t/1", "stale")), "other");
    assert_eq!(apply(&mut model, upserted(5, "t/1", "make")), "t/1");
    assert_eq!(apply(&mut model, upserted(7, "t/1", "skipped")), "gap");
    assert!(
        model.needs_subscribe(),
        "a gap makes the subscription again"
    );
    assert_eq!(apply(&mut model, upserted(8, "t/1", "lost")), "other");
    assert_eq!(titles(&model, watcher), ["make"]);
}

#[test]
fn a_resync_replaces_the_state_and_the_events_after_it_apply() {
    let (mut model, watcher) = live(9, vec![terminal("t/1", "vim")], false);
    assert_eq!(apply(&mut model, Event::Resync(state(20, Vec::new()))), "");
    assert!(
        titles(&model, watcher).is_empty(),
        "a resync replaces the state"
    );
    assert_eq!(apply(&mut model, upserted(21, "t/2", "new")), "t/2");
    assert_eq!(titles(&model, watcher), ["new"]);
}

#[test]
fn previews_reach_only_the_workspaces_that_asked_and_leave_with_their_terminal() {
    let (mut model, asked) = live(1, vec![terminal("t/1", "zsh")], true);
    let other = model.watch();
    apply(&mut model, previews("t/1", "$ make"));
    apply(&mut model, previews("t/9", "unknown"));
    let shown = model.snapshot(asked).previews;
    assert_eq!(shown.len(), 1);
    assert_eq!(
        (shown[0].terminal.as_str(), shown[0].text.as_str()),
        ("t/1", "$ make")
    );
    assert!(model.snapshot(other).previews.is_empty());

    model.apply(Event::TerminalRemoved(TerminalRemoved {
        seq: 2,
        terminal: "t/1".to_owned(),
    }));
    assert!(model.snapshot(asked).previews.is_empty());
}

#[test]
fn turning_previews_on_or_off_makes_the_subscription_again_once_it_exists() {
    let mut model = Model::default();
    let watcher = model.watch();
    assert!(
        !model.set_previews(watcher, true),
        "nothing to make again before the first"
    );
    let (mut model, watcher) = live(1, Vec::new(), false);
    assert!(model.set_previews(watcher, true));
    assert!(model.needs_subscribe() && model.previews_wanted());
    model.asking(2, true);
    model.answered(2, state(1, Vec::new()));
    let second = model.watch();
    assert!(!model.set_previews(second, true), "previews are on already");
    assert!(!model.unwatch(watcher), "another workspace still asks");
    assert!(model.unwatch(second), "the last one that asked left");
}
