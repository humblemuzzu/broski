//! Previews of tmux panes through the hub, against a real tmux server on a private socket.

mod common;

use broski_mux_proto::Event;
use common::next_event;
use common::tmux::{terminal, Tmux};
use tokio::time::Instant;

/// tmux tells no one when a pane prints, so the listing marks the panes whose window printed and
/// the hub reads their screens again: a pane nobody attached to gets a fresh preview.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pane_that_prints_unwatched_gets_a_fresh_preview() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let (_stop, shutdown) = tokio::sync::watch::channel(false);
    tokio::spawn(hub.clone().run(shutdown));
    let pane = tmux.show("test", "#{pane_id}");
    let (_, mut watching) = hub.subscribe_previews();
    tmux.type_line(&pane, "echo pre-$((6*7))-view");
    let deadline = Instant::now() + common::WAIT;
    loop {
        assert!(Instant::now() < deadline, "no fresh preview");
        if let Event::Previews(previews) = next_event(&mut watching).await {
            let fresh = previews.previews.iter().any(|preview| {
                preview.terminal == terminal(&pane) && preview.text.contains("pre-42-view")
            });
            if fresh {
                break;
            }
        }
    }
}
