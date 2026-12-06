//! OSC 52 in a terminal's output: `ESC ] 52 ; <selections> ; <base64> (BEL | ESC \)`, a program
//! copying text to the clipboard. The scanner takes every such sequence out of the stream, whatever
//! reads it next: a copy becomes text to offer the phones attached (at most `MAX_CLIPBOARD_BYTES`,
//! valid UTF-8; a longer or broken one is dropped), and a query (`?` as the data) is dropped
//! unanswered, so no phone's emulator ever sends the phone's clipboard to a program on the Mac, or
//! puts a copy on the phone's pasteboard by itself. A sequence may be cut across reads: the bytes
//! that could begin one wait for the next read (at most `ESC ] 5 2`), and a copy's data is kept
//! only up to its bound. CAN or SUB abandons a sequence, and an ESC that is not ST ends it and
//! starts what follows, as a terminal's parser does.

use base64::alphabet::STANDARD;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use broski_mux_proto::limits::MAX_CLIPBOARD_BYTES;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;
const CAN: u8 = 0x18;
const SUB: u8 = 0x1a;
/// The base64 of the largest copy offered.
const MAX_ENCODED: usize = MAX_CLIPBOARD_BYTES.div_ceil(3) * 4;
/// Programs pad their base64 or do not.
const BASE64: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    /// The bytes held so far are `ESC`, `ESC ]`, `ESC ] 5` or `ESC ] 5 2`: `matched` of them.
    Prefix(usize),
    /// Inside an OSC 52, before the `;` that ends its selections.
    Selections,
    Data,
    /// An ESC inside the sequence: ST when `\` follows.
    Escape,
}

const PREFIX: &[u8] = b"\x1b]52;";

#[derive(Default)]
pub(crate) struct Osc52 {
    state: State,
    data: Vec<u8>,
    /// The data passed `MAX_ENCODED`: the copy is not offered.
    over: bool,
}

/// What one read leaves: the output without OSC 52, and the copies it made.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Scanned {
    pub output: Vec<u8>,
    pub copies: Vec<String>,
}

impl Osc52 {
    pub(crate) fn scan(&mut self, input: &[u8]) -> Scanned {
        let mut scanned = Scanned {
            output: Vec::with_capacity(input.len()),
            copies: Vec::new(),
        };
        for &byte in input {
            self.step(byte, &mut scanned);
        }
        scanned
    }

    /// The output ended: bytes held as the start of a sequence that never came are output after
    /// all.
    pub(crate) fn flush(&mut self) -> Vec<u8> {
        match std::mem::take(&mut self.state) {
            State::Prefix(matched) => PREFIX[..matched].to_vec(),
            _ => Vec::new(),
        }
    }

    fn step(&mut self, byte: u8, scanned: &mut Scanned) {
        match self.state {
            State::Ground if byte == ESC => self.state = State::Prefix(1),
            State::Ground => scanned.output.push(byte),
            State::Prefix(matched) => self.prefix(matched, byte, scanned),
            State::Selections | State::Data => self.inside(byte, scanned),
            State::Escape if byte == b'\\' => self.end(scanned),
            State::Escape => {
                self.abandon();
                self.step(ESC, scanned);
                self.step(byte, scanned);
            }
        }
    }

    fn prefix(&mut self, matched: usize, byte: u8, scanned: &mut Scanned) {
        if byte == PREFIX[matched] {
            let matched = matched + 1;
            self.state = if matched == PREFIX.len() {
                State::Selections
            } else {
                State::Prefix(matched)
            };
            return;
        }
        scanned.output.extend_from_slice(&PREFIX[..matched]);
        self.state = State::Ground;
        self.step(byte, scanned);
    }

    fn inside(&mut self, byte: u8, scanned: &mut Scanned) {
        match byte {
            BEL => self.end(scanned),
            ESC => self.state = State::Escape,
            CAN | SUB => self.abandon(),
            b';' if self.state == State::Selections => self.state = State::Data,
            _ if self.state == State::Selections => {}
            _ if self.over => {}
            _ if self.data.len() >= MAX_ENCODED => {
                self.over = true;
                self.data = Vec::new();
            }
            _ => self.data.push(byte),
        }
    }

    fn end(&mut self, scanned: &mut Scanned) {
        let data = std::mem::take(&mut self.data);
        let over = self.over;
        self.abandon();
        if over || data.is_empty() || data == b"?" {
            return;
        }
        let text = BASE64
            .decode(&data)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok());
        if let Some(text) =
            text.filter(|text| !text.is_empty() && text.len() <= MAX_CLIPBOARD_BYTES)
        {
            scanned.copies.push(text);
        }
    }

    fn abandon(&mut self) {
        self.state = State::Ground;
        self.data.clear();
        self.over = false;
    }
}

#[cfg(test)]
#[path = "osc52_tests.rs"]
mod tests;
