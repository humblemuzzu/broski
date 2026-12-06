use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::limits::{MAX_CONTROL_BYTES, MAX_DATA_BYTES};

/// `[channel u32][kind u8]`; the link already delimits messages, so there is no length field.
pub const HEADER_LEN: usize = 5;
pub const CONTROL_CHANNEL: u32 = 0;
const RESIZE_LEN: usize = 8;
const FOCUS_LEN: usize = 1;
const SIZE_CONTROL_LEN: usize = 5;
const RESET_LEN: usize = 4;
/// Nothing streams on the channel: this machine never opened it, or the terminal's provider has no
/// stream for it. Attaching again would meet the same.
pub const CLOSE_UNSUPPORTED: &str = "unsupported";
/// The terminal's process ended; `exit_code` or `signal` says how.
pub const CLOSE_EXITED: &str = "exited";
/// The terminal was closed on purpose (`mux.close`, or a new terminal needing its place).
pub const CLOSE_CLOSED: &str = "closed";
/// The provider was switched off, went away, or stopped answering; the terminal may still be there
/// once it is back.
pub const CLOSE_PROVIDER_GONE: &str = "provider_gone";

const PHONE_LEADS: u8 = 0b01;
const REPAINT_FOLLOWS: u8 = 0b10;

/// Kind 1 is reserved: herdr-core's CREDIT never crosses the link.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Kind {
    Data = 0,
    Close = 2,
    Resize = 3,
    Focus = 4,
    Facts = 5,
    AutomaticInput = 6,
    SizeControl = 7,
    Reset = 8,
    /// Phone → machine on `STREAM_MUX_DATA`: the next bytes of the file `mux.upload_begin`
    /// reserved, its channel field naming the upload. Never a terminal's input.
    UploadData = 9,
}

impl Kind {
    pub fn from_u8(byte: u8) -> Option<Kind> {
        Some(match byte {
            0 => Kind::Data,
            2 => Kind::Close,
            3 => Kind::Resize,
            4 => Kind::Focus,
            5 => Kind::Facts,
            6 => Kind::AutomaticInput,
            7 => Kind::SizeControl,
            8 => Kind::Reset,
            9 => Kind::UploadData,
            _ => return None,
        })
    }

    /// CLOSE is bounded, not fixed: one decoder reads both directions, and only the machine's
    /// carries a reason. Channel 0 is bounded by the link alone: its message is bounded when it is
    /// read (`Request::decode`, `FromMachine::decode`), which knows its direction and still reads
    /// the `id` of a request past its bound, so that request is answered.
    fn payload_len(self, channel: u32) -> PayloadLen {
        match self {
            Kind::Data if channel == CONTROL_CHANNEL => PayloadLen::Any,
            Kind::Data | Kind::AutomaticInput | Kind::UploadData => {
                PayloadLen::AtMost(MAX_DATA_BYTES)
            }
            Kind::Close | Kind::Facts => PayloadLen::AtMost(MAX_CONTROL_BYTES),
            Kind::Resize => PayloadLen::Exactly(RESIZE_LEN),
            Kind::Focus => PayloadLen::Exactly(FOCUS_LEN),
            Kind::SizeControl => PayloadLen::Exactly(SIZE_CONTROL_LEN),
            Kind::Reset => PayloadLen::Exactly(RESET_LEN),
        }
    }
}

enum PayloadLen {
    Any,
    AtMost(usize),
    Exactly(usize),
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum FrameError {
    #[error("a mux frame of {0} bytes is shorter than its header")]
    Short(usize),
    #[error("mux frame kind {0} is reserved or unknown")]
    Kind(u8),
    #[error("a {0:?} frame on the control channel, which carries only DATA")]
    ControlChannel(Kind),
    #[error("a {kind:?} payload of {len} bytes is over its bound of {max}")]
    Oversize { kind: Kind, len: usize, max: usize },
    #[error("a {kind:?} payload of {len} bytes, not {expected}")]
    Length {
        kind: Kind,
        len: usize,
        expected: usize,
    },
    #[error("reserved size-control flags {0:#04x}")]
    Flags(u8),
    #[error("focus byte {0} is neither 0 nor 1")]
    Focus(u8),
    #[error("a malformed close payload: {0}")]
    Close(String),
}

/// One message on `STREAM_MUX_CTRL` or `STREAM_MUX_DATA`. Its integers are little-endian, unlike
/// the link's own big-endian frame header, because they match herdr-core's frames.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame<'a> {
    pub channel: u32,
    pub kind: Kind,
    pub payload: &'a [u8],
}

impl<'a> Frame<'a> {
    pub fn decode(bytes: &'a [u8]) -> Result<Frame<'a>, FrameError> {
        let (header, payload) = bytes
            .split_first_chunk::<HEADER_LEN>()
            .ok_or(FrameError::Short(bytes.len()))?;
        let channel = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let kind = Kind::from_u8(header[4]).ok_or(FrameError::Kind(header[4]))?;
        if channel == CONTROL_CHANNEL && kind != Kind::Data {
            return Err(FrameError::ControlChannel(kind));
        }
        let len = payload.len();
        match kind.payload_len(channel) {
            PayloadLen::AtMost(max) if len > max => {
                return Err(FrameError::Oversize { kind, len, max })
            }
            PayloadLen::Exactly(expected) if len != expected => {
                return Err(FrameError::Length {
                    kind,
                    len,
                    expected,
                })
            }
            PayloadLen::Any | PayloadLen::AtMost(_) | PayloadLen::Exactly(_) => {}
        }
        Ok(Frame {
            channel,
            kind,
            payload,
        })
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER_LEN + self.payload.len());
        out.extend_from_slice(&self.channel.to_le_bytes());
        out.push(self.kind as u8);
        out.extend_from_slice(self.payload);
        out
    }
}

/// RESIZE, phone → machine: the phone's grid and cell size in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Resize {
    pub cols: u16,
    pub rows: u16,
    pub cell_w_px: u16,
    pub cell_h_px: u16,
}

impl Resize {
    pub fn encode(&self) -> [u8; RESIZE_LEN] {
        let mut out = [0; RESIZE_LEN];
        out[0..2].copy_from_slice(&self.cols.to_le_bytes());
        out[2..4].copy_from_slice(&self.rows.to_le_bytes());
        out[4..6].copy_from_slice(&self.cell_w_px.to_le_bytes());
        out[6..8].copy_from_slice(&self.cell_h_px.to_le_bytes());
        out
    }

    pub fn decode(payload: &[u8]) -> Result<Resize, FrameError> {
        let bytes: &[u8; RESIZE_LEN] = exact(Kind::Resize, payload)?;
        Ok(Resize {
            cols: u16::from_le_bytes([bytes[0], bytes[1]]),
            rows: u16::from_le_bytes([bytes[2], bytes[3]]),
            cell_w_px: u16::from_le_bytes([bytes[4], bytes[5]]),
            cell_h_px: u16::from_le_bytes([bytes[6], bytes[7]]),
        })
    }
}

/// FOCUS, phone → machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Focus {
    pub focused: bool,
}

impl Focus {
    pub fn encode(&self) -> [u8; FOCUS_LEN] {
        [u8::from(self.focused)]
    }

    pub fn decode(payload: &[u8]) -> Result<Focus, FrameError> {
        match exact::<FOCUS_LEN>(Kind::Focus, payload)? {
            [0] => Ok(Focus { focused: false }),
            [1] => Ok(Focus { focused: true }),
            [other] => Err(FrameError::Focus(*other)),
        }
    }
}

/// SIZE_CONTROL, machine → phone, inline in the output so it applies before the bytes after it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizeControl {
    pub cols: u16,
    pub rows: u16,
    pub phone_leads: bool,
    pub repaint_follows: bool,
}

impl SizeControl {
    pub fn encode(&self) -> [u8; SIZE_CONTROL_LEN] {
        let mut out = [0; SIZE_CONTROL_LEN];
        out[0..2].copy_from_slice(&self.cols.to_le_bytes());
        out[2..4].copy_from_slice(&self.rows.to_le_bytes());
        out[4] = flag(self.phone_leads, PHONE_LEADS) | flag(self.repaint_follows, REPAINT_FOLLOWS);
        out
    }

    pub fn decode(payload: &[u8]) -> Result<SizeControl, FrameError> {
        let bytes: &[u8; SIZE_CONTROL_LEN] = exact(Kind::SizeControl, payload)?;
        let flags = bytes[4];
        if flags & !(PHONE_LEADS | REPAINT_FOLLOWS) != 0 {
            return Err(FrameError::Flags(flags));
        }
        Ok(SizeControl {
            cols: u16::from_le_bytes([bytes[0], bytes[1]]),
            rows: u16::from_le_bytes([bytes[2], bytes[3]]),
            phone_leads: flags & PHONE_LEADS != 0,
            repaint_follows: flags & REPAINT_FOLLOWS != 0,
        })
    }
}

/// RESET, machine → phone: what follows is a full repaint, so the phone resets its emulator first.
/// The first `history_bytes` bytes of DATA after it are history: the phone feeds them without
/// answering the queries in them, which the program asked long ago, and answers what comes after.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reset {
    pub history_bytes: u32,
}

impl Reset {
    pub fn encode(&self) -> [u8; RESET_LEN] {
        self.history_bytes.to_le_bytes()
    }

    pub fn decode(payload: &[u8]) -> Result<Reset, FrameError> {
        let bytes: &[u8; RESET_LEN] = exact(Kind::Reset, payload)?;
        Ok(Reset {
            history_bytes: u32::from_le_bytes(*bytes),
        })
    }
}

/// CLOSE from the machine: why the channel ended. A CLOSE from the phone is empty: it detaches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Closed {
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
}

impl Closed {
    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a close payload always serializes")
    }

    pub fn decode(payload: &[u8]) -> Result<Closed, FrameError> {
        serde_json::from_slice(payload).map_err(|error| FrameError::Close(error.to_string()))
    }
}

fn exact<const N: usize>(kind: Kind, payload: &[u8]) -> Result<&[u8; N], FrameError> {
    payload.try_into().map_err(|_| FrameError::Length {
        kind,
        len: payload.len(),
        expected: N,
    })
}

fn flag(set: bool, bit: u8) -> u8 {
    if set {
        bit
    } else {
        0
    }
}
