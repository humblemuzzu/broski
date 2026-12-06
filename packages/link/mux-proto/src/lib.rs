//! Shared terminals over Broski Link, sans-IO: the mux frames of `STREAM_MUX_CTRL` and
//! `STREAM_MUX_DATA`, the control messages of channel 0, the normalized model of providers,
//! groups and terminals, and the bounds on all of it. Spec:
//! `docs/architecture/shared-terminals-architecture-plan.md` §4.

#![forbid(unsafe_code)]

mod control;
mod frame;
pub mod limits;
mod model;

pub use control::{
    control_frame, ControlError, ErrorKind, FromMachine, Outcome, Reply, ReplyError, Request,
    ServerEvent,
};
pub use frame::{
    Closed, Focus, Frame, FrameError, Kind, Resize, SizeControl, CLOSE_UNSUPPORTED,
    CONTROL_CHANNEL, HEADER_LEN,
};
pub use model::{
    Exit, Foreground, FullState, Group, HelloAnswer, Owner, Provider, ProviderCaps, ProviderKind,
    ProviderState, Status, StatusState, Terminal,
};

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();
