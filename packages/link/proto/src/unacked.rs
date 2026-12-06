use std::collections::{BTreeMap, VecDeque};

use crate::frame;

/// The encoded DATA frames sent and not yet acknowledged, oldest first, with their bytes counted
/// in total and per stream. Frames leave only through `drop_oldest`, so the counts cannot drift.
#[derive(Default)]
pub(crate) struct Unacked {
    frames: VecDeque<Vec<u8>>,
    bytes: usize,
    /// Only streams with a frame held: an entry goes when its count reaches 0.
    by_stream: BTreeMap<u32, usize>,
}

impl Unacked {
    pub(crate) fn push(&mut self, encoded: Vec<u8>) {
        self.bytes += encoded.len();
        *self
            .by_stream
            .entry(frame::stream_of(&encoded))
            .or_default() += encoded.len();
        self.frames.push_back(encoded);
    }

    /// Drops the `count` oldest frames, or all of them when fewer are held, and returns how many
    /// it dropped.
    pub(crate) fn drop_oldest(&mut self, count: u64) -> u64 {
        let count =
            usize::try_from(count).map_or(self.frames.len(), |count| count.min(self.frames.len()));
        for encoded in self.frames.drain(..count) {
            let stream = frame::stream_of(&encoded);
            let held = self
                .by_stream
                .get_mut(&stream)
                .expect("every held frame's stream is counted");
            *held -= encoded.len();
            if *held == 0 {
                self.by_stream.remove(&stream);
            }
            self.bytes -= encoded.len();
        }
        count as u64
    }

    pub(crate) fn get_mut(&mut self, index: usize) -> Option<&mut Vec<u8>> {
        self.frames.get_mut(index)
    }

    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }

    pub(crate) fn bytes_on(&self, stream: u32) -> usize {
        self.by_stream.get(&stream).copied().unwrap_or(0)
    }
}
