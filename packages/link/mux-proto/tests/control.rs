use broski_mux_proto::limits::MAX_CONTROL_BYTES;
use broski_mux_proto::{
    control_frame, ControlError, ErrorKind, Frame, FromMachine, Kind, Outcome, Reply, Request,
    ServerEvent,
};
use serde_json::{json, Map, Value};

fn object(value: Value) -> Map<String, Value> {
    value.as_object().expect("an object").clone()
}

#[test]
fn a_request_round_trips_inside_its_channel_zero_frame() {
    let request = Request {
        id: 7,
        method: "mux.hello".into(),
        params: object(json!({"client": "test phone", "features": []})),
    };
    let bytes = control_frame(&request.encode());
    let frame = Frame::decode(&bytes).expect("frame");
    assert_eq!((frame.channel, frame.kind), (0, Kind::Data));
    assert_eq!(Request::decode(frame.payload), Ok(request));
}

#[test]
fn answers_and_events_keep_their_wire_shape() {
    let answer = Reply::result(7, json!({"instance_id": "ab"}));
    assert_eq!(
        serde_json::from_slice::<Value>(&answer.encode()).expect("json"),
        json!({"id": 7, "result": {"instance_id": "ab"}})
    );
    let refusal = Reply::error(8, ErrorKind::HumanTyping, "someone is typing");
    assert_eq!(
        serde_json::from_slice::<Value>(&refusal.encode()).expect("json"),
        json!({"id": 8, "error": {"kind": "human_typing", "message": "someone is typing"}})
    );
    let event = ServerEvent {
        event: "terminal_removed".into(),
        data: object(json!({"terminal": "broski/1"})),
    };
    assert_eq!(
        serde_json::from_slice::<Value>(&event.encode()).expect("json"),
        json!({"event": "terminal_removed", "data": {"terminal": "broski/1"}})
    );

    for message in [answer.clone(), refusal.clone()] {
        assert_eq!(
            FromMachine::decode(&message.encode()),
            Ok(FromMachine::Reply(message))
        );
    }
    assert_eq!(
        FromMachine::decode(&event.encode()),
        Ok(FromMachine::Event(event))
    );
}

#[test]
fn every_error_kind_has_its_snake_case_name() {
    let kinds = [
        (ErrorKind::NotFound, "not_found"),
        (ErrorKind::ProviderOffline, "provider_offline"),
        (ErrorKind::Finished, "finished"),
        (ErrorKind::HumanTyping, "human_typing"),
        (ErrorKind::AgentBusy, "agent_busy"),
        (ErrorKind::AgentBlocked, "agent_blocked"),
        (ErrorKind::Unsupported, "unsupported"),
        (ErrorKind::Invalid, "invalid"),
        (ErrorKind::Capacity, "capacity"),
        (ErrorKind::Conflict, "conflict"),
    ];
    for (kind, name) in kinds {
        assert_eq!(serde_json::to_value(kind).expect("json"), json!(name));
    }
}

#[test]
fn an_answer_carries_exactly_one_outcome() {
    for bad in [
        json!({"id": 1}),
        json!({"id": 1, "result": {}, "error": {"kind": "invalid", "message": ""}}),
        json!({"id": 1, "result": {}, "extra": true}),
    ] {
        let decoded = FromMachine::decode(bad.to_string().as_bytes());
        assert!(
            matches!(decoded, Err(ControlError::Malformed { id: Some(1), .. })),
            "{bad} decoded as {decoded:?}"
        );
    }
    let ok = FromMachine::decode(br#"{"id":1,"result":{}}"#);
    assert!(matches!(
        ok,
        Ok(FromMachine::Reply(Reply {
            outcome: Outcome::Result(_),
            ..
        }))
    ));
}

#[test]
fn a_malformed_request_still_names_its_id_when_it_has_one() {
    assert!(matches!(
        Request::decode(br#"{"id":4,"method":"mux.hello","params":[]}"#),
        Err(ControlError::Malformed { id: Some(4), .. })
    ));
    assert!(matches!(
        Request::decode(br#"{"id":4,"method":"mux.hello"}"#),
        Err(ControlError::Malformed { id: Some(4), .. })
    ));
    assert!(matches!(
        Request::decode(b"not json"),
        Err(ControlError::Malformed { id: None, .. })
    ));
}

#[test]
fn a_control_message_past_its_bound_is_refused_unread() {
    let padding = "x".repeat(MAX_CONTROL_BYTES);
    let bytes = json!({"id": 1, "method": padding, "params": {}}).to_string();
    assert_eq!(
        Request::decode(bytes.as_bytes()),
        Err(ControlError::TooLarge {
            len: bytes.len(),
            max: MAX_CONTROL_BYTES
        })
    );
}
