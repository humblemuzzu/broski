//! The machine's end of `STREAM_MUX_CTRL` and `STREAM_MUX_DATA` for one device session: control
//! requests answered from the hub, the hub's events, and the output of each attached terminal.

mod channels;
mod handoff;
mod operations;
mod requests;
mod transfers;
mod uploads;

use std::collections::HashMap;
use std::future::poll_fn;
use std::sync::Arc;
use std::task::{Context, Poll};

use broski_link_core::{STREAM_MUX_CTRL, STREAM_MUX_DATA};
use broski_mux::{Downstream, MuxHub, Next, Subscription};
use broski_mux_proto::{control_frame, Closed, Frame, Kind, CLOSE_UNSUPPORTED, CONTROL_CHANNEL};
use tokio::task::{Id, JoinError, JoinSet};
use tracing::debug;

use super::{Actor, Input, SessionDeps};
use crate::feed;
use crate::pasteboard::Pasteboard;
use channels::Channels;
pub(crate) use operations::Operations;
use requests::{Asked, Work};
use uploads::Uploads;

pub(super) struct MuxPump {
    instance_id: String,
    device: String,
    hub: MuxHub,
    operations: Operations,
    feed: feed::Handle,
    pasteboard: Option<Arc<dyn Pasteboard>>,
    subscription: Option<Subscription>,
    channels: Channels,
    uploads: Uploads,
    requests: JoinSet<Work>,
    asked: HashMap<Id, Asked>,
}

pub(super) enum MuxIn {
    Answered(Result<(Id, Work), JoinError>),
    Event(Next),
    Output(u32, Downstream),
}

/// What the pump may produce now: answers, events and CLOSEs only while the mux control backlog is
/// empty, so it never overflows; terminal output only while the mux data gate is open as well.
#[derive(Clone, Copy)]
pub(super) struct MuxGates {
    pub control: bool,
    pub data: bool,
}

pub(super) enum Outgoing {
    Control(Vec<u8>),
    Data(Vec<u8>),
}

impl MuxPump {
    pub(super) fn new(deps: &SessionDeps, device: &str) -> MuxPump {
        MuxPump {
            instance_id: deps.instance_id.clone(),
            device: device.to_owned(),
            hub: deps.hub.clone(),
            operations: deps.operations.clone(),
            feed: deps.feed.clone(),
            pasteboard: deps.pasteboard.clone(),
            subscription: None,
            channels: Channels::default(),
            uploads: Uploads::default(),
            requests: JoinSet::new(),
            asked: HashMap::new(),
        }
    }

    /// A fresh link session has seen nothing of the old one: every attach is released, an upload
    /// under way is given up, the answers still owed are dropped (a change the old session asked
    /// for runs on to its end; the rest of its requests' work stops), and the subscription ends.
    pub(super) fn reset(&mut self) {
        self.subscription = None;
        self.channels.clear();
        self.uploads.clear();
        self.requests = JoinSet::new();
        self.asked.clear();
    }

    /// One frame from the phone, and the frame it is owed on `STREAM_MUX_CTRL` now, if any. A
    /// frame that does not decode is dropped, as a malformed control message is.
    pub(super) fn on_frame(&mut self, stream: u32, bytes: &[u8]) -> Option<Vec<u8>> {
        let frame = match Frame::decode(bytes) {
            Ok(frame) => frame,
            Err(error) => {
                debug!(%error, stream, "mux frame dropped");
                return None;
            }
        };
        if frame.channel == CONTROL_CHANNEL {
            return (stream == STREAM_MUX_CTRL)
                .then(|| self.control(frame.payload))
                .flatten();
        }
        match frame.kind {
            Kind::Data | Kind::Resize | Kind::Focus | Kind::Facts | Kind::AutomaticInput => {
                (!self.channels.input(&frame)).then(|| close_unsupported(frame.channel))
            }
            Kind::Close => {
                let _ = self.channels.detach(frame.channel);
                None
            }
            Kind::UploadData => {
                if stream == STREAM_MUX_DATA {
                    self.uploads.data(frame.channel, frame.payload);
                }
                None
            }
            Kind::SizeControl | Kind::Reset => None,
        }
    }

    pub(super) fn handle(&mut self, input: MuxIn) -> Option<Outgoing> {
        match input {
            MuxIn::Answered(joined) => self
                .answered(joined)
                .map(|reply| Outgoing::Control(control_frame(&reply.encode()))),
            MuxIn::Event(Next::Event(json)) => Some(Outgoing::Control(control_frame(&json))),
            MuxIn::Event(Next::Lagged) => self
                .subscription
                .as_mut()
                .map(|subscription| Outgoing::Control(control_frame(&subscription.resync()))),
            MuxIn::Output(channel, item) => Some(output(channel, item)),
        }
    }

    fn poll(&mut self, cx: &mut Context<'_>, gates: MuxGates) -> Poll<MuxIn> {
        if !gates.control {
            return Poll::Pending;
        }
        if let Poll::Ready(Some(joined)) = self.requests.poll_join_next_with_id(cx) {
            return Poll::Ready(MuxIn::Answered(joined));
        }
        if let Some(subscription) = &mut self.subscription {
            let channels = &self.channels;
            if let Poll::Ready(next) =
                subscription.poll_next(cx, |terminal| channels.shows(terminal))
            {
                return Poll::Ready(MuxIn::Event(next));
            }
        }
        if !gates.data {
            return Poll::Pending;
        }
        self.channels
            .poll_next(cx)
            .map(|(channel, item)| MuxIn::Output(channel, item))
    }
}

/// Wakes the actor with what the pump has for the phone, mirroring `screen::input`.
pub(super) async fn input(pump: &mut MuxPump, gates: MuxGates) -> Input {
    Input::Mux(poll_fn(|cx| pump.poll(cx, gates)).await)
}

impl Actor {
    pub(super) fn on_mux(&mut self, input: MuxIn) {
        match self.mux.handle(input) {
            Some(Outgoing::Control(bytes)) => self.queue_mux_ctrl_for_device(bytes),
            Some(Outgoing::Data(bytes)) => self.queue_mux_data_for_device(bytes),
            None => {}
        }
    }
}

/// Output, sizes and resets go in byte order on `STREAM_MUX_DATA`; a CLOSE goes on
/// `STREAM_MUX_CTRL`, and only after everything before it was handed to the link.
fn output(channel: u32, item: Downstream) -> Outgoing {
    let frame = |kind: Kind, payload: &[u8]| {
        Frame {
            channel,
            kind,
            payload,
        }
        .encode()
    };
    match item {
        Downstream::Output(bytes) => Outgoing::Data(frame(Kind::Data, &bytes)),
        Downstream::SizeControl(size) => Outgoing::Data(frame(Kind::SizeControl, &size.encode())),
        Downstream::Reset(reset) => Outgoing::Data(frame(Kind::Reset, &reset.encode())),
        Downstream::Closed(closed) => Outgoing::Control(frame(Kind::Close, &closed.encode())),
    }
}

fn close_unsupported(channel: u32) -> Vec<u8> {
    let closed = Closed {
        reason: CLOSE_UNSUPPORTED.to_owned(),
        exit_code: None,
        signal: None,
    };
    Frame {
        channel,
        kind: Kind::Close,
        payload: &closed.encode(),
    }
    .encode()
}
