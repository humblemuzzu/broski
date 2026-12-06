//! A machine for the phone apps' own tests: the real daemon and the real bridge of `Mac::on_lan`,
//! serving until stdin closes. It prints
//! `{"offer":"broski://pair?…","root":"<served dir>","uploads":"<the daemon's upload folder>"}` once
//! the bridge is up, then answers one JSON command per stdin line with one line:
//!
//! - `{"seed":"<title>"}` → `{"seeded":<session>}`: a session with one finished exchange in the root;
//!   with `"external":true` another client (a terminal) made it, so the phone may only watch it
//! - `{"script":<session>,"scenario":"<name>"}` → `{"scripted":<session>}`: the session's next run
//!   (names in `packages/bridge/scripts/dev-fake-bridge/scenarios.ts`)
//! - `{"run":<session>,"scenario":"<name>"}` → `{"running":<session>}`: another client (a
//!   terminal) starts a run of the session that plays the scenario, with no phone prompting it
//! - `{"release":<session>}` → `{"released":<session>}`: ends the hold the run waits in
//! - `{"locate":<group>,"session":<session>}` → `{"located":<group>}`: from now on the bridge
//!   recognises a terminal whose foreground process group is `<group>` as running the session
//! - `{"restart":true}` → `{"restarted":true}`: the bridge restarts in place, every run ended
//! - `{"latency":<ms>}` → `{"latency":<ms>}`: the LAN path's connections are dropped and those the
//!   phone makes again carry every byte `<ms>` late each way, which holds a large upload in flight
//! - `{"refuse":"<method>","refusal":"<name>"}` → `{"refused":"<method>"}`: the next `open` (an
//!   attach or a new session), `list` or `prompt` is answered with the named refusal (names in
//!   `packages/bridge/scripts/dev-fake-bridge/scenarios.ts`)
//!
//! A `<session>` is `{"backend":…,"sessionId":…}`; anything else is answered `{"error":"…"}`.

use std::time::Duration;

use broski_contract::SessionRef;
use broski_link_testkit::mac::Mac;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut mac = Mac::on_lan().await;
    println!(
        "{}",
        json!({
            "offer": mac.offer().await,
            "root": mac.root_text(),
            "uploads": mac.home.path.join("uploads"),
        })
    );
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(command) => run(&mut mac, &command).await,
            Err(_) => None,
        };
        let answer =
            answer.unwrap_or_else(|| json!({ "error": format!("unknown command: {line}") }));
        println!("{answer}");
    }
}

async fn run(mac: &mut Mac, command: &Value) -> Option<Value> {
    if let Some(title) = command["seed"].as_str() {
        let root = mac.root();
        let session = if command["external"] == json!(true) {
            mac.bridge.seed_external(&root, title).await
        } else {
            mac.bridge.seed(&root, title).await
        };
        return Some(json!({ "seeded": session }));
    }
    if let (Some(session), Some(scenario)) =
        (session(&command["script"]), command["scenario"].as_str())
    {
        mac.bridge.script(&session, scenario).await;
        return Some(json!({ "scripted": session }));
    }
    if let (Some(session), Some(scenario)) =
        (session(&command["run"]), command["scenario"].as_str())
    {
        mac.bridge.run(&session, scenario).await;
        return Some(json!({ "running": session }));
    }
    if let (Some(group), Some(session)) = (command["locate"].as_u64(), session(&command["session"]))
    {
        let group = u32::try_from(group).ok()?;
        mac.bridge.terminal(group, &session).await;
        return Some(json!({ "located": group }));
    }
    if let Some(session) = session(&command["release"]) {
        mac.bridge.release(&session).await;
        return Some(json!({ "released": session }));
    }
    if let (Some(method), Some(refusal)) = (command["refuse"].as_str(), command["refusal"].as_str())
    {
        mac.bridge.refuse(method, refusal).await;
        return Some(json!({ "refused": method }));
    }
    if let Some(ms) = command["latency"].as_u64() {
        let lan = mac.lan.as_ref()?;
        lan.latency(Duration::from_millis(ms));
        lan.drop_connections();
        return Some(json!({ "latency": ms }));
    }
    if command["restart"] == json!(true) {
        mac.bridge.restart().await;
        return Some(json!({ "restarted": true }));
    }
    None
}

fn session(value: &Value) -> Option<SessionRef> {
    serde_json::from_value(value.clone()).ok()
}
