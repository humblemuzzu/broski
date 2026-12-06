//! herdr-core's paints in an attach's bytes. Every paint opens with CAN, which cancels a sequence
//! the bytes before it cut off, then a soft reset (`paint_state` and ghostty-vt's
//! `Terminal::paint`, alike in every release). herdr-core paints on attach, for a viewer that fell
//! 4 MiB behind, after a read that scrolled a full-screen program, and again once a sequence too
//! long to carry over ends; the last two land anywhere in the stream, even across frames.

use std::borrow::Cow;

const PAINT: &[u8] = b"\x18\x1b[!p";

#[derive(Default)]
pub(super) struct Paints {
    /// The end of the last DATA when it may be the start of a paint's opening, held until the
    /// next shows which: on its own it would draw nothing.
    held: Vec<u8>,
}

impl Paints {
    /// Hands `each` the bytes in order, cut before every paint, with whether the piece is one.
    pub(super) fn split(&mut self, payload: &[u8], mut each: impl FnMut(&[u8], bool)) {
        let mut bytes = Cow::Borrowed(payload);
        if !self.held.is_empty() {
            let mut joined = std::mem::take(&mut self.held);
            joined.extend_from_slice(payload);
            bytes = Cow::Owned(joined);
        }
        let whole = bytes.len() - opening_at_end(&bytes);
        self.held = bytes[whole..].to_vec();
        let bytes = &bytes[..whole];
        let mut from = 0;
        while let Some(at) = bytes.get(from + 1..).and_then(find) {
            let at = from + 1 + at;
            each(&bytes[from..at], bytes[from..].starts_with(PAINT));
            from = at;
        }
        each(&bytes[from..], bytes[from..].starts_with(PAINT));
    }
}

fn find(bytes: &[u8]) -> Option<usize> {
    bytes
        .windows(PAINT.len())
        .position(|window| window == PAINT)
}

/// How many of the last bytes begin a paint's opening that the next DATA may finish.
fn opening_at_end(bytes: &[u8]) -> usize {
    (1..PAINT.len())
        .rev()
        .find(|&len| bytes.ends_with(&PAINT[..len]))
        .unwrap_or(0)
}
