//! The machine's end of `STREAM_MUX_CTRL` and `STREAM_MUX_DATA` for one device session. No
//! terminal provider is wired in yet, so it reports a machine with none and opens no channel.

use broski_link_core::STREAM_MUX_CTRL;
use broski_mux_proto::{
    control_frame, Closed, ControlError, ErrorKind, Frame, FullState, HelloAnswer, Kind, Reply,
    Request, CLOSE_UNSUPPORTED, CONTROL_CHANNEL,
};
use serde::Serialize;
use tracing::debug;

pub(super) struct MuxPump {
    instance_id: String,
}

impl MuxPump {
    pub(super) fn new(instance_id: String) -> MuxPump {
        MuxPump { instance_id }
    }

    /// One frame from the phone, and the frame it is owed on `STREAM_MUX_CTRL`, if any. A frame
    /// that does not decode is dropped, as a malformed control message is.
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
                Some(close_unsupported(frame.channel))
            }
            // The phone detaching a channel that is not open, or a kind only the machine sends.
            Kind::Close | Kind::SizeControl | Kind::Reset => None,
        }
    }

    fn control(&self, payload: &[u8]) -> Option<Vec<u8>> {
        let reply = match Request::decode(payload) {
            Ok(request) => self.answer(&request),
            Err(ControlError::Malformed {
                id: Some(id),
                detail,
            }) => {
                debug!(id, detail, "mux request refused");
                Reply::error(
                    id,
                    ErrorKind::Invalid,
                    "the request is not {id, method, params}",
                )
            }
            Err(error) => {
                debug!(%error, "mux control message dropped");
                return None;
            }
        };
        Some(control_frame(&reply.encode()))
    }

    fn answer(&self, request: &Request) -> Reply {
        let result = match request.method.as_str() {
            "mux.hello" => json(&HelloAnswer {
                instance_id: self.instance_id.clone(),
                providers: Vec::new(),
            }),
            "mux.subscribe" => json(&FullState {
                seq: 0,
                providers: Vec::new(),
                groups: Vec::new(),
                terminals: Vec::new(),
            }),
            _ => {
                return Reply::error(
                    request.id,
                    ErrorKind::Unsupported,
                    "this Mac does not offer that method",
                )
            }
        };
        Reply::result(request.id, result)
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

fn json<T: Serialize>(answer: &T) -> serde_json::Value {
    serde_json::to_value(answer).expect("a mux answer is plain data and always serializes")
}
