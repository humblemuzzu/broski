//! The shapes of Rex's control connection (API revision 24, as the installed server's `/llms.txt`
//! and `rex api describe` print them): the hello, the welcome, responses, events and errors.

use broski_mux_proto::{ErrorKind, ReplyError};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(super) const CONTROL_SUBPROTOCOL: &str = "rex.control.v1";
pub(super) const TERMINAL_SUBPROTOCOL: &str = "rex.data.terminal.v1";
pub(super) const BYTES_SUBPROTOCOL: &str = "rex.data.bytes.v1";
/// The revision every shape here is written against; an older server closes the connection.
const API_REVISION: u32 = 24;
pub(super) const TERMINAL_CREATOR: &str = "com.superlogical.terminal";
pub(super) const TERMINAL_FLAVOR: &str = "com.superlogical.terminal.shell";

#[derive(Serialize)]
struct Hello<'a> {
    r#type: &'static str,
    api_revision: u32,
    api_min_revision: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    reconnect_token: Option<&'a str>,
    client: ClientInfo,
}

#[derive(Serialize)]
struct ClientInfo {
    kind: &'static str,
    platform: &'static str,
    name: &'static str,
    version: &'static str,
    label: &'static str,
}

/// Under 512 bytes, as Rex asks: the token is the only part that varies.
pub(super) fn hello(reconnect_token: Option<&str>) -> String {
    let hello = Hello {
        r#type: "hello",
        api_revision: API_REVISION,
        api_min_revision: API_REVISION,
        reconnect_token,
        client: ClientInfo {
            kind: "app",
            platform: "macos",
            name: "Broski",
            version: env!("CARGO_PKG_VERSION"),
            label: "Broski",
        },
    };
    serde_json::to_string(&hello).expect("a hello always serializes")
}

#[derive(Debug, Deserialize)]
pub(super) struct Welcome {
    pub protocol: String,
    pub limits: Limits,
    pub client: Option<WelcomeClient>,
}

#[derive(Debug, Deserialize)]
pub(super) struct Limits {
    pub max_message_bytes: usize,
}

#[derive(Debug, Deserialize)]
pub(super) struct WelcomeClient {
    pub id: String,
    pub reconnect_token: String,
    #[serde(default)]
    pub resumed: bool,
}

/// One message from the server; a type this client does not know is skipped.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum Inbound {
    Welcome(Welcome),
    Response(Response),
    Event(EventMessage),
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize)]
pub(super) struct Response {
    pub id: String,
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub payload: Value,
    pub error: Option<WireError>,
}

#[derive(Debug, Deserialize)]
pub(super) struct EventMessage {
    pub seq: u64,
    pub payload: Tagged,
}

/// `{type, payload}`: how Rex nests every event, and every event inside a session's.
#[derive(Debug, Deserialize)]
pub(super) struct Tagged {
    pub r#type: String,
    #[serde(default)]
    pub payload: Value,
}

#[derive(Debug, Deserialize)]
pub(super) struct WireError {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub status: u16,
}

impl WireError {
    /// Rex's codes in Broski's terms; a code this client does not know goes by its status.
    pub(super) fn reply(&self) -> ReplyError {
        let kind = match (self.code.as_str(), self.status) {
            ("not_found" | "session_not_found", _) => ErrorKind::NotFound,
            ("method_not_found" | "not_supported" | "refused" | "revision_too_low", _) => {
                ErrorKind::Unsupported
            }
            ("conflict" | "client_unavailable", _) => ErrorKind::Conflict,
            ("bad_request", _) => ErrorKind::Invalid,
            ("too_large", _) => ErrorKind::Capacity,
            (_, 404) => ErrorKind::NotFound,
            (_, 409) => ErrorKind::Conflict,
            (_, 400) => ErrorKind::Invalid,
            _ => ErrorKind::ProviderOffline,
        };
        ReplyError::new(kind, format!("Rex: {}", self.message))
    }
}

pub(super) fn offline(why: impl std::fmt::Display) -> ReplyError {
    ReplyError::new(ErrorKind::ProviderOffline, format!("Rex: {why}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hello_stays_under_rexs_bound_even_with_a_token() {
        let token = "t".repeat(64);
        assert!(hello(Some(&token)).len() < 512);
        assert!(!hello(None).contains("reconnect_token"));
    }

    #[test]
    fn an_unknown_message_type_is_skipped() {
        let message: Inbound = serde_json::from_str(r#"{"type":"later","x":1}"#).expect("parsed");
        assert!(matches!(message, Inbound::Unknown));
    }
}
