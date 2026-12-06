//! A device session's terminal channels: one provider attach each, numbered from 1 and never
//! reused within a link session, so a late frame for a detached channel cannot reach another. An
//! upload takes its number from the same count, so it never names a channel either.

use std::collections::BTreeMap;
use std::ops::Bound;
use std::task::{Context, Poll};

use broski_mux::{Attachment, Downstream, Upstream};
use broski_mux_proto::limits::MAX_CHANNELS;
use broski_mux_proto::{
    AttachAnswer, AttachMode, ErrorKind, Focus, Frame, Kind, ReplyError, Resize,
};
use tracing::debug;

#[derive(Default)]
pub(super) struct Channels {
    open: BTreeMap<u32, Channel>,
    last: u32,
    /// The channel read last: the next read starts after it, so one busy terminal cannot starve
    /// another.
    turn: u32,
}

struct Channel {
    /// The terminal's scoped id: a copy made in it reaches this session.
    terminal: String,
    mode: AttachMode,
    /// The last size a passive channel asked for, sent upstream when it takes the size.
    parked: Option<Resize>,
    /// `None` while the attach is still on its way.
    attachment: Option<Attachment>,
}

impl Channels {
    /// Holds a channel number for an attach to `terminal` on its way.
    pub(super) fn reserve(
        &mut self,
        terminal: String,
        mode: AttachMode,
    ) -> Result<u32, ReplyError> {
        if self.open.len() >= MAX_CHANNELS {
            return Err(ReplyError::new(
                ErrorKind::Capacity,
                format!("{MAX_CHANNELS} terminals are attached already"),
            ));
        }
        let number = self.next_number();
        let channel = Channel {
            terminal,
            mode,
            parked: None,
            attachment: None,
        };
        self.open.insert(number, channel);
        Ok(number)
    }

    /// The next number no channel holds and this link session never gave out.
    pub(super) fn next_number(&mut self) -> u32 {
        self.last = self.last.checked_add(1).unwrap_or(1);
        while self.open.contains_key(&self.last) {
            self.last = self.last.checked_add(1).unwrap_or(1);
        }
        self.last
    }

    /// A channel is attached to `terminal`, or attaching.
    pub(super) fn shows(&self, terminal: &str) -> bool {
        self.open
            .values()
            .any(|channel| channel.terminal == terminal)
    }

    pub(super) fn fill(&mut self, channel: u32, attachment: Attachment) -> AttachAnswer {
        let answer = AttachAnswer {
            channel,
            cols: attachment.attached.cols,
            rows: attachment.attached.rows,
            leads: attachment.attached.leads,
        };
        if let Some(open) = self.open.get_mut(&channel) {
            open.attachment = Some(attachment);
        }
        answer
    }

    pub(super) fn release(&mut self, channel: u32) {
        self.open.remove(&channel);
    }

    pub(super) fn clear(&mut self) {
        self.open.clear();
        self.last = 0;
        self.turn = 0;
    }

    pub(super) fn detach(&mut self, channel: u32) -> Result<(), ReplyError> {
        self.attached(channel)?;
        self.open.remove(&channel);
        Ok(())
    }

    /// `take` makes the channel active and lets it lead; `false` gives the size back.
    pub(super) fn claim(&mut self, channel: u32, take: bool) -> Result<(), ReplyError> {
        let open = self.attached(channel)?;
        match (open.mode, take) {
            (AttachMode::Observe, _) => {
                return Err(ReplyError::new(
                    ErrorKind::Unsupported,
                    "the channel only watches",
                ))
            }
            (_, true) => open.take(),
            (_, false) => {
                open.mode = AttachMode::Passive;
                open.send(Upstream::Claim(false));
            }
        }
        Ok(())
    }

    /// One frame of input for a channel. False when the channel is not open, which the phone is
    /// told with a CLOSE.
    pub(super) fn input(&mut self, frame: &Frame<'_>) -> bool {
        let Some(open) = self
            .open
            .get_mut(&frame.channel)
            .filter(|open| open.attachment.is_some())
        else {
            return false;
        };
        let upstream = match frame.kind {
            Kind::Data => Upstream::Input(frame.payload.to_vec()),
            Kind::AutomaticInput => Upstream::AutomaticInput(frame.payload.to_vec()),
            Kind::Facts => Upstream::Facts(frame.payload.to_vec()),
            Kind::Resize => match Resize::decode(frame.payload) {
                Ok(size) => Upstream::Resize(size),
                Err(_) => return true,
            },
            Kind::Focus => match Focus::decode(frame.payload) {
                Ok(focus) => Upstream::Focus(focus.focused),
                Err(_) => return true,
            },
            Kind::Close | Kind::SizeControl | Kind::Reset | Kind::UploadData => return true,
        };
        open.forward(upstream);
        true
    }

    /// The next item of any attached channel, starting after the one read last. A channel whose
    /// feed closed is gone once its CLOSE is read.
    pub(super) fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<(u32, Downstream)> {
        let after = (Bound::Excluded(self.turn), Bound::Unbounded);
        let ready = poll_range(self.open.range_mut(after), cx)
            .or_else(|| poll_range(self.open.range_mut(..=self.turn), cx));
        let Some((channel, item)) = ready else {
            return Poll::Pending;
        };
        self.turn = channel;
        if matches!(item, Downstream::Closed(_)) {
            self.open.remove(&channel);
        }
        Poll::Ready((channel, item))
    }

    fn attached(&mut self, channel: u32) -> Result<&mut Channel, ReplyError> {
        self.open
            .get_mut(&channel)
            .filter(|open| open.attachment.is_some())
            .ok_or_else(|| ReplyError::new(ErrorKind::NotFound, format!("no channel {channel}")))
    }
}

fn poll_range<'a>(
    mut channels: impl Iterator<Item = (&'a u32, &'a mut Channel)>,
    cx: &mut Context<'_>,
) -> Option<(u32, Downstream)> {
    channels.find_map(|(id, channel)| {
        let attachment = channel.attachment.as_mut()?;
        match attachment.attached.feed.poll_next(cx) {
            Poll::Ready(item) => Some((*id, item)),
            Poll::Pending => None,
        }
    })
}

impl Channel {
    /// A passive channel sends nothing that would take the size: its resize waits for a take, its
    /// focus is dropped, and its first keystroke takes the size. An observing one only watches.
    fn forward(&mut self, upstream: Upstream) {
        match (self.mode, &upstream) {
            (AttachMode::Observe, Upstream::Facts(_)) => {}
            (AttachMode::Observe, _) => return,
            (AttachMode::Passive, Upstream::Resize(size)) => {
                self.parked = Some(*size);
                return;
            }
            (AttachMode::Passive, Upstream::Focus(_)) => return,
            (AttachMode::Passive, Upstream::Input(_)) => self.take(),
            _ => {}
        }
        self.send(upstream);
    }

    fn take(&mut self) {
        self.mode = AttachMode::Active;
        if let Some(size) = self.parked.take() {
            self.send(Upstream::Resize(size));
        }
        self.send(Upstream::Claim(true));
    }

    fn send(&self, upstream: Upstream) {
        let Some(attachment) = &self.attachment else {
            return;
        };
        if let Err(error) = attachment.attached.input.send(upstream) {
            debug!(kind = ?error.kind, message = error.message, "terminal input refused");
        }
    }
}
