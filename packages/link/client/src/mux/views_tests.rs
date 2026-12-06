use std::time::Duration;

use broski_mux_proto::{
    AttachAnswer, AttachMode, Closed, ErrorKind, Resize, CLOSE_PROVIDER_GONE, CLOSE_UNSUPPORTED,
};
use tokio::time::Instant;

use super::queue::Taken;
use super::view::MuxTerminalUpdate;
use super::views::{ChannelItem, Effect, TakeView, Views};
use crate::attach::RETRY_WINDOW;
use crate::error::ClientError;

const TERMINAL: &str = "rex:default/block:b1";

fn closed(reason: &str) -> ChannelItem {
    ChannelItem::Closed(Closed {
        reason: reason.to_owned(),
        exit_code: None,
        signal: None,
    })
}

fn refused(kind: ErrorKind) -> Result<AttachAnswer, ClientError> {
    Err(ClientError::Mux {
        kind,
        detail: "refused".to_owned(),
    })
}

const SIZE: Resize = Resize {
    cols: 100,
    rows: 30,
    cell_w_px: 8,
    cell_h_px: 16,
};

fn opened() -> (Views, u64) {
    let mut views = Views::default();
    let key = views
        .open(TERMINAL.to_owned(), AttachMode::Passive, SIZE)
        .expect("a view");
    (views, key)
}

/// Attaches the view on `channel` with request `request`, as the machine's answer does.
fn attach(views: &mut Views, key: u64, request: u64, channel: u32, now: Instant) -> Effect {
    views.get_mut(key).expect("the view").attaching(request);
    let answer = Ok(AttachAnswer {
        channel,
        cols: 120,
        rows: 40,
        leads: false,
    });
    views.attached(key, request, answer, true, now)
}

fn needs_attach(views: &mut Views, key: u64) -> bool {
    views.get_mut(key).is_some_and(|view| view.needs_attach())
}

/// What the UI is handed now, until it would wait.
fn updates(views: &mut Views, key: u64) -> Vec<MuxTerminalUpdate> {
    let mut updates = Vec::new();
    while let TakeView::Taken(Taken::Update(update)) = views.take(key) {
        updates.push(update);
    }
    updates
}

fn closed_update(reason: &str) -> MuxTerminalUpdate {
    MuxTerminalUpdate::Closed {
        reason: reason.to_owned(),
        exit_code: None,
        signal: None,
    }
}

#[test]
fn a_terminal_the_machine_cannot_stream_ends_the_view_without_attaching_again() {
    let (mut views, key) = opened();
    let now = Instant::now();
    attach(&mut views, key, 1, 1, now);
    updates(&mut views, key);

    assert_eq!(
        views.on_channel(1, closed(CLOSE_UNSUPPORTED), now),
        Effect::Nothing
    );
    assert!(!needs_attach(&mut views, key));
    assert_eq!(updates(&mut views, key), [closed_update(CLOSE_UNSUPPORTED)]);
}

#[test]
fn a_view_whose_provider_went_away_attaches_again_once_it_is_back() {
    let (mut views, key) = opened();
    let now = Instant::now();
    attach(&mut views, key, 1, 1, now);
    updates(&mut views, key);

    let second = Duration::from_secs(1);
    assert_eq!(
        views.on_channel(1, closed(CLOSE_PROVIDER_GONE), now),
        Effect::AttachAfter(key, second)
    );
    assert_eq!(
        updates(&mut views, key),
        [MuxTerminalUpdate::Reattaching],
        "nothing ends the view, and the UI knows it attaches again"
    );
    assert!(!needs_attach(&mut views, key), "it waits out the pause");
    assert!(views.wake(key));
    assert!(needs_attach(&mut views, key));

    views.get_mut(key).expect("the view").attaching(2);
    let offline = refused(ErrorKind::ProviderOffline);
    assert_eq!(
        views.attached(key, 2, offline, false, now),
        Effect::AttachAfter(key, second * 2),
        "the provider is not back yet"
    );
    assert!(views.wake(key));
    views.get_mut(key).expect("the view").attaching(3);
    assert_eq!(
        views.attached(key, 3, refused(ErrorKind::NotFound), false, now),
        Effect::AttachAfter(key, second * 4),
        "the hub does not run the provider: its source has not found it again yet"
    );
    assert!(views.wake(key));
    assert_eq!(attach(&mut views, key, 4, 2, now), Effect::Nothing);
    assert!(matches!(
        updates(&mut views, key).as_slice(),
        [MuxTerminalUpdate::SizeControl { .. }]
    ));
}

#[test]
fn a_terminal_its_provider_came_back_without_ends_the_view() {
    let (mut views, key) = opened();
    let now = Instant::now();
    attach(&mut views, key, 1, 1, now);
    updates(&mut views, key);
    views.on_channel(1, closed(CLOSE_PROVIDER_GONE), now);
    views.wake(key);

    views.get_mut(key).expect("the view").attaching(2);
    assert_eq!(
        views.attached(key, 2, refused(ErrorKind::NotFound), true, now),
        Effect::Nothing
    );
    assert!(matches!(
        updates(&mut views, key).as_slice(),
        [
            MuxTerminalUpdate::Reattaching,
            MuxTerminalUpdate::Failed { .. }
        ]
    ));
}

#[test]
fn a_provider_that_keeps_closing_is_attached_again_ever_more_slowly_then_given_up() {
    let (mut views, key) = opened();
    let start = Instant::now();
    let mut now = start;
    let mut pauses = Vec::new();
    for request in 1.. {
        assert_eq!(attach(&mut views, key, request, 1, now), Effect::Nothing);
        updates(&mut views, key);
        match views.on_channel(1, closed(CLOSE_PROVIDER_GONE), now) {
            Effect::AttachAfter(_, pause) => {
                pauses.push(pause.as_secs());
                now += pause;
                assert!(views.wake(key));
            }
            Effect::Nothing => break,
            Effect::Release(_) => panic!("no channel to let go"),
        }
    }
    assert_eq!(pauses[..7], [1, 2, 4, 8, 16, 30, 30]);
    assert!(
        now.duration_since(start) >= RETRY_WINDOW && pauses.len() < 20,
        "{} attaches in {:?}",
        pauses.len(),
        now.duration_since(start)
    );
    assert_eq!(
        updates(&mut views, key),
        [closed_update(CLOSE_PROVIDER_GONE)]
    );
    assert!(!needs_attach(&mut views, key));
}

#[test]
fn a_channel_that_stayed_open_starts_the_next_run_of_attaches_over() {
    let (mut views, key) = opened();
    let mut now = Instant::now();
    attach(&mut views, key, 1, 1, now);
    let first = views.on_channel(1, closed(CLOSE_PROVIDER_GONE), now);
    assert_eq!(first, Effect::AttachAfter(key, Duration::from_secs(1)));
    views.wake(key);
    now += Duration::from_secs(1);
    attach(&mut views, key, 2, 1, now);

    now += Duration::from_secs(60);
    assert_eq!(
        views.on_channel(1, closed(CLOSE_PROVIDER_GONE), now),
        Effect::AttachAfter(key, Duration::from_secs(1))
    );
}

#[test]
fn a_view_whose_channels_the_machine_let_go_says_it_attaches_again() {
    let (mut views, attached) = opened();
    let now = Instant::now();
    attach(&mut views, attached, 1, 1, now);
    updates(&mut views, attached);
    let attaching = views
        .open(TERMINAL.to_owned(), AttachMode::Passive, SIZE)
        .expect("a second view");
    views.get_mut(attaching).expect("the view").attaching(2);

    views.lost();
    assert_eq!(
        updates(&mut views, attached),
        [MuxTerminalUpdate::Reattaching]
    );
    assert!(
        updates(&mut views, attaching).is_empty(),
        "a view never attached has no attach to lose"
    );
    assert!(needs_attach(&mut views, attached) && needs_attach(&mut views, attaching));
    attach(&mut views, attached, 3, 2, now);
    assert!(matches!(
        updates(&mut views, attached).as_slice(),
        [MuxTerminalUpdate::SizeControl { .. }]
    ));
}
