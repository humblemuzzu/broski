//! Who sizes a tmux window, and a daemon that stops reading: against a real tmux server on a
//! private socket, with another screen attached as the Mac's terminal would be.

mod common;

use std::time::{Duration, Instant};

use broski_mux::{AttachRequest, Attached, Downstream, MuxHub, Upstream};
use broski_mux_proto::{AttachMode, Resize};
use common::next_item;
use common::tmux::{read_bytes_until, terminal, until, until_size, Tmux};

async fn attach(hub: &MuxHub, pane: &str, mode: AttachMode) -> Attached {
    let request = AttachRequest {
        mode,
        size: Resize {
            cols: 80,
            rows: 24,
            cell_w_px: 8,
            cell_h_px: 16,
        },
        facts: None,
    };
    hub.attach(&terminal(pane), request)
        .await
        .expect("attached")
        .attached
}

fn typed(text: &str) -> Upstream {
    Upstream::Input(text.as_bytes().to_vec())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_claim_takes_the_window_until_given_back_or_taken_back() {
    let tmux = Tmux::start();
    let mac = tmux.screen(120, 40);
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let size = || tmux.show("test", "#{window_width}x#{window_height}");
    until("the Mac sizes the window", || size() == "120x40").await;

    let mut phone = attach(&hub, &pane, AttachMode::Passive).await;
    assert_eq!((phone.cols, phone.rows, phone.leads), (120, 40, false));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(size(), "120x40", "watching never resizes");

    phone.input.send(Upstream::Claim(true)).expect("claimed");
    let taken = until_size(&mut phone, |size| size.phone_leads).await;
    assert_eq!((taken.cols, taken.rows), (80, 24));
    assert_eq!(size(), "80x24");
    phone.input.send(typed("stty size\r")).expect("typed");
    read_bytes_until(&mut phone, b"24 80").await;

    mac.send("switch-client -E -t test");
    let back = until_size(&mut phone, |size| !size.phone_leads).await;
    assert_eq!(
        (back.cols, back.rows),
        (120, 40),
        "the Mac took its size back"
    );
    phone.input.send(typed("true\r")).expect("typed");
    let again = until_size(&mut phone, |size| size.phone_leads).await;
    assert_eq!(
        (again.cols, again.rows),
        (80, 24),
        "typing on the phone takes it again"
    );

    phone
        .input
        .send(Upstream::Claim(false))
        .expect("given back");
    let given = until_size(&mut phone, |size| !size.phone_leads).await;
    assert_eq!((given.cols, given.rows), (120, 40));
    assert_eq!(size(), "120x40");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_active_attach_leads_at_once_but_never_resizes_a_window_the_mac_does_not_show() {
    let tmux = Tmux::start();
    let _mac = tmux.screen(120, 40);
    tmux.run(&["new-window", "-d", "-t", "test"]);
    let hub = tmux.hub().await;
    let shown = tmux.show("test", "#{pane_id}");
    let hidden = tmux.run(&["list-panes", "-t", "test:1", "-F", "#{pane_id}"]);

    let phone = attach(&hub, &shown, AttachMode::Active).await;
    assert_eq!((phone.cols, phone.rows, phone.leads), (80, 24, true));
    drop(phone);
    until("the window is the Mac's again", || {
        tmux.show("test", "#{window_width}x#{window_height}") == "120x40"
    })
    .await;

    let elsewhere = attach(&hub, &hidden, AttachMode::Active).await;
    assert!(
        !elsewhere.leads,
        "taking it would resize the window the Mac shows"
    );
    assert_eq!(
        tmux.show("test", "#{window_width}x#{window_height}"),
        "120x40"
    );
}

/// While the Mac's terminal keeps reading a pane, a control client that stops reading makes tmux
/// keep everything the pane prints for it, in the person's tmux server. `pause-after` makes tmux
/// pause the pane for that client instead, and the connector repaints once it reads again. The
/// daemon's runtime is held up here, so the connector reads nothing while the pane prints.
#[tokio::test(flavor = "current_thread")]
async fn a_stalled_daemon_never_makes_tmux_hoard_output_and_repaints_after() {
    let tmux = Tmux::start();
    let _mac = tmux.screen(120, 40);
    let hub = tmux.hub().await;
    let pane = tmux.show("test", "#{pane_id}");
    let server = tmux.show("test", "#{pid}");
    let mut viewer = attach(&hub, &pane, AttachMode::Passive).await;
    assert!(matches!(
        next_item(&mut viewer.feed).await,
        Downstream::Reset(_)
    ));
    read_bytes_until(&mut viewer, b"$ ").await;

    let done = tmux.path().join("done");
    let flood = "yes 0123456789abcdef | head -n 3000000; echo flood-$((6*7))";
    tmux.type_line(&pane, &format!("{flood}; touch '{}'", done.display()));
    let stalled = Instant::now();
    let mut peak_kib = 0;
    while !done.exists() {
        assert!(
            stalled.elapsed() < Duration::from_secs(30),
            "the program never finished"
        );
        peak_kib = peak_kib.max(resident_kib(&server));
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        peak_kib < MAX_SERVER_KIB,
        "tmux held {peak_kib} KiB while the daemon read nothing of 51 MB printed"
    );

    let mut resets = 0;
    let mut seen = Vec::new();
    while !String::from_utf8_lossy(&seen).contains("flood-42\r\n") {
        match next_item(&mut viewer.feed).await {
            Downstream::Reset(_) => {
                resets += 1;
                seen.clear();
            }
            Downstream::Output(bytes) => seen.extend_from_slice(&bytes),
            Downstream::SizeControl(_) => {}
            Downstream::Closed(closed) => panic!("closed: {closed:?}"),
        }
    }
    assert!(resets >= 1, "what tmux dropped is repainted");
}

/// Measured with tmux 3.8: 32 to 36 MB with `pause-after`, 68 to 73 MB without it.
const MAX_SERVER_KIB: u64 = 50 * 1024;

fn resident_kib(pid: &str) -> u64 {
    let ps = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", pid])
        .output()
        .expect("ps runs");
    String::from_utf8_lossy(&ps.stdout)
        .trim()
        .parse()
        .unwrap_or(0)
}
