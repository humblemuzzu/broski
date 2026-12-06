//! The one shape every provider's terminals are reported in; the phone branches on `ProviderCaps`,
//! never on `ProviderKind`.

use serde::{Deserialize, Serialize};

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Enum),
    uniffi(name = "MuxProviderKind")
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    HerdrCore,
    Rex,
    Tmux,
    Broski,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Enum),
    uniffi(name = "MuxProviderState")
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderState {
    Connected,
    NotRunning,
    Disabled,
    Error,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxProviderCaps")
)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderCaps {
    /// Can join a terminal without taking its size.
    pub passive_attach: bool,
    /// Tells a viewer who leads the size, inline with the output.
    pub size_control: bool,
    /// Gives the size back on `claim(false)`, so another screen leads again. Without it the size
    /// stays with the phone until the person types on the Mac or the phone lets go of the terminal.
    pub size_release: bool,
    /// Takes emulator query replies apart from typing.
    pub automatic_input: bool,
    /// Pastes text and presses Enter as one step, honouring its human-typing gate.
    pub atomic_send: bool,
    pub undo_close: bool,
    pub native_upload: bool,
    /// Reports agent status (OSC 7501).
    pub status: bool,
    pub groups: bool,
    pub create: bool,
    /// Reads a terminal's screen as text: `mux.read`, and the previews of a subscription that asks.
    pub read_screen: bool,
    /// Tells of what a terminal's programs copy (OSC 52, or the provider's own copy events), as
    /// `clipboard` events to a phone attached to it.
    pub clipboard: bool,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxProvider")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    /// `herdr-core:default`, `rex:default`, `tmux:default`, `broski`.
    pub id: String,
    pub kind: ProviderKind,
    pub label: String,
    pub state: ProviderState,
    /// A short reason for the state, such as why the provider is in error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub enabled: bool,
    pub caps: ProviderCaps,
}

/// A space or tab, a session or window: terminals point at their innermost group.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record), uniffi(name = "MuxGroup"))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Group {
    pub id: String,
    pub provider: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub order: u32,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxForeground")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Foreground {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argv: Option<Vec<String>>,
}

/// Who sizes the terminal; absent when nobody does.
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum), uniffi(name = "MuxOwner"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Owner {
    ThisPhone,
    AnotherScreen,
}

#[cfg_attr(feature = "uniffi", derive(uniffi::Record), uniffi(name = "MuxExit"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Exit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Enum),
    uniffi(name = "MuxStatusState")
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusState {
    Idle,
    Working,
    Blocked,
    Done,
    Error,
}

/// An agent's status as it reported it (OSC 7501).
#[cfg_attr(feature = "uniffi", derive(uniffi::Record), uniffi(name = "MuxStatus"))]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Status {
    pub state: StatusState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Percent done, 0 to 100.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg: Option<String>,
    pub at_ms: u64,
}

/// The conversation the bridge knows a terminal's foreground program to be running: the backend's id
/// and its session id, as the contract names them. The daemon sets it from the bridge's answer and
/// drops it when the foreground process changes; a provider never reports it.
#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxLinkedSession")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LinkedSession {
    pub backend: String,
    pub session_id: String,
}

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxTerminal")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Terminal {
    /// `<provider id>/<native id>`.
    pub id: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    pub cols: u16,
    pub rows: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<Owner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exited: Option<Exit>,
    /// Until when a close can still be undone, in unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_until_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked: Option<LinkedSession>,
}

impl Terminal {
    /// The pid of the process group in front, when the provider knows it.
    pub fn foreground_pid(&self) -> Option<u32> {
        self.foreground
            .as_ref()
            .and_then(|foreground| foreground.pid)
    }
}

/// The answer to `mux.hello`. A new `instance_id` means a new daemon: every channel is gone.
/// `features` names what this machine serves beyond terminals (`FEATURE_*`); a phone offers only
/// those.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloAnswer {
    pub instance_id: String,
    pub providers: Vec<Provider>,
    #[serde(default)]
    pub features: Vec<String>,
}

/// `mux.upload_begin`, `mux.upload_finish` and `mux.upload_abort`, with the bytes as `UPLOAD_DATA`.
pub const FEATURE_UPLOAD: &str = "upload";
/// `mux.clipboard_set` writes the machine's pasteboard. What terminals copy comes as `clipboard`
/// events from the providers whose caps say `clipboard`, apart from this.
pub const FEATURE_CLIPBOARD: &str = "clipboard";
/// `mux.handoff`: a conversation the bridge hosts continued in a terminal.
pub const FEATURE_HANDOFF: &str = "handoff";

/// Everything the machine reports, as of event `seq`: the answer to `mux.subscribe` and the data
/// of a `resync`. Its message never passes `MAX_MACHINE_CONTROL_BYTES`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FullState {
    pub seq: u64,
    pub providers: Vec<Provider>,
    pub groups: Vec<Group>,
    pub terminals: Vec<Terminal>,
}
