//! The Rex connector's calls against a fake Rex server: sends gated as Rex allows, interrupts and
//! screen reads, terminals made where the phone asked, closes undone, uploads, and a control
//! connection that drops and comes back.

mod common;

use std::time::Duration;

use broski_mux::{
    AttachRequest, CreateRequest, Downstream, MuxHub, SendOutcome, SendRequest, UploadRequest,
};
use broski_mux_proto::{AttachMode, ErrorKind, Resize, SendGate, CLOSE_PROVIDER_GONE};
use common::fake_rex::FakeRex;
use common::{next_item, upload};
use serde_json::json;

const T1: &str = "rex:default/block:b1";

fn send(gate: SendGate) -> SendRequest {
    SendRequest {
        text: "hello".to_owned(),
        submit: true,
        gate,
    }
}

fn create(group: Option<&str>) -> CreateRequest {
    CreateRequest {
        cwd: "/tmp".to_owned(),
        argv: None,
        group: group.map(str::to_owned),
    }
}

fn status(state: &str) -> serde_json::Value {
    json!([{"state": state, "updated_at": "2026-12-06T10:00:00Z"}])
}

async fn held_for_undo(hub: &MuxHub, id: &str) -> bool {
    hub.subscribe()
        .0
        .terminals
        .iter()
        .any(|t| t.id == id && t.undo_until_ms.is_some())
}

#[tokio::test]
async fn a_send_goes_as_one_paste_and_enter_unless_its_gate_refuses() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let refused = hub
        .send(T1, send(SendGate::RespectHuman))
        .await
        .expect("answered");
    assert_eq!(
        refused,
        SendOutcome::Unsupported,
        "Rex has no human-typing signal"
    );
    assert_eq!(
        hub.send(T1, send(SendGate::RequireIdle)).await,
        Ok(SendOutcome::Busy)
    );
    fake.world().blocks.get_mut("block:b1").expect("b1").status = status("blocked");
    assert_eq!(
        hub.send(T1, send(SendGate::RequireIdle)).await,
        Ok(SendOutcome::Blocked)
    );
    assert!(
        fake.world().writes.is_empty(),
        "nothing typed past a refusal"
    );

    fake.world().blocks.get_mut("block:b1").expect("b1").status = status("idle");
    assert_eq!(
        hub.send(T1, send(SendGate::RequireIdle)).await,
        Ok(SendOutcome::Sent)
    );
    assert_eq!(fake.world().writes, ["<paste>hello", "\r"]);
    hub.interrupt(T1).await.expect("interrupted");
    assert_eq!(
        fake.world().writes.last().map(String::as_str),
        Some("\u{3}")
    );
    assert_eq!(hub.read_screen(T1, 2).await.expect("read"), "three\nfour");
}

#[tokio::test]
async fn a_terminal_opens_in_the_group_named_else_in_broskis_own_session() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let id = hub
        .create(None, create(Some("rex:default/window:w1")))
        .await
        .expect("created in the window's session");
    assert!(
        hub.subscribe().0.terminals.iter().any(|t| t.id == id),
        "reported before the answer"
    );
    let window = &fake.calls("session.new_window")[0];
    assert_eq!(
        (window["session_id"].clone(), window["focus"].clone()),
        (json!("session:s1"), json!(false))
    );
    assert_eq!(window["layout"]["block"]["options"], json!({"cwd": "/tmp"}));

    let own = hub
        .create(Some("rex:default"), create(None))
        .await
        .expect("created");
    assert_eq!(fake.calls("session.create")[0]["label"], "Broski");
    let again = hub
        .create(Some("rex:default"), create(None))
        .await
        .expect("created");
    assert_eq!(
        fake.calls("session.create").len(),
        1,
        "Broski's session is made once"
    );
    assert_ne!(own, again);
    let missing = hub
        .create(None, create(Some("rex:default/window:nowhere")))
        .await;
    assert_eq!(
        missing.map_err(|error| error.kind),
        Err(ErrorKind::NotFound)
    );
}

#[tokio::test]
async fn only_the_newest_close_within_its_time_is_undone_and_handed_back() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let older = hub
        .create(None, create(Some("rex:default/session:s1")))
        .await
        .expect("made");
    hub.close(&older, 30).await.expect("closed");
    hub.close(T1, 30).await.expect("closed");
    let closes = fake.calls("block.close");
    assert!(closes.iter().all(|close| close["undoable"] == true));
    assert!(held_for_undo(&hub, T1).await && held_for_undo(&hub, &older).await);
    let refused = hub.undo_close(&older).await.map_err(|error| error.kind);
    assert_eq!(
        refused,
        Err(ErrorKind::Conflict),
        "Rex would reopen the newer close"
    );

    hub.undo_close(T1).await.expect("undone");
    assert!(fake.methods().iter().any(|m| m == "client.undo_close"));
    let handed = fake.calls("session.disown_block");
    assert_eq!(
        handed.last().map(|call| call["block_ids"].clone()),
        Some(json!(["block:b1"]))
    );
    let back = hub.subscribe().0;
    assert!(back
        .terminals
        .iter()
        .any(|t| t.id == T1 && t.undo_until_ms.is_none()));

    hub.close(T1, 0).await.expect("closed for good");
    assert_eq!(
        fake.calls("block.close")
            .last()
            .map(|c| c["undoable"].clone()),
        Some(json!(false))
    );
    let deadline = tokio::time::Instant::now() + common::WAIT;
    while hub.subscribe().0.terminals.iter().any(|t| t.id == T1) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the closed terminal stayed"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn an_upload_streams_as_it_arrives_is_half_closed_and_its_path_typed_by_rex() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let bytes: Vec<u8> = (0..150_000u32).map(|i| (i % 251) as u8).collect();
    let uploaded = upload(&hub, T1, "../notes.txt", &bytes)
        .await
        .expect("uploaded");
    assert!(uploaded.pasted);
    assert_eq!(uploaded.path, "notes.txt");
    let begun = fake.calls("com.superlogical.terminal.upload_begin");
    assert_eq!(begun[0]["args"]["size"], bytes.len());
    assert_eq!(fake.world().uploads, [("../notes.txt".to_owned(), bytes)]);

    let request = UploadRequest {
        name: "half.bin".to_owned(),
        size: 10,
    };
    let mut half = hub.upload(T1, request).await.expect("begun");
    half.write(b"12345").await.expect("written");
    drop(half);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        fake.world().uploads.len(),
        1,
        "a dropped upload keeps nothing"
    );
}

#[tokio::test]
async fn a_dropped_control_connection_resumes_its_client_and_a_new_client_ends_the_channels() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let size = Resize {
        cols: 80,
        rows: 24,
        cell_w_px: 0,
        cell_h_px: 0,
    };
    let request = AttachRequest {
        mode: AttachMode::Passive,
        size,
        facts: None,
    };
    let mut watching = hub.attach(T1, request).await.expect("attached");
    assert!(matches!(
        next_item(&mut watching.attached.feed).await,
        Downstream::Reset(_)
    ));

    fake.drop_control();
    fake.until("the client resumed and read the picture again", |world| {
        let boots = world
            .calls
            .iter()
            .filter(|(m, _)| m == "session.bootstrap")
            .count();
        world.resumed == 1 && boots == 2
    })
    .await;
    fake.output("block:b1", b"still here");
    loop {
        match next_item(&mut watching.attached.feed).await {
            Downstream::Output(bytes) if bytes.ends_with(b"still here") => break,
            Downstream::Closed(closed) => panic!("a resumed client kept its channels: {closed:?}"),
            _ => {}
        }
    }

    fake.world().token.clear();
    fake.drop_control();
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut watching.attached.feed).await {
            break closed;
        }
    };
    assert_eq!(
        closed.reason, CLOSE_PROVIDER_GONE,
        "a new client's streams are not the old one's"
    );
}
