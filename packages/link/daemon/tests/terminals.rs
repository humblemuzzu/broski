//! Broski terminals end to end: a test phone over the real link drives the real daemon, its hub,
//! and real shells on PTYs with a private HOME.

mod common;

use std::path::Path;
use std::time::Duration;

use broski_link_core::{Link, CONFIG, STREAM_MUX_DATA};
use broski_link_daemon::cli::{HomeArgs, OutputArgs};
use broski_mux_proto::limits::DATA_CHUNK_BYTES;
use broski_mux_proto::{
    AttachAnswer, CreateAnswer, ErrorKind, Event, Frame, FullState, HelloAnswer, SizeControl,
    CLOSE_CLOSED, HEADER_LEN,
};
use common::daemon::{Options, TestDaemon};
use common::mux::{
    ask, event, history, idle, next_out, refusal, resize, result, type_keys, until_output, Out,
    WAIT,
};
use common::phone::Phone;
use common::scenario::pair_lan_phone;
use serde_json::{json, Value};
use tokio::time::Instant;

/// The daemon's `MUX_DATA_READ_HIGH`.
const MUX_DATA_READ_HIGH: usize = 512 * 1024;
/// The link's own header (22 bytes) and seal (16) on every frame, with room to spare.
const LINK_FRAME_OVERHEAD: usize = 64;
const SIGKILL: i32 = 9;
/// A primary device attributes query (DA1) between two markers, as `printf` prints it.
const DA1_PRINTED: &str = "da\x1b[c1";

/// Named, so a provider the machine running the test has (its own herdr-core) is never used.
async fn create(phone: &mut Phone, id: u64, cwd: &Path, argv: Option<&[&str]>) -> String {
    let mut params = json!({ "provider": "broski", "cwd": cwd });
    if let Some(argv) = argv {
        params["argv"] = json!(argv);
    }
    result::<CreateAnswer>(ask(phone, id, "mux.create", params).await).terminal
}

async fn attach(
    phone: &mut Phone,
    id: u64,
    terminal: &str,
    mode: &str,
    cols: u16,
    rows: u16,
) -> AttachAnswer {
    let params = json!({
        "terminal": terminal, "mode": mode, "cols": cols, "rows": rows, "cell_w": 8, "cell_h": 16,
    });
    result(ask(phone, id, "mux.attach", params).await)
}

/// What `stty size` prints in the terminal, and everything the channel received meanwhile.
async fn stty(phone: &mut Phone, channel: u32, expected: &str) -> Vec<Out> {
    type_keys(phone, channel, "echo \"<$(stty size)>\"\r").await;
    until_output(phone, channel, &format!("<{expected}>"))
        .await
        .1
}

async fn status(daemon: &TestDaemon) -> Value {
    daemon.ask(json!({"cmd": "status"})).await["mux"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_opens_types_into_resizes_and_closes_a_broski_terminal() {
    let daemon = TestDaemon::start(Options::default()).await;
    let folder = tempfile::tempdir().expect("folder");
    let mut phone = pair_lan_phone(&daemon).await;

    let (terminal, active) = open_and_type(&mut phone, folder.path()).await;
    take_the_size(&mut phone, &terminal, active).await;
    send_and_interrupt(&mut phone, &terminal, active).await;
    status_counts_the_channels(&daemon).await;
    a_fresh_session_releases_the_channels(&daemon, &mut phone, &terminal, active).await;
    replay_then_close(&mut phone, &terminal).await;

    daemon.stop().await;
}

/// Hello, subscribe, create with its event, and an active attach that types: the terminal's id
/// and the active channel.
async fn open_and_type(phone: &mut Phone, folder: &Path) -> (String, u32) {
    let hello: HelloAnswer =
        result(ask(phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    assert_eq!(hello.providers[0].id, "broski");
    assert!(hello.providers[0].caps.create && hello.providers[0].caps.passive_attach);
    let state: FullState = result(ask(phone, 2, "mux.subscribe", json!({"previews": false})).await);
    assert!(state.terminals.is_empty());

    let terminal = create(phone, 3, folder, None).await;
    let Event::TerminalUpserted(upserted) =
        event(phone, |event| matches!(event, Event::TerminalUpserted(_))).await
    else {
        unreachable!("only an upsert is taken");
    };
    assert_eq!(
        (upserted.terminal.id.as_str(), upserted.seq),
        (terminal.as_str(), state.seq + 1)
    );
    assert_eq!(upserted.terminal.cwd.as_deref(), folder.to_str());

    let active = attach(phone, 4, &terminal, "active", 100, 30).await;
    assert_eq!((active.cols, active.rows, active.leads), (100, 30, true));
    assert!(matches!(
        next_out(phone, active.channel).await,
        Out::Reset(_)
    ));
    type_keys(phone, active.channel, "echo pre$((40+2))post\r").await;
    until_output(phone, active.channel, "pre42post").await;
    stty(phone, active.channel, "30 100").await;
    (terminal, active.channel)
}

/// The active channel's RESIZE sizes the terminal and is told inline; a passive one's never does.
async fn take_the_size(phone: &mut Phone, terminal: &str, active: u32) {
    resize(phone, active, 120, 40).await;
    let seen = stty(phone, active, "40 120").await;
    let taken = SizeControl {
        cols: 120,
        rows: 40,
        phone_leads: true,
        repaint_follows: false,
    };
    assert!(
        seen.contains(&Out::Size(taken)),
        "the size is told inline: {seen:?}"
    );

    let passive = attach(phone, 5, terminal, "passive", 50, 10).await;
    assert_eq!(
        (passive.cols, passive.rows, passive.leads),
        (120, 40, false)
    );
    resize(phone, passive.channel, 60, 20).await;
    stty(phone, active, "40 120").await;
}

/// `mux.send` refused while a keystroke is fresh, then sent; Ctrl+C ends a running program.
async fn send_and_interrupt(phone: &mut Phone, terminal: &str, active: u32) {
    let send = json!({"terminal": terminal, "text": "echo se$((3+4))nt", "submit": true, "gate": "respect_human"});
    let typing = ask(phone, 6, "mux.send", send.clone()).await;
    assert_eq!(
        refusal(&typing),
        ErrorKind::HumanTyping,
        "a keystroke just went in"
    );
    idle(phone, Duration::from_millis(3_100)).await;
    result::<Value>(ask(phone, 7, "mux.send", send).await);
    until_output(phone, active, "se7nt").await;

    type_keys(phone, active, "sh -c 'echo re$((1))ady; exec sleep 30'\r").await;
    until_output(phone, active, "re1ady").await;
    result::<Value>(ask(phone, 8, "mux.interrupt", json!({"terminal": terminal})).await);
    type_keys(phone, active, "echo af$((0))ter\r").await;
    until_output(phone, active, "af0ter").await;
}

async fn status_counts_the_channels(daemon: &TestDaemon) {
    let mux = status(daemon).await;
    assert_eq!(
        (
            mux["providers"][0]["terminals"].as_u64(),
            mux["channels"].as_u64()
        ),
        (Some(1), Some(2))
    );
    let args = OutputArgs {
        home: HomeArgs {
            home: Some(daemon.home.clone()),
        },
        json: false,
    };
    let printed = tokio::task::spawn_blocking(move || broski_link_daemon::client::status(args))
        .await
        .expect("joined")
        .expect("status");
    assert!(
        printed.contains("terminals broski connected (1)  2 attached\n"),
        "{printed}"
    );
}

/// The program prints a query, then a fresh session releases the channels while the terminal runs
/// on.
async fn a_fresh_session_releases_the_channels(
    daemon: &TestDaemon,
    phone: &mut Phone,
    terminal: &str,
    active: u32,
) {
    type_keys(phone, active, "printf 'da\\033[c1\\n'\r").await;
    until_output(phone, active, DA1_PRINTED).await;
    phone.link = Link::client(CONFIG);
    assert_eq!(
        phone.connect_lan(daemon.lan(), WAIT).await,
        Some(false),
        "a fresh session"
    );
    let deadline = Instant::now() + WAIT;
    while status(daemon).await["channels"].as_u64() != Some(0) {
        assert!(
            Instant::now() < deadline,
            "the fresh session kept its channels"
        );
        phone.step().await;
    }
    let state: FullState = result(ask(phone, 10, "mux.subscribe", json!({})).await);
    let kept = state
        .terminals
        .iter()
        .find(|listed| listed.id == terminal)
        .expect("the terminal runs on");
    assert!(kept.exited.is_none());
}

/// A new attach replays the terminal's output as history, the query printed long ago included,
/// and closing the terminal ends the channel.
async fn replay_then_close(phone: &mut Phone, terminal: &str) {
    let again = attach(phone, 11, terminal, "passive", 120, 40).await;
    let Out::Reset(reset) = next_out(phone, again.channel).await else {
        panic!("a replay starts with a reset");
    };
    let replayed = history(phone, again.channel, reset).await;
    let replayed = String::from_utf8_lossy(&replayed);
    assert!(replayed.contains("pre42post") && replayed.contains("af0ter"));
    assert!(
        replayed.contains(DA1_PRINTED),
        "the stale query lies inside the history the RESET counts"
    );

    result::<Value>(ask(phone, 12, "mux.close", json!({"terminal": terminal})).await);
    let closed = loop {
        if let Out::Close(closed) = next_out(phone, again.channel).await {
            break closed;
        }
    };
    assert_eq!(
        (closed.reason.as_str(), closed.signal),
        (CLOSE_CLOSED, Some(SIGKILL))
    );
    event(
        phone,
        |event| matches!(event, Event::TerminalRemoved(removed) if removed.terminal == terminal),
    )
    .await;
}

/// One terminal prints without end while the phone types into another. The echo crosses
/// promptly, and with the phone acknowledging nothing the daemon stops at the mux data gate
/// rather than filling the link's 16 MiB window.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_flooding_terminal_neither_delays_another_echo_nor_overfills_the_link() {
    let daemon = TestDaemon::start(Options::default()).await;
    let folder = tempfile::tempdir().expect("folder");
    let mut phone = pair_lan_phone(&daemon).await;
    let flood = create(
        &mut phone,
        1,
        folder.path(),
        Some(&["sh", "-c", "base64 < /dev/urandom"]),
    )
    .await;
    let shell = create(&mut phone, 2, folder.path(), None).await;
    let flooding = attach(&mut phone, 3, &flood, "active", 80, 24)
        .await
        .channel;
    let typing = attach(&mut phone, 4, &shell, "active", 80, 24)
        .await
        .channel;
    while !phone
        .messages
        .iter()
        .any(|(_, bytes)| of_channel(bytes, flooding))
    {
        phone.step().await;
    }

    let slowest = slowest_echo(&mut phone, typing, flooding).await;
    eprintln!("the slowest of 10 echoes behind the flood took {slowest:?}");
    assert!(slowest < Duration::from_secs(1), "an echo took {slowest:?}");
    the_gate_holds_the_flood(&mut phone, flooding).await;

    daemon.stop().await;
}

fn of_channel(bytes: &[u8], channel: u32) -> bool {
    Frame::decode(bytes).is_ok_and(|frame| frame.channel == channel)
}

/// The slowest of ten keystroke echoes on `typing` while `flooding` prints without end.
async fn slowest_echo(phone: &mut Phone, typing: u32, flooding: u32) -> Duration {
    let mut slowest = Duration::ZERO;
    for round in 0..10 {
        let asked = Instant::now();
        type_keys(phone, typing, &format!("echo k{round}$((0))x\r")).await;
        until_output(phone, typing, &format!("k{round}0x")).await;
        slowest = slowest.max(asked.elapsed());
        phone
            .messages
            .retain(|(_, bytes)| !of_channel(bytes, flooding));
    }
    slowest
}

/// With the phone acknowledging nothing, the flood fills the mux data gate and no more.
async fn the_gate_holds_the_flood(phone: &mut Phone, flooding: u32) {
    phone.messages.clear();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let frames = phone.read_without_acks(Duration::from_millis(500)).await;
    let wire: usize = frames.iter().sum();
    let output: usize = phone
        .messages
        .iter()
        .filter(|(stream, bytes)| *stream == STREAM_MUX_DATA && of_channel(bytes, flooding))
        .map(|(_, bytes)| bytes.len())
        .sum();
    let bound =
        MUX_DATA_READ_HIGH + DATA_CHUNK_BYTES + HEADER_LEN + frames.len() * LINK_FRAME_OVERHEAD;
    eprintln!(
        "{wire} bytes in {} frames were in flight, {output} of them flood output",
        frames.len()
    );
    assert!(
        output > MUX_DATA_READ_HIGH / 2,
        "the flood never filled the gate: {output} bytes"
    );
    assert!(wire <= bound, "{wire} bytes were in flight, past {bound}");
}
