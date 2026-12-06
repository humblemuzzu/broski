//! The herdr-core connector against a scripted herdr-core on a real socket: the list and its
//! groups, events split anywhere across frames, `missed`, reconnecting, discovery, and the socket
//! check before a dial.

mod common;

use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use broski_mux::{AttachRequest, Discovery, Downstream, HerdrSessions};
use broski_mux_proto::{
    AttachMode, FullState, ProviderState, StatusState, Terminal, CLOSE_PROVIDER_GONE,
};
use common::fake_herdr::{hello, terminal, FakeCore, CREDIT};
use common::{grid, next_item, state_until};
use serde_json::{json, Value};
use tokio::net::UnixListener;

const FEATURES: [&str; 6] = [
    "framed",
    "attach",
    "events",
    "status",
    "automatic_input",
    "size_control",
];

/// t1 in the app's first tab and working in claude, t2 placed by its labels and running vim, t3
/// finished, a terminal on another machine, and t4, a shell no screen shows.
fn listed() -> Vec<Value> {
    let mut working = terminal("t1", 120, 40);
    working["status"] = json!({"state": "working", "app": "claude", "title": "", "msg": "fixing"});
    working["status_ms"] = json!(7);
    working["labels"] = json!({"where": "notes / 1"});
    let mut labelled = terminal("t2", 80, 24);
    labelled["labels"] = json!({"herdr.space": "p9", "herdr.tab": "c9", "where": "api / review"});
    labelled["foreground"] =
        json!({"pid": 9, "name": "vim", "argv": ["vim"], "cwd": "/Users/me/api"});
    let mut finished = terminal("t3", 80, 24);
    finished["state"] = json!("finished");
    vec![
        working,
        labelled,
        finished,
        terminal("box/t7", 80, 24),
        terminal("t4", 80, 24),
    ]
}

fn document(tab_of_t4: &str) -> Value {
    let block = |terminal: &str| json!({"id": format!("x{terminal}"), "type": "block", "content": {"terminal": terminal}});
    let mut first = vec![block("t1"), block("box/t7")];
    let mut second = Vec::new();
    match tab_of_t4 {
        "c1" => first.push(block("t4")),
        _ => second.push(block("t4")),
    }
    json!({"spaces": [
        {"id": "p1", "name": "", "folder": "/Users/me/src/notes", "tabs": [
            {"id": "c1", "name": "", "root": {"id": "c1", "type": "row", "children": first}},
            {"id": "c2", "name": "tests", "root": {"id": "c2", "type": "column", "children": second}},
        ]},
        {"id": "p2", "name": "remote", "folder": "/srv", "machine": "box", "tabs": []},
    ]})
}

async fn connected(fake: &FakeCore) -> (broski_mux::MuxHub, FullState) {
    let hub = fake.connected().await;
    let (state, _) = hub.subscribe();
    (hub, state)
}

fn find<'a>(state: &'a FullState, native: &str) -> Option<&'a Terminal> {
    let id = format!("herdr-core:default/{native}");
    state.terminals.iter().find(|terminal| terminal.id == id)
}

/// The scripted core with the app's document placing t4 in tab `c2`, and the hub listing it.
async fn listing() -> (FakeCore, broski_mux::MuxHub, FullState) {
    let fake = FakeCore::start(hello(&FEATURES), listed()).await;
    fake.lock().document = document("c2");
    let (hub, state) = connected(&fake).await;
    (fake, hub, state)
}

fn event(seq: u64, kind: &str, terminal: &str, data: Value) -> Value {
    json!({"jsonrpc": "2.0", "method": "event",
        "params": {"seq": seq, "type": kind, "terminal": terminal, "data": data}})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lists_live_terminals_in_the_apps_spaces_and_tabs() {
    let (_fake, _hub, state) = listing().await;
    let provider = &state.providers[0];
    assert_eq!(
        (provider.label.as_str(), provider.caps.status),
        ("Herdr", true)
    );
    assert!(provider.caps.size_control && provider.caps.passive_attach && provider.caps.create);
    let ids: Vec<&str> = state.terminals.iter().map(|t| &t.id[19..]).collect();
    assert_eq!(
        ids,
        ["t1", "t2", "t4"],
        "finished terminals and other machines' are left out"
    );
    let groups: Vec<(&str, &str, Option<&str>)> = state
        .groups
        .iter()
        .map(|g| {
            (
                &g.id[19..],
                g.name.as_str(),
                g.parent.as_deref().map(|p| &p[19..]),
            )
        })
        .collect();
    assert_eq!(
        groups,
        [
            ("space:p1", "notes", None),
            ("tab:c1", "1", Some("space:p1")),
            ("tab:c2", "tests", Some("space:p1")),
            ("space:p9", "api", None),
            ("tab:c9", "review", Some("space:p9")),
        ],
        "the app's spaces and tabs, a space on another machine left out, and labels for the rest"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_terminal_carries_its_agent_status_folder_and_group() {
    let (_fake, _hub, state) = listing().await;
    let t1 = find(&state, "t1").expect("t1");
    assert_eq!(t1.group.as_deref(), Some("herdr-core:default/tab:c1"));
    assert_eq!(
        t1.agent.as_deref(),
        Some("claude"),
        "the app the program reports"
    );
    let status = t1.status.as_ref().expect("a status");
    assert_eq!(
        (status.state, status.msg.as_deref(), status.at_ms),
        (StatusState::Working, Some("fixing"), 7)
    );
    let t2 = find(&state, "t2").expect("t2");
    assert_eq!(t2.group.as_deref(), Some("herdr-core:default/tab:c9"));
    assert_eq!(
        (t2.agent.as_deref(), t2.title.as_str()),
        (Some("vim"), "vim"),
        "what runs in it now"
    );
    assert_eq!(t2.cwd.as_deref(), Some("/Users/me/api"));
    let t4 = find(&state, "t4").expect("t4");
    assert_eq!(
        (t4.agent.as_deref(), t4.group.as_deref()),
        (Some("zsh"), Some("herdr-core:default/tab:c2"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn subscribes_once_to_everything_with_credit_for_a_burst() {
    let (fake, _hub, _) = listing().await;
    assert_eq!(
        fake.call("events.subscribe").await,
        json!({}),
        "one subscription to everything"
    );
    assert_eq!(fake.call("doc.get").await, json!({"name": "herdr-app"}));
    let credit = fake
        .until("the event stream's credit", |fake| {
            fake.frames
                .iter()
                .find(|(_, kind, _)| *kind == CREDIT)
                .map(|(_, _, p)| p.clone())
        })
        .await;
    assert_eq!(
        credit,
        (1u32 << 20).to_le_bytes(),
        "a burst of events never stalls the stream"
    );
}

/// `foreground` is not among the events `hc schema` lists, but herdr-core sends it whenever what
/// runs in a terminal, or where, changes (it looks every 500 ms).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn follows_events_split_anywhere_across_frames() {
    let (fake, hub, _) = listing().await;
    fake.lock().event_chunk = 5;
    let status = json!({"status": {"state": "idle", "app": "claude"}, "status_ms": 9});
    fake.event(event(2, "status", "t1", status));
    fake.event(event(3, "title", "t4", json!({"title": "build"})));
    fake.event(event(4, "created", "t5", terminal("t5", 90, 30)));
    fake.event(event(5, "removed", "t2", json!({})));
    fake.event(event(6, "size", "t1", json!({"cols": 100, "rows": 50})));
    let late = json!({"title": "an event already applied"});
    fake.event(event(6, "title", "t4", late));
    fake.event(event(7, "created", "box/t8", terminal("box/t8", 80, 24)));
    let make = json!({"pid": 12, "name": "make", "argv": ["make"], "cwd": "/Users/me/build"});
    fake.event(event(8, "foreground", "t4", make));
    let state = state_until(&hub, "every event applied", |state| {
        find(state, "t4").is_some_and(|t4| t4.agent.as_deref() == Some("make"))
            && find(state, "t2").is_none()
    })
    .await;
    let t1 = find(&state, "t1").expect("t1");
    assert_eq!(
        t1.status.as_ref().map(|s| (s.state, s.at_ms)),
        Some((StatusState::Idle, 9))
    );
    assert_eq!((t1.cols, t1.rows), (100, 50));
    let t4 = find(&state, "t4").expect("t4");
    assert_eq!(t4.title, "build", "an old seq is dropped");
    assert_eq!(t4.cwd.as_deref(), Some("/Users/me/build"));
    assert_eq!(
        state.terminals.len(),
        3,
        "t5 came in; another machine's terminal never does"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_layout_is_read_again_on_its_event_and_missed_replaces_everything() {
    let (fake, hub, _) = listing().await;
    fake.event(event(2, "created", "t5", terminal("t5", 90, 30)));
    fake.lock().document = document("c1");
    fake.event(json!({"jsonrpc": "2.0", "method": "event",
        "params": {"seq": 3, "type": "doc", "data": {"name": "herdr-app", "version": 2}}}));
    let state = state_until(&hub, "the layout read again", |state| {
        find(state, "t4").is_some_and(|t4| t4.group.as_deref() == Some("herdr-core:default/tab:c1"))
    })
    .await;
    assert_eq!(
        find(&state, "t5").expect("t5").group,
        None,
        "neither shown nor labelled"
    );

    fake.event(json!({"jsonrpc": "2.0", "method": "missed",
        "params": {"seq": 40, "terminals": [terminal("t9", 80, 24)]}}));
    let state = state_until(&hub, "the missed snapshot", |state| {
        state.terminals.len() == 1
    })
    .await;
    assert!(
        find(&state, "t9").is_some(),
        "a missed snapshot replaces everything"
    );
    fake.event(event(41, "title", "t9", json!({"title": "after"})));
    state_until(&hub, "an event after missed", |state| {
        find(state, "t9").is_some_and(|t9| t9.title == "after")
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn reconnects_after_the_core_goes_away() {
    let fake = FakeCore::start(hello(&FEATURES), listed()).await;
    let (hub, _) = connected(&fake).await;
    let request = AttachRequest {
        mode: AttachMode::Observe,
        size: grid(80, 24),
        facts: None,
    };
    let mut attached = hub
        .attach("herdr-core:default/t1", request)
        .await
        .expect("attached")
        .attached;

    fake.drop_connections();
    let state = state_until(&hub, "the loss reported", |state| {
        state.providers[0].state == ProviderState::NotRunning
    })
    .await;
    assert!(
        state.terminals.is_empty(),
        "nothing is listed while the core is away"
    );
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut attached.feed).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, CLOSE_PROVIDER_GONE);

    let state = state_until(&hub, "connected again", |state| {
        state.providers[0].state == ProviderState::Connected && state.terminals.len() == 3
    })
    .await;
    assert_eq!(fake.lock().connections, 2);
    assert_eq!(state.providers[0].detail, None);

    fake.stop();
    let state = state_until(&hub, "the core gone", |state| {
        state.providers[0].detail.as_deref() == Some("herdr-core is not running")
    })
    .await;
    assert_eq!(state.providers[0].state, ProviderState::NotRunning);
}

#[tokio::test]
async fn discovers_each_session_socket_and_skips_holders() {
    let state = tempfile::tempdir().expect("a state dir");
    let mut listeners = Vec::new();
    for (session, file) in [
        ("default", "default.sock"),
        ("default", "default.holder.ab12cd34.sock"),
        ("work", "work.sock"),
        ("stray", "other.sock"),
    ] {
        let dir = state.path().join(session);
        std::fs::create_dir_all(&dir).expect("a session dir");
        listeners.push(UnixListener::bind(dir.join(file)).expect("a socket"));
    }
    std::fs::create_dir(state.path().join("notes")).expect("a session dir");
    std::fs::write(state.path().join("notes/notes.sock"), b"").expect("a file");

    let found = HerdrSessions::in_state(state.path().to_path_buf())
        .discover()
        .await;
    let found: Vec<(&str, &str)> = found.iter().map(|c| (c.id(), c.label())).collect();
    assert_eq!(
        found,
        [
            ("herdr-core:default", "Herdr"),
            ("herdr-core:work", "Herdr (work)")
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_socket_others_could_have_replaced() {
    let fake = FakeCore::start(hello(&FEATURES), listed()).await;
    let session = fake.socket.parent().expect("its dir").to_path_buf();
    std::fs::set_permissions(&session, std::fs::Permissions::from_mode(0o770)).expect("chmod");
    let hub = fake.hub().await;
    let state = state_until(&hub, "the refusal", |state| {
        state.providers[0].state == ProviderState::Error
    })
    .await;
    let detail = state.providers[0].detail.clone().unwrap_or_default();
    assert!(detail.contains("writable by others"), "{detail}");
    assert_eq!(
        hub.status().providers[0].detail.as_deref(),
        Some(detail.as_str()),
        "the daemon's status, which doctor reads, says why"
    );
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.lock().connections, 0, "never dialed");

    std::fs::set_permissions(&session, std::fs::Permissions::from_mode(0o700)).expect("chmod");
    state_until(&hub, "connected once safe", |state| {
        state.providers[0].state == ProviderState::Connected
    })
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refuses_a_core_it_does_not_speak() {
    for (key, value, said) in [
        ("generation", json!(2), "generation 2"),
        ("version", json!("0.1.5"), "older than 0.1.11"),
    ] {
        let mut answer = hello(&FEATURES);
        answer[key] = value;
        let fake = FakeCore::start(answer, listed()).await;
        let hub = fake.hub().await;
        let state = state_until(&hub, "the refusal", |state| {
            state.providers[0].state == ProviderState::Error
        })
        .await;
        let detail = state.providers[0].detail.clone().unwrap_or_default();
        assert!(detail.contains(said), "{detail}");
        assert!(
            fake.lock().calls.is_empty(),
            "nothing asked of a core it does not speak"
        );
    }
}
