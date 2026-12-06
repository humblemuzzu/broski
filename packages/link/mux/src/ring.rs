//! A terminal's newest output at absolute offsets, with the size changes made between its bytes,
//! so a viewer replaying it applies each size before the bytes written at that size.

use std::collections::VecDeque;

/// Size changes kept between the ring's bytes; older ones fold into the first.
const MAX_MARKS: usize = 64;

/// The grid and its leader from `offset` on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Mark {
    pub seq: u64,
    pub offset: u64,
    pub cols: u16,
    pub rows: u16,
    pub leader: Option<u64>,
}

pub(crate) struct Ring {
    bytes: VecDeque<u8>,
    /// The offset of `bytes[0]`.
    start: u64,
    capacity: usize,
    /// Never empty: `marks[0]` is in effect at `start`.
    marks: VecDeque<Mark>,
    next_seq: u64,
}

impl Ring {
    pub(crate) fn new(capacity: usize, cols: u16, rows: u16) -> Ring {
        let first = Mark {
            seq: 0,
            offset: 0,
            cols,
            rows,
            leader: None,
        };
        Ring {
            bytes: VecDeque::new(),
            start: 0,
            capacity,
            marks: VecDeque::from([first]),
            next_seq: 1,
        }
    }

    pub(crate) fn start(&self) -> u64 {
        self.start
    }

    pub(crate) fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    pub(crate) fn append(&mut self, data: &[u8]) {
        self.bytes.extend(data);
        let excess = self.bytes.len().saturating_sub(self.capacity);
        if excess > 0 {
            self.bytes.drain(..excess);
            self.start += excess as u64;
        }
        while self.marks.len() > 1 && self.marks[1].offset <= self.start {
            self.marks.pop_front();
        }
    }

    /// The bytes from `from` to `to`, both inside the ring.
    pub(crate) fn read(&self, from: u64, to: u64) -> Vec<u8> {
        let at = |offset: u64| usize::try_from(offset - self.start).expect("inside the ring");
        let (from, to) = (at(from), at(to));
        let (front, back) = self.bytes.as_slices();
        let mut out = Vec::with_capacity(to - from);
        if from < front.len() {
            out.extend_from_slice(&front[from..to.min(front.len())]);
        }
        if to > front.len() {
            out.extend_from_slice(&back[from.saturating_sub(front.len())..to - front.len()]);
        }
        out
    }

    /// Records a new grid or leader from the end on. False when neither changed.
    pub(crate) fn mark(&mut self, cols: u16, rows: u16, leader: Option<u64>) -> bool {
        let last = self.current();
        if (last.cols, last.rows, last.leader) == (cols, rows, leader) {
            return false;
        }
        self.marks.push_back(Mark {
            seq: self.next_seq,
            offset: self.end(),
            cols,
            rows,
            leader,
        });
        self.next_seq += 1;
        while self.marks.len() > MAX_MARKS {
            let folded = self.marks.remove(1).expect("more than one mark");
            self.marks[0] = Mark {
                offset: self.marks[0].offset,
                ..folded
            };
        }
        true
    }

    /// The mark in effect at `start`: where a replay begins.
    pub(crate) fn base(&self) -> Mark {
        self.marks[0]
    }

    pub(crate) fn current(&self) -> Mark {
        *self.marks.back().expect("never empty")
    }

    /// The first mark after the one numbered `seq`.
    pub(crate) fn after(&self, seq: u64) -> Option<Mark> {
        self.marks.iter().find(|mark| mark.seq > seq).copied()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_ring_keeps_the_newest_bytes_at_their_offsets() {
        let mut ring = Ring::new(8, 80, 24);
        ring.append(b"abcdef");
        ring.append(b"ghijk");
        assert_eq!((ring.start(), ring.end()), (3, 11));
        assert_eq!(ring.read(3, 11), b"defghijk");
        assert_eq!(ring.read(9, 11), b"jk");
    }

    #[test]
    fn a_mark_scrolled_out_becomes_the_base_of_a_replay() {
        let mut ring = Ring::new(4, 80, 24);
        ring.append(b"ab");
        assert!(ring.mark(100, 30, Some(1)));
        assert!(!ring.mark(100, 30, Some(1)), "nothing changed");
        ring.append(b"cd");
        assert_eq!(ring.base().cols, 80);
        assert_eq!(ring.after(0).map(|mark| mark.offset), Some(2));
        ring.append(b"ef");
        assert_eq!((ring.base().cols, ring.base().rows), (100, 30));
        assert_eq!(ring.after(ring.base().seq), None);
    }
}
