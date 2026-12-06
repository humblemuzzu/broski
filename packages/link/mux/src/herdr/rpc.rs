//! herdr-core's JSON-RPC messages on channel 0: requests by id, their answers, the errors those
//! carry (a stable `data.kind` beside a message for people), and what each means to the phone.

use broski_mux_proto::{ErrorKind, ReplyError};
use serde_json::{json, Value};

use super::wire;

/// JSON-RPC's code for a method the server does not have.
const NO_METHOD: i64 = -32601;

pub(super) type Answer = Result<Value, CallError>;

#[derive(Debug)]
pub(super) enum CallError {
    Lost,
    Timeout,
    Refused {
        code: i64,
        kind: Option<String>,
        message: String,
    },
}

impl CallError {
    pub(super) fn kind(&self) -> Option<&str> {
        match self {
            CallError::Refused { kind, .. } => kind.as_deref(),
            CallError::Lost | CallError::Timeout => None,
        }
    }

    /// For the phone: herdr-core's own words where it gave any.
    pub(super) fn reply(&self) -> ReplyError {
        let (kind, message) = match self {
            CallError::Lost => (
                ErrorKind::ProviderOffline,
                "herdr-core went away".to_owned(),
            ),
            CallError::Timeout => (
                ErrorKind::ProviderOffline,
                "herdr-core did not answer in time".to_owned(),
            ),
            CallError::Refused {
                code,
                kind,
                message,
            } => (refusal(*code, kind.as_deref()), message.clone()),
        };
        ReplyError::new(kind, message)
    }
}

fn refusal(code: i64, kind: Option<&str>) -> ErrorKind {
    if code == NO_METHOD {
        return ErrorKind::Unsupported;
    }
    match kind {
        Some("not_found" | "machine_unknown") => ErrorKind::NotFound,
        Some("finished") => ErrorKind::Finished,
        Some("invalid_params") => ErrorKind::Invalid,
        Some("blocked") => ErrorKind::AgentBlocked,
        Some("status_mismatch") => ErrorKind::AgentBusy,
        Some("cancelled") => ErrorKind::HumanTyping,
        _ => ErrorKind::Conflict,
    }
}

pub(super) fn answer_of(message: Value) -> Answer {
    match message {
        Value::Object(mut message) => match message.remove("error") {
            Some(error) => Err(CallError::Refused {
                code: error["code"].as_i64().unwrap_or_default(),
                kind: error["data"]["kind"].as_str().map(str::to_owned),
                message: error["message"]
                    .as_str()
                    .unwrap_or("herdr-core refused the call")
                    .to_owned(),
            }),
            None => Ok(message.remove("result").unwrap_or(Value::Null)),
        },
        _ => Ok(Value::Null),
    }
}

pub(super) fn request(id: u64, method: &str, params: &Value) -> Vec<u8> {
    wire::message(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
}

/// herdr-core gives up a send still waiting for the person; any other call runs on.
pub(super) fn cancel(id: u64) -> Vec<u8> {
    wire::message(&json!({"jsonrpc": "2.0", "method": "$/cancelRequest", "params": {"id": id}}))
}

pub(super) fn channel_of(result: &Value) -> Option<u32> {
    result["channel"]
        .as_u64()
        .and_then(|channel| u32::try_from(channel).ok())
}
