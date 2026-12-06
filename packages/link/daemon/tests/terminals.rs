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
    ask, event, next_out, refusal, resize, result, type_keys, until_output, Out, WAIT,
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

async fn create(phone: &mut Phone, id: u64, cwd: &Path, argv: Option<&[&str]>) -> String {
    let mut params = json!({ "cwd": cwd });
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

/// Steps the link for `wait`, so the phone keeps acknowledging what arrives.
async fn idle(phone: &mut Phone, wait: Duration) {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        phone.step().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_opens_types_into_resizes_and_closes_a_broski_terminal() {
    let daemon = TestDaemon::start(Options::default()).await;
    let folder = tempfile::tempdir().expect("folder");
    let mut phone = pair_lan_phone(&daemon).await;

    let hello: HelloAnswer =
        result(ask(&mut phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    assert_eq!(hello.providers[0].id, "broski");
    assert!(hello.providers[0].caps.create && hello.providers[0].caps.passive_attach);
    let state: FullState =
        result(ask(&mut phone, 2, "mux.subscribe", json!({"previews": false})).await);
    assert!(state.terminals.is_empty());

    let terminal = create(&mut phone, 3, folder.path(), None).await;
    let Event::TerminalUpserted(upserted) = event(&mut phone, |event| {
        matches!(event, Event::TerminalUpserted(_))
    })
    .await
    else {
        unreachable!("only an upsert is taken");
    };
    assert_eq!(
        (upserted.terminal.id.as_str(), upserted.seq),
        (terminal.as_str(), state.seq + 1)
    );
    assert_eq!(upserted.terminal.cwd.as_deref(), folder.path().to_str());

    let active = attach(&mut phone, 4, &terminal, "active", 100, 30).await;
    assert_eq!((active.cols, active.rows, active.leads), (100, 30, true));
    assert_eq!(next_out(&mut phone, active.channel).await, Out::Reset);
    type_keys(&mut phone, active.channel, "echo pre$((40+2))post\r").await;
    until_output(&mut phone, active.channel, "pre42post").await;
    stty(&mut phone, active.channel, "30 100").await;

    resize(&mut phone, active.channel, 120, 40).await;
    let seen = stty(&mut phone, active.channel, "40 120").await;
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

    let passive = attach(&mut phone, 5, &terminal, "passive", 50, 10).await;
    assert_eq!(
        (passive.cols, passive.rows, passive.leads),
        (120, 40, false)
    );
    resize(&mut phone, passive.channel, 60, 20).await;
    stty(&mut phone, active.channel, "40 120").await;

    let send = json!({"terminal": terminal, "text": "echo se$((3+4))nt", "submit": true, "gate": "respect_human"});
    let typing = ask(&mut phone, 6, "mux.send", send.clone()).await;
    assert_eq!(
        refusal(&typing),
        ErrorKind::HumanTyping,
        "a keystroke just went in"
    );
    idle(&mut phone, Duration::from_millis(3_100)).await;
    result::<Value>(ask(&mut phone, 7, "mux.send", send).await);
    until_output(&mut phone, active.channel, "se7nt").await;

    type_keys(
        &mut phone,
        active.channel,
        "sh -c 'echo re$((1))ady; exec sleep 30'\r",
    )
    .await;
    until_output(&mut phone, active.channel, "re1ady").await;
    result::<Value>(
        ask(
            &mut phone,
            8,
            "mux.interrupt",
            json!({"terminal": terminal}),
        )
        .await,
    );
    type_keys(&mut phone, active.channel, "echo af$((0))ter\r").await;
    until_output(&mut phone, active.channel, "af0ter").await;

    let mux = status(&daemon).await;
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

    phone.link = Link::client(CONFIG);
    assert_eq!(
        phone.connect_lan(daemon.lan(), WAIT).await,
        Some(false),
        "a fresh session"
    );
    let deadline = Instant::now() + WAIT;
    while status(&daemon).await["channels"].as_u64() != Some(0) {
        assert!(
            Instant::now() < deadline,
            "the fresh session kept its channels"
        );
        phone.step().await;
    }
    let state: FullState = result(ask(&mut phone, 10, "mux.subscribe", json!({})).await);
    let kept = state
        .terminals
        .iter()
        .find(|listed| listed.id == terminal)
        .expect("the terminal runs on");
    assert!(kept.exited.is_none());
    let again = attach(&mut phone, 11, &terminal, "passive", 120, 40).await;
    assert_eq!(next_out(&mut phone, again.channel).await, Out::Reset);
    until_output(&mut phone, again.channel, "pre42post").await;

    result::<Value>(ask(&mut phone, 12, "mux.close", json!({"terminal": terminal})).await);
    let closed = loop {
        if let Out::Close(closed) = next_out(&mut phone, again.channel).await {
            break closed;
        }
    };
    assert_eq!(
        (closed.reason.as_str(), closed.signal),
        (CLOSE_CLOSED, Some(SIGKILL))
    );
    event(
        &mut phone,
        |event| matches!(event, Event::TerminalRemoved(removed) if removed.terminal == terminal),
    )
    .await;

    daemon.stop().await;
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
    let flooding = attach(&mut phone, 3, &flood, "active", 80, 24).await;
    let typing = attach(&mut phone, 4, &shell, "active", 80, 24).await;
    let flood_channel =
        |bytes: &[u8]| Frame::decode(bytes).is_ok_and(|frame| frame.channel == flooding.channel);
    while !phone.messages.iter().any(|(_, bytes)| flood_channel(bytes)) {
        phone.step().await;
    }

    let mut slowest = Duration::ZERO;
    for round in 0..10 {
        let asked = Instant::now();
        type_keys(
            &mut phone,
            typing.channel,
            &format!("echo k{round}$((0))x\r"),
        )
        .await;
        until_output(&mut phone, typing.channel, &format!("k{round}0x")).await;
        slowest = slowest.max(asked.elapsed());
        phone.messages.retain(|(_, bytes)| !flood_channel(bytes));
    }
    eprintln!("the slowest of 10 echoes behind the flood took {slowest:?}");
    assert!(slowest < Duration::from_secs(1), "an echo took {slowest:?}");

    phone.messages.clear();
    tokio::time::sleep(Duration::from_secs(1)).await;
    let frames = phone.read_without_acks(Duration::from_millis(500)).await;
    let wire: usize = frames.iter().sum();
    let output: usize = phone
        .messages
        .iter()
        .filter(|(stream, bytes)| *stream == STREAM_MUX_DATA && flood_channel(bytes))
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

    daemon.stop().await;
}
