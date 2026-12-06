//! Broski terminals through the hub, on real PTYs running `/bin/sh` with a private HOME.

mod common;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use broski_mux::{
    Always, AttachRequest, Attached, BroskiTerminals, CreateRequest, Downstream, LoginShell,
    MuxHub, Subscription, Upstream,
};
use broski_mux_proto::{
    AttachMode, ErrorKind, Event, Foreground, Resize, SizeControl, CLOSE_CLOSED, CLOSE_EXITED,
};
use common::{next_event, next_item, read_until, MemorySettings, WAIT};
use tempfile::TempDir;
use tokio::time::Instant;

const RING_BYTES: usize = 512 * 1024;
const SIGKILL: i32 = 9;

struct Machine {
    hub: MuxHub,
    folder: TempDir,
    home: TempDir,
}

async fn machine() -> Machine {
    let home = tempfile::tempdir().expect("home");
    let shell = LoginShell {
        program: PathBuf::from("/bin/sh"),
        home: home.path().to_path_buf(),
    };
    let broski = Box::new(Always(Arc::new(BroskiTerminals::new(shell))));
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        vec![broski],
        home.path().to_path_buf(),
    )
    .await;
    Machine {
        hub,
        folder: tempfile::tempdir().expect("folder"),
        home,
    }
}

impl Machine {
    async fn create(&self, argv: Option<&[&str]>) -> String {
        let request = CreateRequest {
            cwd: self.folder.path().to_string_lossy().into_owned(),
            argv: argv.map(|argv| argv.iter().map(|arg| (*arg).to_owned()).collect()),
            group: None,
        };
        self.hub
            .create(None, request)
            .await
            .expect("the terminal opens")
    }

    async fn attach(&self, terminal: &str, mode: AttachMode, cols: u16, rows: u16) -> Attached {
        let request = AttachRequest {
            mode,
            size: grid(cols, rows),
            facts: None,
        };
        self.hub
            .attach(terminal, request)
            .await
            .expect("attached")
            .attached
    }
}

fn grid(cols: u16, rows: u16) -> Resize {
    Resize {
        cols,
        rows,
        cell_w_px: 8,
        cell_h_px: 16,
    }
}

/// Events up to the one reporting that `id` ended.
async fn until_exited(events: &mut Subscription, id: &str) {
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(Instant::now() < deadline, "{id} never ended");
        if let Event::TerminalUpserted(upserted) = next_event(events).await {
            if upserted.terminal.id == id && upserted.terminal.exited.is_some() {
                return;
            }
        }
    }
}

fn typed(text: &str) -> Upstream {
    Upstream::Input(text.as_bytes().to_vec())
}

/// Items up to and including the first size control, which it returns.
async fn next_size(attached: &mut Attached) -> SizeControl {
    loop {
        if let Downstream::SizeControl(size) = next_item(&mut attached.feed).await {
            return size;
        }
    }
}

async fn stty_size(attached: &mut Attached, expected: &str) {
    attached
        .input
        .send(typed("echo \"<$(stty size)>\"\r"))
        .expect("typed");
    read_until(&mut attached.feed, &format!("<{expected}>")).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_echoes_typing_and_takes_the_size_of_who_leads() {
    let machine = machine().await;
    let (state, mut events) = machine.hub.subscribe();
    assert_eq!(state.providers[0].id, "broski");
    let id = machine.create(None).await;
    let Event::TerminalUpserted(upserted) = next_event(&mut events).await else {
        panic!("the new terminal is reported first");
    };
    assert_eq!(upserted.terminal.id, id);
    assert_eq!(upserted.terminal.title, "sh");

    let mut active = machine.attach(&id, AttachMode::Active, 100, 30).await;
    assert_eq!((active.cols, active.rows, active.leads), (100, 30, true));
    assert!(matches!(
        next_item(&mut active.feed).await,
        Downstream::Reset(_)
    ));
    active
        .input
        .send(typed("echo pre$((40+2))post\r"))
        .expect("typed");
    read_until(&mut active.feed, "pre42post").await;
    stty_size(&mut active, "30 100").await;

    active
        .input
        .send(Upstream::Resize(grid(120, 40)))
        .expect("resized");
    let size = next_size(&mut active).await;
    assert_eq!((size.cols, size.rows, size.phone_leads), (120, 40, true));
    stty_size(&mut active, "40 120").await;

    let mut passive = machine.attach(&id, AttachMode::Passive, 50, 10).await;
    assert_eq!(
        (passive.cols, passive.rows, passive.leads),
        (120, 40, false)
    );
    passive
        .input
        .send(Upstream::Resize(grid(60, 40)))
        .expect("ignored");
    stty_size(&mut active, "40 120").await;

    passive.input.send(Upstream::Claim(true)).expect("claimed");
    let taken = next_size(&mut active).await;
    assert_eq!((taken.cols, taken.rows, taken.phone_leads), (60, 40, false));
    stty_size(&mut passive, "40 60").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminal_given_no_folder_starts_in_the_home() {
    let machine = machine().await;
    let home = machine.home.path().canonicalize().expect("the home");
    for cwd in ["", "relative/folder", "/no/such/folder"] {
        let request = CreateRequest {
            cwd: cwd.to_owned(),
            argv: None,
            group: None,
        };
        let id = machine.hub.create(None, request).await.expect("opens");
        let mut attached = machine.attach(&id, AttachMode::Active, 80, 24).await;
        attached.input.send(typed("pwd -P\r")).expect("typed");
        read_until(&mut attached.feed, &home.to_string_lossy()).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_exit_is_reported_once_after_its_output() {
    let machine = machine().await;
    let (_, mut events) = machine.hub.subscribe();
    let id = machine
        .create(Some(&["sh", "-c", "printf bye; exit 3"]))
        .await;
    let mut exits = 0;
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        let Ok(event) =
            tokio::time::timeout(Duration::from_millis(500), next_event(&mut events)).await
        else {
            continue;
        };
        if let Event::TerminalUpserted(upserted) = event {
            if let Some(exit) = upserted.terminal.exited {
                assert_eq!(exit.code, Some(3));
                exits += 1;
            }
        }
    }
    assert_eq!(exits, 1, "the end is reported once");

    let mut late = machine.attach(&id, AttachMode::Active, 80, 24).await;
    assert!(!late.leads, "an ended terminal is never resized");
    read_until(&mut late.feed, "bye").await;
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut late.feed).await {
            break closed;
        }
    };
    assert_eq!(
        (closed.reason.as_str(), closed.exit_code),
        (CLOSE_EXITED, Some(3))
    );
    let refused = late
        .input
        .send(typed("ls\r"))
        .expect_err("an ended terminal takes no input");
    assert_eq!(refused.kind, ErrorKind::Finished);
}

/// The next report of `id` whose program in front passes `wanted`.
async fn foreground_where(
    events: &mut Subscription,
    id: &str,
    wanted: impl Fn(&Foreground) -> bool,
) -> Foreground {
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(
            Instant::now() < deadline,
            "{id} never showed the program awaited"
        );
        let Event::TerminalUpserted(upserted) = next_event(events).await else {
            continue;
        };
        if upserted.terminal.id != id {
            continue;
        }
        if let Some(foreground) = upserted.terminal.foreground.filter(&wanted) {
            return foreground;
        }
    }
}

/// The name `ps` gives the process `pid`, to check the terminal's word against the system's.
fn command_of(pid: u32) -> String {
    let out = std::process::Command::new("ps")
        .args(["-o", "comm=", "-p", &pid.to_string()])
        .output()
        .expect("ps runs");
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_program_in_front_is_reported_with_its_pid_and_the_shell_again_once_it_ends() {
    let machine = machine().await;
    let (_, mut events) = machine.hub.subscribe();
    let id = machine.create(None).await;
    let shell = foreground_where(&mut events, &id, |_| true).await.pid;
    let active = machine.attach(&id, AttachMode::Active, 80, 24).await;
    active.input.send(typed("sleep 30\r")).expect("typed");
    let sleep = foreground_where(&mut events, &id, |front| front.name == "sleep").await;
    let pid = sleep.pid.expect("a Broski terminal knows the pid in front");
    assert_ne!(Some(pid), shell, "the program leads a group of its own");
    assert_eq!(command_of(pid), "sleep");

    machine.hub.interrupt(&id).await.expect("interrupted");
    foreground_where(&mut events, &id, |front| front.pid == shell).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closing_a_shell_that_ignores_sigterm_kills_it() {
    let machine = machine().await;
    let id = machine.create(None).await;
    let mut viewer = machine.attach(&id, AttachMode::Active, 80, 24).await;
    viewer
        .input
        .send(typed("echo re$((1+1))ady\r"))
        .expect("typed");
    read_until(&mut viewer.feed, "re2ady").await;
    let (_, mut events) = machine.hub.subscribe();

    let started = Instant::now();
    machine.hub.close(&id, 0).await.expect("closed");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "closing took {:?}",
        started.elapsed()
    );
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut viewer.feed).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, CLOSE_CLOSED);
    assert_eq!(
        closed.signal,
        Some(SIGKILL),
        "SIGTERM was ignored, SIGKILL was not"
    );
    loop {
        if let Event::TerminalRemoved(removed) = next_event(&mut events).await {
            assert_eq!(removed.terminal, id);
            break;
        }
    }
    let again = machine.hub.close(&id, 0).await.expect_err("gone");
    assert_eq!(again.kind, ErrorKind::NotFound);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_twenty_first_terminal_takes_the_place_of_one_that_ended() {
    let machine = machine().await;
    let (_, mut events) = machine.hub.subscribe();
    let ended = machine.create(Some(&["true"])).await;
    until_exited(&mut events, &ended).await;
    for _ in 0..19 {
        machine.create(None).await;
    }
    machine.create(None).await;
    assert_eq!(machine.hub.status().providers[0].terminals, 20);
    let full = machine.hub.subscribe().0;
    assert!(
        full.terminals.iter().all(|terminal| terminal.id != ended),
        "the ended terminal gave up its place"
    );
    let request = CreateRequest {
        cwd: "/".to_owned(),
        argv: None,
        group: None,
    };
    let refused = machine
        .hub
        .create(None, request)
        .await
        .expect_err("all 20 run");
    assert_eq!(refused.kind, ErrorKind::Capacity);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_late_viewer_gets_a_reset_and_the_newest_output() {
    let machine = machine().await;
    let (_, mut events) = machine.hub.subscribe();
    let id = machine.create(Some(&["seq", "1", "300000"])).await;
    until_exited(&mut events, &id).await;

    let mut viewer = machine.attach(&id, AttachMode::Passive, 80, 24).await;
    let Downstream::Reset(reset) = next_item(&mut viewer.feed).await else {
        panic!("a replay starts with a reset");
    };
    let mut replay = Vec::new();
    loop {
        match next_item(&mut viewer.feed).await {
            Downstream::Output(bytes) => replay.extend_from_slice(&bytes),
            Downstream::Closed(closed) => {
                assert_eq!(closed.reason, CLOSE_EXITED);
                break;
            }
            Downstream::Reset(_) | Downstream::SizeControl(_) => {}
        }
    }
    assert_eq!(
        reset.history_bytes as usize,
        replay.len(),
        "the whole replay of an ended terminal is history"
    );
    let text = String::from_utf8_lossy(&replay);
    assert!(
        replay.len() <= RING_BYTES,
        "{} bytes replayed",
        replay.len()
    );
    assert!(
        replay.len() > RING_BYTES / 2,
        "only {} bytes replayed",
        replay.len()
    );
    assert!(
        text.ends_with("299999\r\n300000\r\n"),
        "the newest output is kept"
    );
    assert!(
        !text.contains("\r\n1000\r\n"),
        "the oldest output scrolled out"
    );
}
