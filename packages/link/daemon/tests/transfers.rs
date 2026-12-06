//! What crosses beside terminal bytes, end to end: a test phone over the real link and the real
//! daemon with Broski terminals on real PTYs. Files uploaded as `UPLOAD_DATA` frames, one at a
//! time; copies offered only to the phone attached to their terminal; the phone's text written to
//! a pasteboard the test gives (never the person's); a conversation the scripted bridge lets go,
//! opened in a terminal.

mod common;

use std::path::Path;
use std::sync::{Arc, Mutex};

use broski_link_core::STREAM_MUX_DATA;
use broski_link_daemon::Pasteboard;
use broski_mux::BoxFuture;
use broski_mux_proto::limits::{MAX_CLIPBOARD_BYTES, MAX_DATA_BYTES, MAX_UPLOAD_BYTES};
use broski_mux_proto::{
    AttachAnswer, CreateAnswer, ErrorKind, Event, Frame, HelloAnswer, Kind, Reply, UploadAnswer,
    Uploaded, FEATURE_CLIPBOARD, FEATURE_HANDOFF, FEATURE_UPLOAD,
};
use common::daemon::{Options, TestDaemon};
use common::feed::FakeFeed;
use common::mux::{ask, event, idle, refusal, result, type_keys, until_output, WAIT};
use common::phone::Phone;
use common::scenario::pair_lan_phone;
use serde_json::{json, Value};

/// A pasteboard that keeps what it is given.
#[derive(Default)]
struct Kept(Mutex<Vec<String>>);

impl Pasteboard for Kept {
    fn write(&self, text: String) -> BoxFuture<'static, Result<(), String>> {
        self.0.lock().expect("kept").push(text);
        Box::pin(async { Ok(()) })
    }
}

async fn greet(phone: &mut Phone) -> HelloAnswer {
    let hello = result(ask(phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    let _: Value = result(ask(phone, 2, "mux.subscribe", json!({"previews": false})).await);
    hello
}

async fn create(phone: &mut Phone, id: u64, cwd: &Path) -> String {
    let params = json!({"provider": "broski", "cwd": cwd});
    result::<CreateAnswer>(ask(phone, id, "mux.create", params).await).terminal
}

async fn attach(phone: &mut Phone, id: u64, terminal: &str, mode: &str) -> u32 {
    let params = json!({"terminal": terminal, "mode": mode, "cols": 80, "rows": 24,
        "cell_w": 8, "cell_h": 16});
    result::<AttachAnswer>(ask(phone, id, "mux.attach", params).await).channel
}

async fn begin(phone: &mut Phone, id: u64, terminal: &str, name: &str, size: u64) -> u32 {
    let params = json!({"terminal": terminal, "name": name, "size": size});
    result::<UploadAnswer>(ask(phone, id, "mux.upload_begin", params).await).upload
}

async fn send_bytes(phone: &mut Phone, upload: u32, bytes: &[u8]) {
    for piece in bytes.chunks(MAX_DATA_BYTES) {
        let frame = Frame {
            channel: upload,
            kind: Kind::UploadData,
            payload: piece,
        };
        phone.send(STREAM_MUX_DATA, &frame.encode()).await;
    }
}

async fn finish(phone: &mut Phone, id: u64, upload: u32) -> Reply {
    ask(phone, id, "mux.upload_finish", json!({"upload": upload})).await
}

fn parts_in(folder: &Path) -> usize {
    std::fs::read_dir(folder).map_or(0, |entries| {
        let parts = entries
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".part"));
        parts.count()
    })
}

/// An aborted upload, one with bytes past its size and one past the cap: each refused, none left.
/// Answers the number of the last one begun.
async fn refuse_uploads(phone: &mut Phone, terminal: &str, uploads: &Path) -> u32 {
    let given_up = begin(phone, 10, terminal, "b.bin", 10).await;
    send_bytes(phone, given_up, b"12345").await;
    let _: Value = result(ask(phone, 11, "mux.upload_abort", json!({"upload": given_up})).await);
    assert_eq!(
        refusal(&finish(phone, 12, given_up).await),
        ErrorKind::NotFound
    );
    let past = begin(phone, 13, terminal, "c.bin", 4).await;
    send_bytes(phone, past, b"123456").await;
    assert_eq!(
        refusal(&finish(phone, 14, past).await),
        ErrorKind::Invalid,
        "bytes past the size"
    );
    let params = json!({"terminal": terminal, "name": "d.bin", "size": MAX_UPLOAD_BYTES + 1});
    assert_eq!(
        refusal(&ask(phone, 15, "mux.upload_begin", params).await),
        ErrorKind::Invalid
    );
    idle(phone, std::time::Duration::from_millis(200)).await;
    assert_eq!(parts_in(uploads), 0, "nothing given up stays");
    past
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_upload_over_the_link_one_at_a_time_counted_as_they_arrive() {
    let daemon = TestDaemon::start(Options::default()).await;
    let folder = tempfile::tempdir().expect("folder");
    let mut phone = pair_lan_phone(&daemon).await;
    let hello = greet(&mut phone).await;
    assert!(hello.features.iter().any(|f| f == FEATURE_UPLOAD));
    assert!(hello.features.iter().any(|f| f == FEATURE_HANDOFF));
    assert!(
        !hello.features.iter().any(|f| f == FEATURE_CLIPBOARD),
        "no pasteboard was given"
    );
    let terminal = create(&mut phone, 3, folder.path()).await;
    let uploads = daemon.home.join("uploads");

    let bytes: Vec<u8> = (0..150_000u32).map(|i| (i % 251) as u8).collect();
    let first = begin(&mut phone, 4, &terminal, "../notes.txt", bytes.len() as u64).await;
    send_bytes(&mut phone, first, &bytes).await;
    let landed: Uploaded = result(finish(&mut phone, 5, first).await);
    assert!(!landed.pasted && landed.path.ends_with("-notes.txt"));
    assert_eq!(Path::new(&landed.path).parent(), Some(uploads.as_path()));
    assert_eq!(std::fs::read(&landed.path).expect("kept"), bytes);

    let abandoned = begin(&mut phone, 6, &terminal, "a.bin", 10).await;
    let next = begin(&mut phone, 7, &terminal, "say it.txt", 18).await;
    send_bytes(&mut phone, next, b"the path is quoted").await;
    let said: Uploaded = result(finish(&mut phone, 8, next).await);
    assert_eq!(
        refusal(&finish(&mut phone, 9, abandoned).await),
        ErrorKind::NotFound,
        "replaced"
    );

    let past = refuse_uploads(&mut phone, &terminal, &uploads).await;

    let channel = attach(&mut phone, 16, &terminal, "active").await;
    assert!(channel > past, "an upload's number is never a channel's");
    let quoted = format!("'{}'", said.path.replace('\'', "'\\''"));
    type_keys(&mut phone, channel, &format!("cat {quoted}; echo\r")).await;
    until_output(&mut phone, channel, "the path is quoted\r\n").await;
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_copy_reaches_only_the_phone_attached_to_its_terminal() {
    let daemon = TestDaemon::start(Options::default()).await;
    let folder = tempfile::tempdir().expect("folder");
    let mut typing = pair_lan_phone(&daemon).await;
    let mut other = pair_lan_phone(&daemon).await;
    greet(&mut typing).await;
    greet(&mut other).await;
    let terminal = create(&mut typing, 3, folder.path()).await;
    let channel = attach(&mut typing, 4, &terminal, "active").await;

    type_keys(
        &mut typing,
        channel,
        "printf 'x\\033]52;c;b25lIGNvcHk=\\007y\\n'\r",
    )
    .await;
    let copied = event(&mut typing, |event| matches!(event, Event::Clipboard(_))).await;
    assert!(
        matches!(&copied, Event::Clipboard(copy) if copy.text == "one copy" && copy.terminal == terminal)
    );
    idle(&mut other, std::time::Duration::from_millis(500)).await;
    let leaked = other
        .messages
        .iter()
        .any(|(_, bytes)| String::from_utf8_lossy(bytes).contains("\"clipboard\""));
    assert!(!leaked, "a phone attached to nothing heard the copy");

    let watching = attach(&mut other, 5, &terminal, "passive").await;
    assert!(watching > 0);
    type_keys(&mut typing, channel, "printf '\\033]52;c;dHdv\\007'\r").await;
    for phone in [&mut typing, &mut other] {
        let copied = event(phone, |event| matches!(event, Event::Clipboard(_))).await;
        assert!(matches!(copied, Event::Clipboard(copy) if copy.text == "two"));
    }
    daemon.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_phones_text_goes_to_the_given_pasteboard_within_its_bound() {
    let kept = Arc::new(Kept::default());
    let daemon = TestDaemon::start(Options {
        pasteboard: Some(Arc::clone(&kept) as Arc<dyn Pasteboard>),
        ..Options::default()
    })
    .await;
    let mut phone = pair_lan_phone(&daemon).await;
    let hello = greet(&mut phone).await;
    assert!(hello.features.iter().any(|f| f == FEATURE_CLIPBOARD));
    let text = "from the phone ✓";
    let _: Value = result(ask(&mut phone, 3, "mux.clipboard_set", json!({"text": text})).await);
    let past = "x".repeat(MAX_CLIPBOARD_BYTES + 1);
    let refused = ask(&mut phone, 4, "mux.clipboard_set", json!({"text": past})).await;
    assert_eq!(refusal(&refused), ErrorKind::Invalid);
    let refused = ask(&mut phone, 5, "mux.clipboard_set", json!({"text": ""})).await;
    assert_eq!(
        refusal(&refused),
        ErrorKind::Invalid,
        "empty text would clear it"
    );
    assert_eq!(*kept.0.lock().expect("kept"), [text.to_owned()]);

    let without = TestDaemon::start(Options::default()).await;
    let mut phone = pair_lan_phone(&without).await;
    greet(&mut phone).await;
    let refused = ask(&mut phone, 3, "mux.clipboard_set", json!({"text": "hi"})).await;
    assert_eq!(refusal(&refused), ErrorKind::Unsupported);
    daemon.stop().await;
    without.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_conversation_the_bridge_lets_go_opens_in_a_terminal_and_a_busy_one_stays() {
    let daemon = TestDaemon::start(Options::default()).await;
    let feed = FakeFeed::start(daemon.bridge_socket.clone()).await;
    feed.await_feed(WAIT).await;
    let folder = tempfile::tempdir().expect("folder");
    let cwd = folder.path().to_string_lossy().into_owned();
    feed.handoff("s-busy", json!({"error": "busy"}));
    let argv = ["/bin/sh", "-c", "echo resumed-$((40+2)); sleep 30"];
    feed.handoff("s-1", json!({"cwd": cwd, "argv": argv}));
    let mut phone = pair_lan_phone(&daemon).await;
    greet(&mut phone).await;
    let session = |id: &str| json!({"backend": "claude-code", "session_id": id});

    let busy = ask(
        &mut phone,
        3,
        "mux.handoff",
        json!({"session": session("s-busy")}),
    )
    .await;
    assert_eq!(refusal(&busy), ErrorKind::AgentBusy);
    let unknown = ask(
        &mut phone,
        4,
        "mux.handoff",
        json!({"session": session("s-9")}),
    )
    .await;
    assert_eq!(refusal(&unknown), ErrorKind::NotFound);
    let params = json!({"session": session("s-1"), "provider": "broski"});
    let opened: CreateAnswer = result(ask(&mut phone, 5, "mux.handoff", params).await);
    let asked = feed.of_type("link_handoff");
    assert_eq!(
        (&asked[2]["backend"], &asked[2]["session"]),
        (&json!("claude-code"), &json!("s-1"))
    );
    let Event::TerminalUpserted(upserted) = event(
        &mut phone,
        |event| matches!(event, Event::TerminalUpserted(up) if up.terminal.id == opened.terminal),
    )
    .await
    else {
        unreachable!("only an upsert is taken");
    };
    assert_eq!(upserted.terminal.cwd.as_deref(), Some(cwd.as_str()));
    let channel = attach(&mut phone, 6, &opened.terminal, "observe").await;
    until_output(&mut phone, channel, "resumed-42").await;
    feed.stop().await;
    daemon.stop().await;
}
