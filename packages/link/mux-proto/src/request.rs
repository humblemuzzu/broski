//! The `params` of each request and the `result` of its answer. A request whose params do not
//! match its method's shape is answered `invalid`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::limits::{MAX_ARGS, MAX_LABEL_CHARS, MAX_TEXT_CHARS};

#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Enum),
    uniffi(name = "MuxAttachMode")
)]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttachMode {
    /// Types and sizes: the terminal takes this phone's grid.
    Active,
    /// Watches at the size another screen sets; the first keystroke or a claim makes it active.
    Passive,
    /// Watches and never types or sizes.
    Observe,
}

#[cfg_attr(feature = "uniffi", derive(uniffi::Enum), uniffi(name = "MuxSendGate"))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendGate {
    /// Refused while someone is typing into the terminal.
    RespectHuman,
    /// Refused unless the terminal's agent reports itself idle.
    RequireIdle,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloParams {
    #[serde(default)]
    pub client: String,
    #[serde(default)]
    pub features: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubscribeParams {
    #[serde(default)]
    pub previews: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderSetParams {
    pub provider: String,
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachParams {
    pub terminal: String,
    pub mode: AttachMode,
    pub cols: u16,
    pub rows: u16,
    pub cell_w: u16,
    pub cell_h: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub facts: Option<Map<String, Value>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttachAnswer {
    pub channel: u32,
    pub cols: u16,
    pub rows: u16,
    pub leads: bool,
}

/// `mux.detach`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChannelParams {
    pub channel: u32,
}

/// `mux.claim`: `take` makes the channel active and lets it lead the size; `false` gives it back.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClaimParams {
    pub channel: u32,
    pub take: bool,
}

/// `mux.send`: the text pasted and, with `submit`, Enter, as one step no other input splits. An
/// empty text is answered `invalid`: Enter alone is a keystroke, typed through a channel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendParams {
    pub terminal: String,
    pub text: String,
    pub submit: bool,
    pub gate: SendGate,
}

/// `mux.interrupt` and `mux.undo_close`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalParams {
    pub terminal: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadParams {
    pub terminal: String,
    pub lines: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadAnswer {
    pub text: String,
}

/// `mux.create`: with no `provider`, the machine picks the first running one that can create; with
/// no `cwd`, or one that is not an absolute path to a folder, the terminal starts in the person's
/// home.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argv: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

impl CreateParams {
    /// Why the params are out of their bounds, if they are.
    pub fn out_of_bounds(&self) -> Option<String> {
        let label_over = |text: &Option<String>| {
            text.as_ref()
                .is_some_and(|text| text.chars().count() > MAX_LABEL_CHARS)
        };
        if self
            .cwd
            .as_ref()
            .is_some_and(|cwd| cwd.chars().count() > MAX_TEXT_CHARS)
        {
            return Some(format!("cwd is over {MAX_TEXT_CHARS} characters"));
        }
        if label_over(&self.provider) || label_over(&self.group) {
            return Some(format!("an id is over {MAX_LABEL_CHARS} characters"));
        }
        let argv = self.argv.as_deref().unwrap_or_default();
        if argv.is_empty() && self.argv.is_some() {
            return Some("argv names no program".to_owned());
        }
        if argv.len() > MAX_ARGS {
            return Some(format!("argv has more than {MAX_ARGS} arguments"));
        }
        argv.iter()
            .any(|arg| arg.chars().count() > MAX_TEXT_CHARS)
            .then(|| format!("an argument is over {MAX_TEXT_CHARS} characters"))
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateAnswer {
    pub terminal: String,
}

/// `mux.close`: `undo_secs` above 0 keeps the close undoable that long where the provider can.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CloseParams {
    pub terminal: String,
    #[serde(default)]
    pub undo_secs: u32,
}
