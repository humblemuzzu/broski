//! Shared terminals over Broski Link, sans-IO: the mux frames of `STREAM_MUX_CTRL` and
//! `STREAM_MUX_DATA`, the control messages of channel 0, the normalized model of providers,
//! groups and terminals, and the bounds on all of it. Spec:
//! `docs/architecture/shared-terminals-architecture-plan.md` §4.

#![forbid(unsafe_code)]

mod control;
mod event;
mod frame;
pub mod limits;
mod model;
mod request;
mod transfer;

pub use control::{
    control_frame, ControlError, ErrorKind, FromMachine, Outcome, Reply, ReplyError, Request,
    ServerEvent,
};
pub use event::{
    Clipboard, Event, GroupsChanged, Preview, Previews, ProvidersChanged, TerminalRemoved,
    TerminalStatus, TerminalUpserted,
};
pub use frame::{
    Closed, Focus, Frame, FrameError, Kind, Reset, Resize, SizeControl, CLOSE_CLOSED, CLOSE_EXITED,
    CLOSE_PROVIDER_GONE, CLOSE_UNSUPPORTED, CONTROL_CHANNEL, HEADER_LEN,
};
pub use model::{
    Exit, Foreground, FullState, Group, HelloAnswer, LinkedSession, Owner, Provider, ProviderCaps,
    ProviderKind, ProviderState, Status, StatusState, Terminal, FEATURE_CLIPBOARD, FEATURE_HANDOFF,
    FEATURE_UPLOAD,
};
pub use request::{
    AttachAnswer, AttachMode, AttachParams, ChannelParams, ClaimParams, CloseParams, CreateAnswer,
    CreateParams, HelloParams, ProviderSetParams, ReadAnswer, ReadParams, SendGate, SendParams,
    SubscribeParams, TerminalParams,
};
pub use transfer::{
    ClipboardSetParams, HandoffParams, UploadAnswer, UploadBeginParams, UploadParams, Uploaded,
};

// Every name this crate exports to the apps starts with `Mux`: Swift compiles all of BroskiCore's
// bindings into one module the apps import beside SwiftUI, and a bare `Group` would make SwiftUI's
// ambiguous.
#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();
