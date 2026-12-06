//! The events of a subscription. Each change carries the `seq` it brings the state to; one more than
//! the last applied is the next, anything else is a gap the phone closes with `mux.subscribe`, and
//! the machine itself sends `resync` with the whole state when the phone fell behind. `previews`
//! change no state, carry no `seq`, and reach only a subscription that asked for them; `clipboard`
//! neither, and reaches only a phone with a channel attached to its terminal.

use serde::{Deserialize, Serialize};

use crate::control::ServerEvent;
use crate::model::{FullState, Group, Provider, Status, Terminal};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum Event {
    ProvidersChanged(ProvidersChanged),
    GroupsChanged(GroupsChanged),
    TerminalUpserted(Box<TerminalUpserted>),
    TerminalRemoved(TerminalRemoved),
    TerminalStatus(TerminalStatus),
    Resync(FullState),
    Previews(Previews),
    Clipboard(Clipboard),
}

/// Every provider, in the machine's order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProvidersChanged {
    pub seq: u64,
    pub providers: Vec<Provider>,
}

/// Every group of one provider, replacing the ones it had.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupsChanged {
    pub seq: u64,
    pub provider: String,
    pub groups: Vec<Group>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalUpserted {
    pub seq: u64,
    pub terminal: Terminal,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalRemoved {
    pub seq: u64,
    pub terminal: String,
}

/// No `status` means the terminal reports none any more.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalStatus {
    pub seq: u64,
    pub terminal: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
}

/// The last lines of terminals' screens as text, read at most once a second each and only after
/// they changed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Previews {
    pub previews: Vec<Preview>,
}

/// At most `PREVIEW_LINES` lines and `MAX_PREVIEW_BYTES` bytes, joined by newlines, with no other
/// control characters.
#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxPreview")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preview {
    pub terminal: String,
    pub text: String,
}

/// Text a program in `terminal` copied (OSC 52, or the provider's own copy event): offered to the
/// person on the phone, never put on the phone's pasteboard by itself. At most
/// `MAX_CLIPBOARD_BYTES`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Clipboard {
    pub terminal: String,
    pub text: String,
}

impl Event {
    /// The `seq` a change brings the state to; `None` for previews and copies.
    pub fn seq(&self) -> Option<u64> {
        Some(match self {
            Event::ProvidersChanged(event) => event.seq,
            Event::GroupsChanged(event) => event.seq,
            Event::TerminalUpserted(event) => event.seq,
            Event::TerminalRemoved(event) => event.seq,
            Event::TerminalStatus(event) => event.seq,
            Event::Resync(state) => state.seq,
            Event::Previews(_) | Event::Clipboard(_) => return None,
        })
    }

    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("an event is plain data and always serializes")
    }
}

impl TryFrom<ServerEvent> for Event {
    type Error = serde_json::Error;

    fn try_from(event: ServerEvent) -> Result<Event, Self::Error> {
        serde_json::from_value(serde_json::to_value(event)?)
    }
}
