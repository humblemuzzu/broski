//! What crosses between the phone and the machine beside terminal bytes: a file uploaded into a
//! terminal, text for the machine's pasteboard, and a conversation the bridge hosts handed off to a
//! terminal (plan §7.3).

use serde::{Deserialize, Serialize};

use crate::limits::{MAX_CLIPBOARD_BYTES, MAX_LABEL_CHARS, MAX_UPLOAD_BYTES};
use crate::model::LinkedSession;

/// `mux.upload_begin`: a file of exactly `size` bytes for `terminal`, its bytes following as
/// `UPLOAD_DATA` frames on the upload the answer names.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UploadBeginParams {
    pub terminal: String,
    pub name: String,
    pub size: u64,
}

impl UploadBeginParams {
    /// Why the params are out of their bounds, if they are.
    pub fn out_of_bounds(&self) -> Option<String> {
        if self.terminal.chars().count() > MAX_LABEL_CHARS {
            return Some(format!(
                "the terminal id is over {MAX_LABEL_CHARS} characters"
            ));
        }
        if self.name.is_empty() || self.name.chars().count() > MAX_LABEL_CHARS {
            return Some(format!("a file name is 1 to {MAX_LABEL_CHARS} characters"));
        }
        (self.size > MAX_UPLOAD_BYTES)
            .then(|| format!("a file is at most {} MiB", MAX_UPLOAD_BYTES >> 20))
    }
}

/// The upload's number: the channel field of its `UPLOAD_DATA` frames. The machine draws it from
/// the numbers it gives channels, so it never names a terminal channel.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UploadAnswer {
    pub upload: u32,
}

/// `mux.upload_finish` and `mux.upload_abort`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UploadParams {
    pub upload: u32,
}

/// Where the file landed on the machine. `pasted`: the provider typed its path into the terminal
/// itself (Rex), so the phone types nothing; otherwise the phone may insert `path`, quoted.
#[cfg_attr(
    feature = "uniffi",
    derive(uniffi::Record),
    uniffi(name = "MuxUploaded")
)]
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Uploaded {
    pub path: String,
    pub pasted: bool,
}

/// `mux.clipboard_set`: text the person sent from the phone, for the machine's pasteboard.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClipboardSetParams {
    pub text: String,
}

impl ClipboardSetParams {
    /// Empty text is refused: written, it would clear the machine's pasteboard.
    pub fn out_of_bounds(&self) -> Option<String> {
        (self.text.is_empty() || self.text.len() > MAX_CLIPBOARD_BYTES).then(|| {
            format!(
                "clipboard text is 1 byte to {} KiB",
                MAX_CLIPBOARD_BYTES >> 10
            )
        })
    }
}

/// `mux.handoff`: the conversation `session` continues in a new terminal of `provider` (else the
/// machine's preferred one), once the bridge has ended its own process of it. Answered with the
/// new terminal's id (`CreateAnswer`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HandoffParams {
    pub session: LinkedSession,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
}

impl HandoffParams {
    pub fn out_of_bounds(&self) -> Option<String> {
        let over = |text: &str| text.chars().count() > MAX_LABEL_CHARS;
        let provider = self.provider.as_deref().is_some_and(over);
        (over(&self.session.backend) || over(&self.session.session_id) || provider)
            .then(|| format!("an id is over {MAX_LABEL_CHARS} characters"))
    }
}
