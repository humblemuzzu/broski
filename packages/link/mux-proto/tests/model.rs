use broski_mux_proto::{
    Exit, Foreground, FullState, Group, HelloAnswer, LinkedSession, Owner, Provider, ProviderCaps,
    ProviderKind, ProviderState, Status, StatusState, Terminal,
};
use serde_json::{json, Value};

fn state() -> FullState {
    FullState {
        seq: 12,
        providers: vec![Provider {
            id: "herdr-core:default".into(),
            kind: ProviderKind::HerdrCore,
            label: "herdr-core".into(),
            state: ProviderState::Connected,
            detail: None,
            enabled: true,
            caps: ProviderCaps {
                passive_attach: true,
                size_control: true,
                status: true,
                ..ProviderCaps::default()
            },
        }],
        groups: vec![Group {
            id: "herdr-core:default/space-1".into(),
            provider: "herdr-core:default".into(),
            name: "broski".into(),
            cwd: Some("/Users/me/src/broski".into()),
            parent: None,
            order: 0,
        }],
        terminals: vec![Terminal {
            id: "herdr-core:default/t1fs".into(),
            provider: "herdr-core:default".into(),
            group: Some("herdr-core:default/space-1".into()),
            title: "pi".into(),
            cwd: Some("/Users/me/src/broski".into()),
            cols: 120,
            rows: 40,
            agent: Some("pi".into()),
            foreground: Some(Foreground {
                pid: Some(4242),
                name: "pi".into(),
                argv: None,
            }),
            status: Some(Status {
                state: StatusState::Blocked,
                kind: None,
                progress: Some(40),
                app: Some("pi".into()),
                title: None,
                msg: Some("Allow edit?".into()),
                at_ms: 1_800_000_000_000,
            }),
            owner: Some(Owner::AnotherScreen),
            exited: None,
            undo_until_ms: None,
            linked: Some(LinkedSession {
                backend: "pi".into(),
                session_id: "s-1".into(),
            }),
        }],
    }
}

#[test]
fn the_full_state_has_the_planned_json_shape() {
    let expected = json!({
        "seq": 12,
        "providers": [{
            "id": "herdr-core:default",
            "kind": "herdr_core",
            "label": "herdr-core",
            "state": "connected",
            "enabled": true,
            "caps": {
                "passive_attach": true,
                "size_control": true,
                "size_release": false,
                "automatic_input": false,
                "atomic_send": false,
                "undo_close": false,
                "native_upload": false,
                "status": true,
                "groups": false,
                "create": false,
                "read_screen": false,
                "clipboard": false
            }
        }],
        "groups": [{
            "id": "herdr-core:default/space-1",
            "provider": "herdr-core:default",
            "name": "broski",
            "cwd": "/Users/me/src/broski",
            "order": 0
        }],
        "terminals": [{
            "id": "herdr-core:default/t1fs",
            "provider": "herdr-core:default",
            "group": "herdr-core:default/space-1",
            "title": "pi",
            "cwd": "/Users/me/src/broski",
            "cols": 120,
            "rows": 40,
            "agent": "pi",
            "foreground": {"pid": 4242, "name": "pi"},
            "status": {
                "state": "blocked",
                "progress": 40,
                "app": "pi",
                "msg": "Allow edit?",
                "at_ms": 1_800_000_000_000u64
            },
            "owner": "another_screen",
            "linked": {"backend": "pi", "session_id": "s-1"}
        }]
    });
    let state = state();
    assert_eq!(serde_json::to_value(&state).expect("json"), expected);
    assert_eq!(
        serde_json::from_value::<FullState>(expected).expect("decodes"),
        state
    );
}

#[test]
fn the_empty_answers_of_a_machine_with_no_providers() {
    let hello = HelloAnswer {
        instance_id: "00ff".into(),
        providers: Vec::new(),
        features: vec!["upload".into()],
    };
    assert_eq!(
        serde_json::to_value(&hello).expect("json"),
        json!({"instance_id": "00ff", "providers": [], "features": ["upload"]})
    );
    let without =
        serde_json::from_value::<HelloAnswer>(json!({"instance_id": "00ff", "providers": []}));
    assert_eq!(
        without.expect("features default").features,
        Vec::<String>::new()
    );
    let empty = FullState {
        seq: 0,
        providers: Vec::new(),
        groups: Vec::new(),
        terminals: Vec::new(),
    };
    assert_eq!(
        serde_json::to_value(&empty).expect("json"),
        json!({"seq": 0, "providers": [], "groups": [], "terminals": []})
    );
}

#[test]
fn an_exited_terminal_and_unknown_fields() {
    let exited: Value = json!({"code": 1, "signal": 9});
    assert_eq!(
        serde_json::from_value::<Exit>(exited).expect("exit"),
        Exit {
            code: Some(1),
            signal: Some(9)
        }
    );
    let mut terminal = serde_json::to_value(&state().terminals[0]).expect("json");
    terminal["pinned"] = json!(true);
    assert!(
        serde_json::from_value::<Terminal>(terminal).is_err(),
        "a field off the model is refused, never ignored"
    );
}
