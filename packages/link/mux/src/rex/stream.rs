//! A Rex terminal stream: a snapshot in Ghostty's private format, which no phone can read, then
//! the program's bytes with Rex's records among them as `ESC _ rex1;<nonce>;<json> ESC \`. The
//! snapshot is skipped up to the first record carrying this stream's nonce (the size record Rex
//! sends right after it); an APC with any other nonce is the program's and stays in its output.

use serde::Deserialize;

/// Rex keeps each record within 64 KiB.
const MAX_RECORD: usize = 64 * 1024;
const TERMINATOR: &[u8] = b"\x1b\\";

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Piece {
    Output(Vec<u8>),
    Resize {
        cols: u32,
        rows: u32,
        owner: Option<String>,
    },
    Exited(i64),
}

pub(super) struct Parser {
    /// `ESC _ rex1;<nonce>;`, the start of every record of this stream.
    prefix: Vec<u8>,
    /// Past the snapshot: bytes are output from here on.
    live: bool,
    /// The start of a record, or what may become one, waiting for the rest.
    held: Vec<u8>,
}

enum Scan {
    /// A record of this stream, `len` bytes long; `None` for one of a type unknown here.
    Record(usize, Option<Piece>),
    /// Could still become a record once more bytes arrive.
    Partial,
    NotOurs,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Wire {
    Resize {
        cols: u32,
        rows: u32,
        owner: Option<String>,
    },
    ChildExited {
        exit_code: i64,
    },
    #[serde(other)]
    Other,
}

impl Parser {
    pub(super) fn new(nonce: u64) -> Parser {
        Parser {
            prefix: format!("\x1b_rex1;{nonce};").into_bytes(),
            live: false,
            held: Vec::new(),
        }
    }

    pub(super) fn feed(&mut self, bytes: &[u8]) -> Vec<Piece> {
        let mut data = std::mem::take(&mut self.held);
        data.extend_from_slice(bytes);
        let mut pieces = Vec::new();
        let (mut output_from, mut at) = (0, 0);
        while let Some(found) = data[at..].iter().position(|byte| *byte == 0x1b) {
            let start = at + found;
            match self.scan(&data[start..]) {
                Scan::Record(len, piece) => {
                    self.output(&data[output_from..start], &mut pieces);
                    self.live = true;
                    pieces.extend(piece);
                    at = start + len;
                    output_from = at;
                }
                Scan::Partial => {
                    self.output(&data[output_from..start], &mut pieces);
                    self.held = data[start..].to_vec();
                    return pieces;
                }
                Scan::NotOurs => at = start + 1,
            }
        }
        self.output(&data[output_from..], &mut pieces);
        pieces
    }

    /// Before the first record every byte is snapshot, and dropped.
    fn output(&self, bytes: &[u8], pieces: &mut Vec<Piece>) {
        if self.live && !bytes.is_empty() {
            pieces.push(Piece::Output(bytes.to_vec()));
        }
    }

    fn scan(&self, rest: &[u8]) -> Scan {
        if rest.len() < self.prefix.len() {
            return if self.prefix.starts_with(rest) {
                Scan::Partial
            } else {
                Scan::NotOurs
            };
        }
        if !rest.starts_with(&self.prefix) {
            return Scan::NotOurs;
        }
        let body = &rest[self.prefix.len()..];
        match body
            .windows(TERMINATOR.len())
            .position(|window| window == TERMINATOR)
        {
            Some(end) => Scan::Record(
                self.prefix.len() + end + TERMINATOR.len(),
                piece(&body[..end]),
            ),
            None if body.len() <= MAX_RECORD => Scan::Partial,
            None => Scan::NotOurs,
        }
    }
}

/// `theme` and any type a newer Rex adds are skipped.
fn piece(json: &[u8]) -> Option<Piece> {
    match serde_json::from_slice(json).ok()? {
        Wire::Resize { cols, rows, owner } => Some(Piece::Resize { cols, rows, owner }),
        Wire::ChildExited { exit_code } => Some(Piece::Exited(exit_code)),
        Wire::Other => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: u64 = 15_428_599_745_112_454_076;

    fn record(nonce: u64, json: &str) -> Vec<u8> {
        format!("\x1b_rex1;{nonce};{json}\x1b\\").into_bytes()
    }

    fn output(pieces: &[Piece]) -> Vec<u8> {
        pieces
            .iter()
            .filter_map(|piece| match piece {
                Piece::Output(bytes) => Some(bytes.clone()),
                _ => None,
            })
            .flatten()
            .collect()
    }

    #[test]
    fn the_snapshot_goes_and_the_records_split_the_output() {
        let resize = r#"{"type":"resize","cols":100,"rows":30,"cell_width_px":9,"cell_height_px":18,"owner":"client:a"}"#;
        let mut stream = b"GHOSTSNP\x01\x00\x1b_junk".to_vec();
        stream.extend(record(NONCE + 1, resize));
        stream.extend(record(NONCE, resize));
        stream.extend(b"$ echo hi\r\n");
        stream.extend(record(NONCE, r#"{"type":"theme","background":"000000"}"#));
        stream.extend(record(7, r#"{"type":"resize","cols":1,"rows":1}"#));
        stream.extend(record(NONCE, r#"{"type":"child_exited","exit_code":3}"#));

        let mut parser = Parser::new(NONCE);
        let mut pieces = Vec::new();
        for byte in &stream {
            pieces.extend(parser.feed(std::slice::from_ref(byte)));
        }
        let records: Vec<&Piece> = pieces
            .iter()
            .filter(|piece| !matches!(piece, Piece::Output(_)))
            .collect();
        assert_eq!(
            records,
            [
                &Piece::Resize {
                    cols: 100,
                    rows: 30,
                    owner: Some("client:a".to_owned())
                },
                &Piece::Exited(3)
            ],
            "the snapshot's look-alike and another nonce's record are no records of this stream"
        );
        let mut expected = b"$ echo hi\r\n".to_vec();
        expected.extend(record(7, r#"{"type":"resize","cols":1,"rows":1}"#));
        assert_eq!(output(&pieces), expected, "a program's APC is its output");
    }

    #[test]
    fn an_unterminated_look_alike_is_output_once_it_passes_a_records_bound() {
        let mut parser = Parser::new(NONCE);
        parser.feed(&record(NONCE, r#"{"type":"resize","cols":80,"rows":24}"#));
        let mut fake = format!("\x1b_rex1;{NONCE};").into_bytes();
        fake.extend(vec![b'x'; MAX_RECORD + 1]);
        let pieces = parser.feed(&fake);
        assert_eq!(output(&pieces), fake);
    }
}
