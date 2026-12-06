//! Channel 0: one JSON control message per DATA frame on `STREAM_MUX_CTRL`. Every request gets
//! exactly one answer; events carry no id.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use thiserror::Error;

use crate::frame::{Frame, Kind, CONTROL_CHANNEL};
use crate::limits::MAX_CONTROL_BYTES;

#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    NotFound,
    ProviderOffline,
    Finished,
    HumanTyping,
    AgentBusy,
    AgentBlocked,
    Unsupported,
    Invalid,
    Capacity,
    Conflict,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ControlError {
    #[error("a control message of {len} bytes is over its bound of {max}")]
    TooLarge { len: usize, max: usize },
    /// `id` is the one the message named, when it named one: such a request can still be answered.
    #[error("a malformed control message: {detail}")]
    Malformed { id: Option<u64>, detail: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: u64,
    pub method: String,
    pub params: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "WireReply", into = "WireReply")]
pub struct Reply {
    pub id: u64,
    pub outcome: Outcome,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Result(Value),
    Error(ReplyError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplyError {
    pub kind: ErrorKind,
    pub message: String,
}

/// A message the machine sends unasked, such as a change to the terminals it reports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ServerEvent {
    pub event: String,
    pub data: Map<String, Value>,
}

/// What the phone reads on channel 0.
#[derive(Debug, Clone, PartialEq)]
pub enum FromMachine {
    Reply(Reply),
    Event(ServerEvent),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct WireReply {
    id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<ReplyError>,
}

impl TryFrom<WireReply> for Reply {
    type Error = &'static str;

    fn try_from(wire: WireReply) -> Result<Reply, Self::Error> {
        let outcome = match (wire.result, wire.error) {
            (Some(result), None) => Outcome::Result(result),
            (None, Some(error)) => Outcome::Error(error),
            _ => return Err("an answer carries exactly one of result and error"),
        };
        Ok(Reply {
            id: wire.id,
            outcome,
        })
    }
}

impl From<Reply> for WireReply {
    fn from(reply: Reply) -> WireReply {
        let (result, error) = match reply.outcome {
            Outcome::Result(result) => (Some(result), None),
            Outcome::Error(error) => (None, Some(error)),
        };
        WireReply {
            id: reply.id,
            result,
            error,
        }
    }
}

impl Request {
    pub fn decode(bytes: &[u8]) -> Result<Request, ControlError> {
        let value = parse(bytes)?;
        let id = value.get("id").and_then(Value::as_u64);
        typed(value, id)
    }

    pub fn encode(&self) -> Vec<u8> {
        json(self)
    }
}

impl Reply {
    pub fn result(id: u64, result: Value) -> Reply {
        Reply {
            id,
            outcome: Outcome::Result(result),
        }
    }

    pub fn error(id: u64, kind: ErrorKind, message: impl Into<String>) -> Reply {
        let message = message.into();
        Reply {
            id,
            outcome: Outcome::Error(ReplyError { kind, message }),
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        json(self)
    }
}

impl ServerEvent {
    pub fn encode(&self) -> Vec<u8> {
        json(self)
    }
}

impl FromMachine {
    pub fn decode(bytes: &[u8]) -> Result<FromMachine, ControlError> {
        let value = parse(bytes)?;
        if value.get("event").is_some() {
            return typed(value, None).map(FromMachine::Event);
        }
        let id = value.get("id").and_then(Value::as_u64);
        typed(value, id).map(FromMachine::Reply)
    }
}

/// One encoded control message as the DATA frame on channel 0 that carries it.
pub fn control_frame(json: &[u8]) -> Vec<u8> {
    Frame {
        channel: CONTROL_CHANNEL,
        kind: Kind::Data,
        payload: json,
    }
    .encode()
}

fn parse(bytes: &[u8]) -> Result<Value, ControlError> {
    if bytes.len() > MAX_CONTROL_BYTES {
        return Err(ControlError::TooLarge {
            len: bytes.len(),
            max: MAX_CONTROL_BYTES,
        });
    }
    serde_json::from_slice(bytes).map_err(|error| ControlError::Malformed {
        id: None,
        detail: error.to_string(),
    })
}

fn typed<T: for<'de> Deserialize<'de>>(value: Value, id: Option<u64>) -> Result<T, ControlError> {
    serde_json::from_value(value).map_err(|error| ControlError::Malformed {
        id,
        detail: error.to_string(),
    })
}

fn json<T: Serialize>(message: &T) -> Vec<u8> {
    serde_json::to_vec(message).expect("a control message is plain JSON and always serializes")
}
