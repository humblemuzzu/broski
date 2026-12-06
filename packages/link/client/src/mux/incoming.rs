//! A mux frame from the machine, decoded before the machine's lock is taken: answers and events on
//! channel 0 of `STREAM_MUX_CTRL`, and what each terminal channel carries. A frame that does not
//! decode, or that only a phone sends, is dropped.

use broski_mux_proto::{
    Closed, Event, Frame, FromMachine, Kind, Reply, Reset, SizeControl, CONTROL_CHANNEL,
};
use tracing::debug;

use super::queue::Item;
use super::views::ChannelItem;

pub(crate) enum Incoming {
    Reply(Reply),
    Event(Event),
    Channel(u32, ChannelItem),
}

/// `control` says the frame came on `STREAM_MUX_CTRL`, the only stream channel 0 travels on.
pub(crate) fn read(control: bool, bytes: &[u8]) -> Option<Incoming> {
    let frame = Frame::decode(bytes)
        .inspect_err(|error| debug!(%error, "mux frame dropped"))
        .ok()?;
    if frame.channel == CONTROL_CHANNEL {
        return control.then(|| message(frame.payload)).flatten();
    }
    let item = match frame.kind {
        Kind::Data => ChannelItem::Stream(Item::Output(frame.payload.to_vec())),
        Kind::Reset => ChannelItem::Stream(Item::Reset(
            Reset::decode(frame.payload).ok()?.history_bytes,
        )),
        Kind::SizeControl => {
            let size = SizeControl::decode(frame.payload).ok()?;
            ChannelItem::Stream(Item::Size {
                cols: size.cols,
                rows: size.rows,
                leads: size.phone_leads,
            })
        }
        Kind::Close => ChannelItem::Closed(Closed::decode(frame.payload).ok()?),
        Kind::Resize | Kind::Focus | Kind::Facts | Kind::AutomaticInput | Kind::UploadData => {
            return None
        }
    };
    Some(Incoming::Channel(frame.channel, item))
}

fn message(payload: &[u8]) -> Option<Incoming> {
    match FromMachine::decode(payload) {
        Ok(FromMachine::Reply(reply)) => Some(Incoming::Reply(reply)),
        Ok(FromMachine::Event(event)) => match Event::try_from(event) {
            Ok(event) => Some(Incoming::Event(event)),
            Err(error) => {
                debug!(%error, "a mux event this phone does not know");
                None
            }
        },
        Err(error) => {
            debug!(%error, "mux control message dropped");
            None
        }
    }
}
