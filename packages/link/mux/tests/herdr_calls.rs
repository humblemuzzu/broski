//! The herdr-core connector's calls beside attach, against a scripted herdr-core: what each sends
//! and how each answer reads, uploads, and a send herdr-core holds for the person given up.

mod common;

use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use broski_mux::{
    Always, Connector, CreateRequest, Discovery, HerdrCore, MuxHub, SendOutcome, SendRequest,
};
use broski_mux_proto::{ErrorKind, ProviderState, SendGate};
use common::fake_herdr::{hello, terminal, FakeCore};
use common::{state_until, MemorySettings};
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
async fn uploads_with_terminal_put() {
    let fake = FakeCore::start(hello(&FEATURES), vec![terminal("t1", 120, 40)]).await;
    fake.answer(
        "terminal.put",
        json!({"path": "/Users/me/.local/state/herdr-core/default/files/t1/a.png", "bytes": 3}),
    );
    let core = Arc::new(HerdrCore::new("default", fake.socket.clone()));
    let source: Box<dyn Discovery> = Box::new(Always(Arc::clone(&core) as Arc<dyn Connector>));
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        vec![source],
        common::home(),
    )
    .await;
    state_until(&hub, "connected", |state| {
        state.providers[0].state == ProviderState::Connected
    })
    .await;
    let uploaded = core
        .upload("t1", "a.png", vec![1, 2, 3])
        .await
        .expect("put");
    assert_eq!(
        (uploaded.path.as_str(), uploaded.pasted),
        (
            "/Users/me/.local/state/herdr-core/default/files/t1/a.png",
            false
        )
    );
    let params = fake.call("terminal.put").await;
    let data = base64::engine::general_purpose::STANDARD.encode([1, 2, 3]);
    assert_eq!(
        params,
        json!({"terminal": "t1", "name": "a.png", "data": data})
    );
    let refused = core
        .upload("t1", "big", vec![0; (8 << 20) + 1])
        .await
        .expect_err("too big");
    assert_eq!(refused.kind, ErrorKind::Invalid);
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
