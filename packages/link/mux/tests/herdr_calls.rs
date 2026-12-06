//! The herdr-core connector's calls beside attach, against a scripted herdr-core: what each sends
//! and how each answer reads, uploads, and a send herdr-core holds for the person given up.

mod common;

use std::time::Duration;

use base64::Engine;
use broski_mux::{CreateRequest, MuxHub, SendOutcome, SendRequest, UploadRequest};
use broski_mux_proto::{ErrorKind, SendGate};
use common::fake_herdr::{hello, terminal, FakeCore};
use common::upload;
use serde_json::json;

const T1: &str = "herdr-core:default/t1";
const FEATURES: [&str; 3] = ["framed", "automatic_input", "size_control"];

async fn connected(features: &[&str]) -> (FakeCore, MuxHub) {
    let fake = FakeCore::start(hello(features), vec![terminal("t1", 120, 40)]).await;
    let hub = fake.connected().await;
    (fake, hub)
}

fn send(text: &str, gate: SendGate) -> SendRequest {
    SendRequest {
        text: text.to_owned(),
        submit: true,
        gate,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_send_is_terminal_send_and_its_refusals_read_as_outcomes() {
    let (fake, hub) = connected(&FEATURES).await;
    assert_eq!(
        hub.send(T1, send("hi", SendGate::RespectHuman)).await,
        Ok(SendOutcome::Sent)
    );
    assert_eq!(
        fake.call("terminal.send").await,
        json!({"terminal": "t1", "text": "hi"})
    );
    hub.send(T1, send("hi", SendGate::RequireIdle))
        .await
        .expect("sent");
    assert_eq!(fake.call("terminal.send").await["if"], "idle");
    for (kind, outcome) in [
        ("blocked", SendOutcome::Blocked),
        ("status_mismatch", SendOutcome::Busy),
    ] {
        fake.refuse("terminal.send", kind);
        assert_eq!(
            hub.send(T1, send("hi", SendGate::RequireIdle)).await,
            Ok(outcome)
        );
    }
    fake.refuse("terminal.send", "not_found");
    assert_eq!(
        hub.send(T1, send("hi", SendGate::RespectHuman))
            .await
            .map_err(|e| e.kind),
        Err(ErrorKind::NotFound)
    );
    let unsent = SendRequest {
        submit: false,
        ..send("draft", SendGate::RespectHuman)
    };
    assert_eq!(
        hub.send(T1, unsent).await,
        Ok(SendOutcome::Unsupported),
        "herdr-core always presses Enter"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_is_terminal_read_and_an_interrupt_terminal_interrupt() {
    let (fake, hub) = connected(&FEATURES).await;
    fake.answer(
        "terminal.read",
        json!({"text": "$ ls\n", "complete": true, "how": "screen"}),
    );
    assert_eq!(hub.read_screen(T1, 30).await.as_deref(), Ok("$ ls\n"));
    assert_eq!(
        fake.call("terminal.read").await,
        json!({"terminal": "t1", "lines": 30})
    );
    let remote = hub.read_screen("herdr-core:default/box/t7", 30).await;
    assert_eq!(
        remote.map_err(|e| e.kind),
        Err(ErrorKind::NotFound),
        "another machine's terminal"
    );
    hub.interrupt(T1).await.expect("interrupted");
    assert_eq!(
        fake.call("terminal.interrupt").await,
        json!({"terminal": "t1", "timeout": 0})
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_terminal_is_terminal_run_kept_as_the_app_runs_them() {
    let (fake, hub) = connected(&FEATURES).await;
    fake.answer("terminal.run", json!({"address": "t8"}));
    let folder = tempfile::tempdir().expect("a folder");
    let cwd = folder.path().to_string_lossy().into_owned();
    let create = |group: Option<&str>| CreateRequest {
        cwd: cwd.clone(),
        argv: Some(vec!["sh".to_owned()]),
        group: group.map(str::to_owned),
    };
    assert_eq!(
        hub.create(None, create(None)).await.as_deref(),
        Ok("herdr-core:default/t8")
    );
    assert_eq!(
        fake.call("terminal.run").await,
        json!({"cwd": cwd, "argv": ["sh"], "keep": true,
            "env": {"TERM": "xterm-256color", "COLORTERM": "truecolor"}})
    );
    let unknown = hub
        .create(None, create(Some("tab:nowhere")))
        .await
        .expect_err("no such group");
    assert_eq!(unknown.kind, ErrorKind::NotFound);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_close_kills_and_removes_and_nothing_is_undone() {
    let (fake, hub) = connected(&FEATURES).await;
    hub.close(T1, 0).await.expect("closed");
    let called: Vec<String> = fake
        .lock()
        .calls
        .iter()
        .map(|(method, _)| method.clone())
        .collect();
    assert_eq!(called[called.len() - 2..], ["terminal.kill", "terminal.rm"]);
    assert_eq!(
        hub.close(T1, 30).await.map_err(|e| e.kind),
        Err(ErrorKind::Unsupported)
    );
    assert_eq!(
        hub.undo_close(T1).await.map_err(|e| e.kind),
        Err(ErrorKind::Unsupported)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn uploads_in_pieces_herdr_core_takes_as_they_arrive() {
    let (fake, hub) = connected(&FEATURES).await;
    assert!(hub.providers()[0].caps.native_upload);
    let path = "/Users/me/.local/state/herdr-core/default/files/t1/a.png";
    fake.answer("terminal.put_begin", json!({"transfer": "x"}));
    fake.answer("terminal.put_chunk", json!({"bytes": 0}));
    fake.answer("terminal.put_finish", json!({"path": path, "bytes": 0}));
    let bytes: Vec<u8> = (0..1_500_000u32).map(|i| (i % 251) as u8).collect();
    let uploaded = upload(&hub, T1, "a.png", &bytes).await.expect("put");
    assert_eq!((uploaded.path.as_str(), uploaded.pasted), (path, false));
    let begun = fake.calls("terminal.put_begin");
    assert_eq!(begun.len(), 1);
    let transfer = begun[0]["transfer"]
        .as_str()
        .expect("a transfer id")
        .to_owned();
    assert!(transfer.len() >= 16 && transfer.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(
        (
            begun[0]["terminal"].clone(),
            begun[0]["name"].clone(),
            begun[0]["bytes"].clone()
        ),
        (json!("t1"), json!("a.png"), json!(bytes.len()))
    );
    let pieces = fake.calls("terminal.put_chunk");
    assert_eq!(pieces.len(), 2, "a 1 MiB piece, then the rest");
    assert_eq!(taken(&pieces, &transfer), bytes);
    assert_eq!(
        fake.calls("terminal.put_finish"),
        [json!({"transfer": transfer})]
    );
    assert!(fake.calls("terminal.put_abort").is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_upload_past_herdr_cores_cap_is_refused_and_a_dropped_one_given_up() {
    let (fake, hub) = connected(&FEATURES).await;
    fake.answer("terminal.put_begin", json!({"transfer": "x"}));
    let refused = upload(&hub, T1, "big", &vec![0; (8 << 20) + 1]).await;
    assert_eq!(refused.map_err(|error| error.kind), Err(ErrorKind::Invalid));
    let request = UploadRequest {
        name: "dropped.bin".to_owned(),
        size: 10,
    };
    let mut dropped = hub.upload(T1, request).await.expect("begun");
    dropped.write(b"12345").await.expect("written");
    drop(dropped);
    let aborted = fake.call("terminal.put_abort").await;
    assert_eq!(
        aborted["transfer"],
        fake.calls("terminal.put_begin")[0]["transfer"]
    );
}

/// The bytes of herdr-core's pieces of `transfer`, each checked to start where the last ended.
fn taken(pieces: &[serde_json::Value], transfer: &str) -> Vec<u8> {
    let mut taken = Vec::new();
    for piece in pieces {
        assert_eq!(piece["transfer"], transfer);
        assert_eq!(
            piece["offset"],
            taken.len(),
            "each piece at the offset received so far"
        );
        let data = piece["data"].as_str().expect("base64");
        let engine = base64::engine::general_purpose::STANDARD;
        taken.extend(engine.decode(data).expect("decodes"));
    }
    taken
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn gives_up_a_send_herdr_core_holds_for_the_person() {
    let (fake, hub) = connected(&FEATURES).await;
    fake.lock().hold_sends = true;
    let started = tokio::time::Instant::now();
    let held = hub.send(T1, send("hi", SendGate::RespectHuman)).await;
    assert_eq!(held, Ok(SendOutcome::HumanTyping));
    assert!(
        started.elapsed() >= Duration::from_secs(8) && started.elapsed() < Duration::from_secs(10)
    );
    assert!(fake
        .lock()
        .calls
        .iter()
        .any(|(method, _)| method == "$/cancelRequest"));
}
