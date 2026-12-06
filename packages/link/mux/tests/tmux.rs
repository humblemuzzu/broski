//! tmux through the hub, against a real tmux server on a private socket: what it lists, watching
//! a pane byte for byte, typing and sending into it, opening and closing panes.

mod common;

use std::time::Duration;

use broski_mux::{
    AttachRequest, Attached, CreateRequest, Downstream, MuxHub, SendOutcome, SendRequest, Upstream,
};
use broski_mux_proto::{AttachMode, ProviderKind, Resize, SendGate, CLOSE_CLOSED};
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

fn send(text: &str, gate: SendGate) -> SendRequest {
    SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    }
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
async fn a_passive_attach_watches_every_byte_without_resizing() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive, 50, 20).await;
    assert_eq!((viewer.cols, viewer.rows, viewer.leads), (120, 40, false));

    let Downstream::Reset(reset) = next_item(&mut viewer.feed).await else {
        panic!("a channel starts with a repaint");
    };
    let mut painted = Vec::new();
    while painted.len() < reset.history_bytes as usize {
        match next_item(&mut viewer.feed).await {
            Downstream::Output(bytes) => painted.extend_from_slice(&bytes),
            Downstream::SizeControl(size) => {
                assert_eq!((size.cols, size.rows, size.phone_leads), (120, 40, false))
            }
            other => panic!("{other:?} inside the paint"),
        }
    }
    assert_eq!(
        painted.len(),
        reset.history_bytes as usize,
        "the reset counts the paint exactly"
    );
    assert!(
        String::from_utf8_lossy(&painted).contains("$ "),
        "the prompt is painted"
    );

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

    let mut observer = attach(&hub, &pane, AttachMode::Observe, 50, 20).await;
    let refused = observer.input.send(Upstream::Input(b"x".to_vec()));
    assert!(refused.is_err(), "an observer never types");
    assert!(matches!(
        next_item(&mut observer.feed).await,
        Downstream::Reset(_)
    ));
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
async fn send_reads_and_interrupts_a_pane() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let id = terminal(&pane);

    let sent = hub
        .send(&id, send("echo sent-$((40+2))", SendGate::RespectHuman))
        .await;
    assert_eq!(sent.expect("sent"), SendOutcome::Sent);
    let read = || async { hub.read_screen(&id, 5).await.expect("read") };
    let deadline = tokio::time::Instant::now() + common::WAIT;
    while !read().await.lines().any(|line| line == "sent-42") {
        assert!(
            tokio::time::Instant::now() < deadline,
            "no sent-42 in {:?}",
            read().await
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let idle = hub.send(&id, send("true", SendGate::RequireIdle)).await;
    assert_eq!(
        idle.expect("answered"),
        SendOutcome::Unsupported,
        "tmux knows no agent status"
    );

    let viewer = attach(&hub, &pane, AttachMode::Active, 80, 24).await;
    viewer
        .input
        .send(Upstream::Input(b"#".to_vec()))
        .expect("typed");
    let busy = hub.send(&id, send("true", SendGate::RespectHuman)).await;
    assert_eq!(busy.expect("answered"), SendOutcome::HumanTyping);
    viewer
        .input
        .send(Upstream::Input(b"\x15".to_vec()))
        .expect("line erased");
    drop(viewer);

    let shell = tmux.show(&pane, "#{pane_current_command}");
    tmux.type_line(&pane, "sleep 30");
    until("sleep runs", || {
        tmux.show(&pane, "#{pane_current_command}") == "sleep"
    })
    .await;
    hub.interrupt(&id).await.expect("interrupted");
    until("sleep stops", || {
        tmux.show(&pane, "#{pane_current_command}") == shell
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn panes_open_where_asked_and_close() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let folder = tempfile::tempdir().expect("a folder");
    let cwd = folder.path().canonicalize().expect("a real path");
    let session = tmux.show("test", "#{session_id}");
    let request = |group: Option<String>, argv: Option<Vec<String>>| CreateRequest {
        cwd: cwd.to_string_lossy().into_owned(),
        argv,
        group,
    };

    let own = hub
        .create(Some(PROVIDER), request(None, None))
        .await
        .expect("created");
    let pane = own
        .strip_prefix(&format!("{PROVIDER}/"))
        .expect("a tmux id")
        .to_owned();
    assert_eq!(tmux.show(&pane, "#{session_name}"), "broski");
    until("the shell starts in the folder", || {
        tmux.show(&pane, "#{pane_current_path}") == cwd.to_string_lossy()
    })
    .await;

    let group = Some(terminal(&session));
    let argv = Some(vec![
        "sh".to_owned(),
        "-c".to_owned(),
        "echo made-it; sleep 30".to_owned(),
    ]);
    let made = hub
        .create(None, request(group, argv))
        .await
        .expect("created in the session");
    let made_pane = made
        .strip_prefix(&format!("{PROVIDER}/"))
        .expect("a tmux id")
        .to_owned();
    assert_eq!(tmux.show(&made_pane, "#{session_id}"), session);
    assert_eq!(
        tmux.run(&["list-windows", "-t", "test", "-F", "#{window_id}"])
            .lines()
            .count(),
        2
    );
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
