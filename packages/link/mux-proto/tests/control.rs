use broski_mux_proto::limits::{MAX_CONTROL_BYTES, MAX_JSON_DEPTH, MAX_MACHINE_CONTROL_BYTES};
use broski_mux_proto::{
    control_frame, ControlError, ErrorKind, Event, Frame, FromMachine, Kind, Outcome, Preview,
    Previews, Reply, Request, ServerEvent,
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
fn previews_travel_as_an_event_without_a_seq() {
    let previews = Event::Previews(Previews {
        previews: vec![Preview {
            terminal: "tmux:default/%1".into(),
            text: "$ make\nok".into(),
        }],
    });
    let wire = json!({
        "event": "previews",
        "data": {"previews": [{"terminal": "tmux:default/%1", "text": "$ make\nok"}]}
    });
    assert_eq!(
        serde_json::from_slice::<Value>(&previews.encode()).expect("json"),
        wire
    );
    let Ok(FromMachine::Event(event)) = FromMachine::decode(&previews.encode()) else {
        panic!("an event");
    };
    assert_eq!(Event::try_from(event).expect("known"), previews);
    assert_eq!(previews.seq(), None, "previews change no state");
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
fn an_answer_may_be_larger_than_a_request_up_to_its_own_bound() {
    let padding = "x".repeat(MAX_CONTROL_BYTES);
    let answer = Reply::result(1, json!({ "state": padding })).encode();
    assert!(matches!(
        FromMachine::decode(&answer),
        Ok(FromMachine::Reply(_))
    ));
    let past = Reply::result(1, json!({ "state": "x".repeat(MAX_MACHINE_CONTROL_BYTES) })).encode();
    assert_eq!(
        FromMachine::decode(&past),
        Err(ControlError::TooLarge {
            id: Some(1),
            len: past.len(),
            max: MAX_MACHINE_CONTROL_BYTES
        })
    );
}

/// Past its bound a request is never parsed, but its id is read, at any size the link carries,
/// so it can be answered.
#[test]
fn a_request_past_its_bound_is_refused_unparsed_with_its_id() {
    for len in [MAX_CONTROL_BYTES, 4 * MAX_MACHINE_CONTROL_BYTES] {
        let text = "\\\"[{".repeat(len / 4);
        let bytes = format!(
            r#"{{"method":"mux.send","params":{{"text":"{text}","lines":[[[1]]]}},"id":7}}"#
        );
        let refused = Request::decode(bytes.as_bytes());
        assert_eq!(
            refused,
            Err(ControlError::TooLarge {
                id: Some(7),
                len: bytes.len(),
                max: MAX_CONTROL_BYTES
            })
        );
        assert_eq!(refused.unwrap_err().id(), Some(7));
    }
    let nameless = json!({"method": "x".repeat(MAX_CONTROL_BYTES)}).to_string();
    assert!(matches!(
        Request::decode(nameless.as_bytes()),
        Err(ControlError::TooLarge { id: None, .. })
    ));
    let cut = format!(r#"{{"id":7,"text":"{}"#, "x".repeat(MAX_CONTROL_BYTES));
    assert!(matches!(
        Request::decode(cut.as_bytes()),
        Err(ControlError::TooLarge { id: None, .. })
    ));
}

/// A request whose params are `levels` objects, one inside the next.
fn nested_request(id: Option<u64>, levels: usize) -> String {
    let params = format!("{}1{}", r#"{"a":"#.repeat(levels), "}".repeat(levels));
    match id {
        Some(id) => format!(r#"{{"id":{id},"method":"mux.hello","params":{params}}}"#),
        None => format!(r#"{{"method":"mux.hello","params":{params}}}"#),
    }
}

#[test]
fn a_request_nested_past_its_depth_bound_is_refused_with_its_id() {
    let at_bound = nested_request(Some(9), MAX_JSON_DEPTH - 1);
    assert!(Request::decode(at_bound.as_bytes()).is_ok());
    let over = nested_request(Some(9), MAX_JSON_DEPTH);
    assert!(matches!(
        Request::decode(over.as_bytes()),
        Err(ControlError::Malformed { id: Some(9), .. })
    ));
    let past_the_parser = nested_request(Some(9), 1_000);
    assert!(past_the_parser.len() < MAX_CONTROL_BYTES);
    assert!(matches!(
        Request::decode(past_the_parser.as_bytes()),
        Err(ControlError::Malformed { id: Some(9), .. })
    ));
    assert!(matches!(
        Request::decode(nested_request(None, 1_000).as_bytes()),
        Err(ControlError::Malformed { id: None, .. })
    ));
    let unclosed = format!(r#"{{"id":9,"params":{}"#, "[".repeat(1_000));
    assert!(matches!(
        Request::decode(unclosed.as_bytes()),
        Err(ControlError::Malformed { id: None, .. })
    ));
}

#[test]
fn brackets_inside_strings_do_not_count_toward_depth() {
    let text = format!(r#"\"{}\\"#, "[{".repeat(MAX_JSON_DEPTH));
    let request = format!(r#"{{"id":9,"method":"mux.hello","params":{{"text":"{text}"}}}}"#);
    let decoded = Request::decode(request.as_bytes()).expect("a shallow request");
    assert_eq!(
        decoded.params["text"],
        format!(r#""{}\"#, "[{".repeat(MAX_JSON_DEPTH))
    );
}
