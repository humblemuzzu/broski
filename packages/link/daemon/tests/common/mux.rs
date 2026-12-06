//! A test phone's side of the mux streams: requests and their answers, events, and what one
//! channel receives, each taken in order from what the phone's link delivered.

use std::time::Duration;

use broski_link_core::{STREAM_MUX_CTRL, STREAM_MUX_DATA};
use broski_mux_proto::{
    control_frame, Closed, ErrorKind, Event, Frame, FromMachine, Kind, Outcome, Reply, Request,
    Reset, Resize, SizeControl,
};
use serde_json::{Map, Value};
use tokio::time::Instant;

use super::phone::Phone;

pub const WAIT: Duration = Duration::from_secs(10);

pub fn request(id: u64, method: &str, params: Value) -> Vec<u8> {
    let params: Map<String, Value> = match params {
        Value::Object(params) => params,
        _ => Map::new(),
    };
    let request = Request {
        id,
        method: method.to_owned(),
        params,
    };
    control_frame(&request.encode())
}

/// Removes and returns the first message `matches` accepts, stepping the link until one comes.
pub async fn take(phone: &mut Phone, matches: impl Fn(u32, &[u8]) -> bool) -> (u32, Vec<u8>) {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(index) = phone
            .messages
            .iter()
            .position(|(stream, bytes)| matches(*stream, bytes))
        {
            return phone.messages.remove(index);
        }
        assert!(
            Instant::now() < deadline,
            "the awaited mux message never came"
        );
        phone.step().await;
    }
}

fn control(stream: u32, bytes: &[u8]) -> Option<FromMachine> {
    let frame = Frame::decode(bytes).ok()?;
    (stream == STREAM_MUX_CTRL && frame.channel == 0)
        .then(|| FromMachine::decode(frame.payload).ok())
        .flatten()
}

pub async fn ask(phone: &mut Phone, id: u64, method: &str, params: Value) -> Reply {
    phone
        .send(STREAM_MUX_CTRL, &request(id, method, params))
        .await;
    reply(phone, id).await
}

/// The answer to request `id`, asked already.
pub async fn reply(phone: &mut Phone, id: u64) -> Reply {
    let (stream, bytes) = take(phone, |stream, bytes| {
        matches!(control(stream, bytes), Some(FromMachine::Reply(reply)) if reply.id == id)
    })
    .await;
    match control(stream, &bytes) {
        Some(FromMachine::Reply(reply)) => reply,
        _ => unreachable!("taken as a reply"),
    }
}

/// How many answers to request `id` wait among the messages the phone has not taken.
pub fn replies(phone: &Phone, id: u64) -> usize {
    phone
        .messages
        .iter()
        .filter(|(stream, bytes)| {
            matches!(control(*stream, bytes), Some(FromMachine::Reply(reply)) if reply.id == id)
        })
        .count()
}

pub fn result<T: serde::de::DeserializeOwned>(reply: Reply) -> T {
    match reply.outcome {
        Outcome::Result(value) => serde_json::from_value(value).expect("the answer's shape"),
        Outcome::Error(error) => panic!("refused: {error:?}"),
    }
}

pub fn refusal(reply: &Reply) -> ErrorKind {
    match &reply.outcome {
        Outcome::Error(error) => error.kind,
        Outcome::Result(value) => panic!("answered {value}, not refused"),
    }
}

/// The first event `matches` accepts; events before it are dropped.
pub async fn event(phone: &mut Phone, matches: impl Fn(&Event) -> bool) -> Event {
    let deadline = Instant::now() + WAIT;
    loop {
        let (stream, bytes) = take(phone, |stream, bytes| {
            matches!(control(stream, bytes), Some(FromMachine::Event(_)))
        })
        .await;
        let Some(FromMachine::Event(event)) = control(stream, &bytes) else {
            unreachable!("taken as an event");
        };
        let event = Event::try_from(event).expect("a known event");
        if matches(&event) {
            return event;
        }
        assert!(Instant::now() < deadline, "the awaited event never came");
    }
}

/// What one channel receives.
#[derive(Debug, PartialEq, Eq)]
pub enum Out {
    Data(Vec<u8>),
    Size(SizeControl),
    Reset(Reset),
    Close(Closed),
}

fn of_channel(channel: u32, stream: u32, bytes: &[u8]) -> Option<Out> {
    let frame = Frame::decode(bytes).ok()?;
    if frame.channel != channel {
        return None;
    }
    match (stream, frame.kind) {
        (STREAM_MUX_DATA, Kind::Data) => Some(Out::Data(frame.payload.to_vec())),
        (STREAM_MUX_DATA, Kind::SizeControl) => {
            SizeControl::decode(frame.payload).ok().map(Out::Size)
        }
        (STREAM_MUX_DATA, Kind::Reset) => Reset::decode(frame.payload).ok().map(Out::Reset),
        (STREAM_MUX_CTRL, Kind::Close) => Closed::decode(frame.payload).ok().map(Out::Close),
        _ => None,
    }
}

pub async fn next_out(phone: &mut Phone, channel: u32) -> Out {
    let (stream, bytes) = take(phone, |stream, bytes| {
        of_channel(channel, stream, bytes).is_some()
    })
    .await;
    of_channel(channel, stream, &bytes).expect("taken for this channel")
}

/// Everything the channel receives until its output contains `needle`, and that output.
pub async fn until_output(phone: &mut Phone, channel: u32, needle: &str) -> (String, Vec<Out>) {
    let deadline = Instant::now() + WAIT;
    let mut seen = Vec::new();
    let mut text = Vec::new();
    loop {
        assert!(
            Instant::now() < deadline,
            "no {needle:?} in {:?}",
            String::from_utf8_lossy(&text)
        );
        let out = next_out(phone, channel).await;
        if let Out::Data(bytes) = &out {
            text.extend_from_slice(bytes);
        }
        assert!(
            !matches!(out, Out::Close(_)),
            "closed before {needle:?}: {out:?}"
        );
        seen.push(out);
        let output = String::from_utf8_lossy(&text);
        if output.contains(needle) {
            return (output.into_owned(), seen);
        }
    }
}

/// The history a RESET announced: exactly its `history_bytes` of output, sizes aside, and none
/// after it while the terminal stays quiet.
pub async fn history(phone: &mut Phone, channel: u32, reset: Reset) -> Vec<u8> {
    let len = reset.history_bytes as usize;
    let mut history = Vec::new();
    while history.len() < len {
        match next_out(phone, channel).await {
            Out::Data(bytes) => history.extend_from_slice(&bytes),
            Out::Size(_) => {}
            other => panic!("{other:?} inside the history"),
        }
    }
    assert_eq!(
        history.len(),
        len,
        "the RESET counts the replay that follows"
    );
    idle(phone, Duration::from_millis(300)).await;
    let more = phone
        .messages
        .iter()
        .any(|(stream, bytes)| matches!(of_channel(channel, *stream, bytes), Some(Out::Data(_))));
    assert!(!more, "a quiet terminal sent output past its history");
    history
}

/// Steps the link for `wait`, so the phone keeps acknowledging what arrives.
pub async fn idle(phone: &mut Phone, wait: Duration) {
    let until = Instant::now() + wait;
    while Instant::now() < until {
        phone.step().await;
    }
}

pub async fn type_keys(phone: &mut Phone, channel: u32, text: &str) {
    let frame = Frame {
        channel,
        kind: Kind::Data,
        payload: text.as_bytes(),
    };
    phone.send(STREAM_MUX_CTRL, &frame.encode()).await;
}

pub async fn resize(phone: &mut Phone, channel: u32, cols: u16, rows: u16) {
    let size = Resize {
        cols,
        rows,
        cell_w_px: 8,
        cell_h_px: 16,
    };
    let frame = Frame {
        channel,
        kind: Kind::Resize,
        payload: &size.encode(),
    };
    phone.send(STREAM_MUX_CTRL, &frame.encode()).await;
}
