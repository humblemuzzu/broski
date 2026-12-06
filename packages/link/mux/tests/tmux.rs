//! tmux through the hub, against a real tmux server on a private socket: what it lists, watching
//! a pane byte for byte, opening and closing panes. Sending is in `tmux_send.rs`.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, Attached, CreateRequest, Downstream, MuxHub, Upstream};
use broski_mux_proto::{AttachMode, ProviderKind, Resize, CLOSE_CLOSED};
use common::next_item;
use common::tmux::{read_bytes_until, terminal, until, until_state, Tmux, PROVIDER};

fn grid(cols: u16, rows: u16) -> Resize {
    Resize {
        cols,
        rows,
        cell_w_px: 8,
        cell_h_px: 16,
    }
}

async fn attach(hub: &MuxHub, pane: &str, mode: AttachMode, cols: u16, rows: u16) -> Attached {
    let request = AttachRequest {
        mode,
        size: grid(cols, rows),
        facts: None,
    };
    let attachment = hub
        .attach(&terminal(pane), request)
        .await
        .expect("attached");
    attachment.attached
}

/// The paint a channel starts with, its reset counting it exactly.
async fn painted(viewer: &mut Attached, cols: u16, rows: u16) -> Vec<u8> {
    let Downstream::Reset(reset) = next_item(&mut viewer.feed).await else {
        panic!("a channel starts with a repaint");
    };
    let mut painted = Vec::new();
    while painted.len() < reset.history_bytes as usize {
        match next_item(&mut viewer.feed).await {
            Downstream::Output(bytes) => painted.extend_from_slice(&bytes),
            Downstream::SizeControl(size) => {
                assert_eq!(
                    (size.cols, size.rows, size.phone_leads),
                    (cols, rows, false)
                )
            }
            other => panic!("{other:?} inside the paint"),
        }
    }
    assert_eq!(
        painted.len(),
        reset.history_bytes as usize,
        "the reset counts the paint exactly"
    );
    painted
}

fn create(
    cwd: &std::path::Path,
    group: Option<String>,
    argv: Option<Vec<String>>,
) -> CreateRequest {
    CreateRequest {
        cwd: cwd.to_string_lossy().into_owned(),
        argv,
        group,
    }
}

/// The pane id a terminal id names.
fn pane_of(terminal: &str) -> String {
    let pane = terminal.strip_prefix(&format!("{PROVIDER}/"));
    pane.expect("a tmux id").to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_server_is_listed_as_sessions_windows_and_panes() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let state = until_state(&hub, |state| !state.terminals.is_empty()).await;
    let provider = state
        .providers
        .iter()
        .find(|p| p.id == PROVIDER)
        .expect("tmux");
    assert_eq!(provider.kind, ProviderKind::Tmux);
    let caps = provider.caps;
    assert!(
        caps.passive_attach && caps.size_control && caps.atomic_send && caps.groups && caps.create
    );
    assert!(!caps.automatic_input && !caps.status && !caps.undo_close);

    let pane = tmux.show("test", "#{pane_id}");
    let session = tmux.show("test", "#{session_id}");
    let window = tmux.show("test", "#{window_id}");
    let shell = &state.terminals[0];
    assert_eq!(shell.id, terminal(&pane));
    assert_eq!(shell.group.as_deref(), Some(terminal(&window).as_str()));
    assert_eq!((shell.cols, shell.rows), (120, 40));
    let foreground = shell.foreground.as_ref().expect("what runs in the pane");
    assert_eq!(foreground.name, tmux.show(&pane, "#{pane_current_command}"));
    assert!(foreground.pid.is_some(), "the foreground's pid");
    let window_group = state
        .groups
        .iter()
        .find(|g| g.id == terminal(&window))
        .expect("the window");
    assert_eq!(
        window_group.parent.as_deref(),
        Some(terminal(&session).as_str())
    );
    let session_group = state
        .groups
        .iter()
        .find(|g| g.id == terminal(&session))
        .expect("the session");
    assert_eq!(session_group.name, "test");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn new_panes_are_listed_and_a_server_without_sessions_leaves() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    until_state(&hub, |state| state.terminals.len() == 1).await;
    tmux.run(&["new-window", "-d", "-t", "test", "-n", "second"]);
    tmux.run(&["split-window", "-d", "-t", "test:second"]);
    let state = until_state(&hub, |state| state.terminals.len() == 3).await;
    assert!(state.groups.iter().any(|group| group.name == "second"));

    tmux.run(&["kill-server"]);
    hub.rescan().await;
    let state = until_state(&hub, |state| state.terminals.is_empty()).await;
    assert!(
        state
            .providers
            .iter()
            .all(|provider| provider.id != PROVIDER),
        "a server with no session is no provider"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_passive_attach_starts_with_the_screen_and_an_observer_never_types() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive, 50, 20).await;
    assert_eq!((viewer.cols, viewer.rows, viewer.leads), (120, 40, false));
    let painted = painted(&mut viewer, 120, 40).await;
    assert!(
        String::from_utf8_lossy(&painted).contains("$ "),
        "the prompt is painted"
    );

    let mut observer = attach(&hub, &pane, AttachMode::Observe, 50, 20).await;
    let refused = observer.input.send(Upstream::Input(b"x".to_vec()));
    assert!(refused.is_err(), "an observer never types");
    assert!(matches!(
        next_item(&mut observer.feed).await,
        Downstream::Reset(_)
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_passive_attach_watches_every_byte_without_resizing() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive, 50, 20).await;
    painted(&mut viewer, 120, 40).await;
    viewer
        .input
        .send(Upstream::Resize(grid(50, 20)))
        .expect("kept");
    let script = "printf 'S\\001\\002\\003\\004\\005\\006\\007\\010\\011\\012\\013\\014\\015\\016\\017\
                  \\020\\021\\022\\023\\024\\025\\026\\027\\030\\031\\032\\033\\034\\035\\036\\037\\\\E'; \
                  printf '\\360\\237'; sleep 0.2; printf '\\230\\200Z\\n'";
    tmux.type_line(&pane, script);
    let mut expected = b"S".to_vec();
    for byte in 1u8..=31 {
        match byte {
            b'\n' => expected.extend_from_slice(b"\r\n"),
            byte => expected.push(byte),
        }
    }
    expected.extend_from_slice(b"\\E");
    let seen = read_bytes_until(&mut viewer, "\u{1f600}Z".as_bytes()).await;
    assert!(
        seen.windows(expected.len())
            .any(|window| window == expected),
        "every control byte and backslash arrives as the program wrote it: {:?}",
        String::from_utf8_lossy(&seen)
    );
    assert_eq!(
        tmux.show("test", "#{window_width}x#{window_height}"),
        "120x40"
    );
}

/// The connector reads tmux whether or not the phone reads it: a channel that falls 1 MiB behind
/// drops what it held and is repainted, so neither tmux nor the daemon holds a slow phone's output.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_that_reads_nothing_is_repainted_not_buffered() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive, 80, 24).await;
    let shell = tmux.show(&pane, "#{pane_current_command}");
    tmux.type_line(
        &pane,
        "yes 0123456789abcdef | head -n 400000; echo slow-$((1+1))",
    );
    until("the program finished", || {
        tmux.run(&["capture-pane", "-p", "-t", &pane])
            .contains("slow-2")
            && tmux.show(&pane, "#{pane_current_command}") == shell
    })
    .await;

    let mut delivered = 0;
    let mut resets = 0;
    let mut since_reset = Vec::new();
    while !String::from_utf8_lossy(&since_reset).contains("slow-2\r\n") {
        match next_item(&mut viewer.feed).await {
            Downstream::Reset(_) => {
                resets += 1;
                since_reset.clear();
            }
            Downstream::Output(bytes) => {
                delivered += bytes.len();
                since_reset.extend_from_slice(&bytes);
            }
            Downstream::SizeControl(_) | Downstream::Closed(_) => {}
        }
    }
    assert!(resets >= 1, "the screen is repainted");
    assert!(
        delivered < 2 * 1024 * 1024,
        "{delivered} bytes held of 6.8 MB printed: the backlog was dropped, not kept"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pane_opens_in_broskis_own_session_in_the_folder() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let folder = tempfile::tempdir().expect("a folder");
    let cwd = folder.path().canonicalize().expect("a real path");
    let own = hub
        .create(Some(PROVIDER), create(&cwd, None, None))
        .await
        .expect("created");
    let pane = pane_of(&own);
    assert_eq!(tmux.show(&pane, "#{session_name}"), "broski");
    until("the shell starts in the folder", || {
        tmux.show(&pane, "#{pane_current_path}") == cwd.to_string_lossy()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pane_opens_in_the_group_named_and_closes_as_closed() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let session = tmux.show("test", "#{session_id}");
    let argv = ["sh", "-c", "echo made-it; sleep 30"]
        .map(str::to_owned)
        .to_vec();
    let request = create(&std::env::temp_dir(), Some(terminal(&session)), Some(argv));
    let made = hub.create(None, request).await.expect("created");
    let made_pane = pane_of(&made);
    assert_eq!(tmux.show(&made_pane, "#{session_id}"), session);
    let windows = tmux.run(&["list-windows", "-t", "test", "-F", "#{window_id}"]);
    assert_eq!(windows.lines().count(), 2);
    let mut viewer = attach(&hub, &made_pane, AttachMode::Passive, 80, 24).await;
    read_bytes_until(&mut viewer, b"made-it").await;

    let (_, mut events) = hub.subscribe();
    hub.close(&made, 0).await.expect("closed");
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut viewer.feed).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, CLOSE_CLOSED);
    loop {
        if let broski_mux_proto::Event::TerminalRemoved(removed) =
            common::next_event(&mut events).await
        {
            assert_eq!(removed.terminal, made);
            break;
        }
    }
    let panes = tmux.run(&["list-panes", "-a", "-F", "#{pane_id}"]);
    assert!(!panes.lines().any(|listed| listed == made_pane));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_control_client_ends_with_its_last_channel() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    assert_eq!(tmux.clients(), 0);
    let first = attach(&hub, &pane, AttachMode::Passive, 80, 24).await;
    let second = attach(&hub, &pane, AttachMode::Passive, 80, 24).await;
    assert_eq!(tmux.clients(), 1, "one control client per session");
    drop(first);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(tmux.clients(), 1, "a channel is still attached");
    drop(second);
    until("the control client is gone", || tmux.clients() == 0).await;
    assert_eq!(hub.status().channels, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_the_last_pane_ends_the_server_and_its_channel_as_closed() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive, 80, 24).await;
    hub.close(&terminal(&pane), 0).await.expect("closed");
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut viewer.feed).await {
            break closed;
        }
    };
    assert_eq!(
        closed.reason, CLOSE_CLOSED,
        "closed on purpose, not a provider gone"
    );
}
