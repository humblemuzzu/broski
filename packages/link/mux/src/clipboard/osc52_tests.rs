use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use broski_mux_proto::limits::MAX_CLIPBOARD_BYTES;

use super::{Osc52, Scanned};

fn copy(text: &str, end: &str) -> Vec<u8> {
    format!("\x1b]52;c;{}{end}", STANDARD.encode(text)).into_bytes()
}

/// Every read in turn, then the end of the output: what came out and what was copied.
fn scan_all(reads: &[&[u8]]) -> (Vec<u8>, Vec<String>) {
    let mut scanner = Osc52::default();
    let mut output = Vec::new();
    let mut copies = Vec::new();
    for read in reads {
        let Scanned {
            output: out,
            copies: copied,
        } = scanner.scan(read);
        output.extend(out);
        copies.extend(copied);
    }
    output.extend(scanner.flush());
    (output, copies)
}

#[test]
fn a_copy_ended_by_bel_or_st_is_taken_out_and_offered() {
    let mut stream = b"before ".to_vec();
    stream.extend(copy("hello", "\x07"));
    stream.extend(b" middle ");
    stream.extend(copy("wörld\n", "\x1b\\"));
    stream.extend(b" after");
    let (output, copies) = scan_all(&[&stream]);
    assert_eq!(output, b"before  middle  after");
    assert_eq!(copies, ["hello", "wörld\n"]);
}

#[test]
fn a_copy_cut_anywhere_across_reads_is_seen_and_nothing_else_is_held() {
    let mut stream = b"a\x1b[1mb".to_vec();
    stream.extend(copy("split", "\x1b\\"));
    stream.extend(b"c\x1b]0;title\x07d");
    for cut in 0..stream.len() {
        let (output, copies) = scan_all(&[&stream[..cut], &stream[cut..]]);
        assert_eq!(output, b"a\x1b[1mbc\x1b]0;title\x07d", "cut at {cut}");
        assert_eq!(copies, ["split"], "cut at {cut}");
    }
    let mut scanner = Osc52::default();
    assert_eq!(
        scanner.scan(b"x\x1b]5").output,
        b"x",
        "a possible start waits"
    );
    assert_eq!(
        scanner.scan(b"0;y\x07").output,
        b"\x1b]50;y\x07",
        "and is output after all"
    );
}

#[test]
fn a_query_is_dropped_and_never_reaches_the_phone() {
    let (output, copies) = scan_all(&[b"$ \x1b]52;c;?\x07 \x1b]52;;?\x1b\\ok"]);
    assert_eq!(output, b"$  ok");
    assert!(copies.is_empty());
}

#[test]
fn an_oversized_or_broken_copy_is_taken_out_and_not_offered() {
    let big = "x".repeat(MAX_CLIPBOARD_BYTES + 1);
    let at_bound = "y".repeat(MAX_CLIPBOARD_BYTES);
    let mut stream = copy(&big, "\x07");
    stream.extend(copy(&at_bound, "\x07"));
    stream.extend(b"\x1b]52;c;!!!\x07");
    stream.extend(format!("\x1b]52;c;{}\x07", STANDARD.encode([0xff, 0xfe])).as_bytes());
    stream.extend(b"\x1b]52;c;\x07end");
    let (output, copies) = scan_all(&[&stream]);
    assert_eq!(output, b"end");
    assert_eq!(copies, [at_bound]);
}

#[test]
fn can_abandons_a_copy_and_an_esc_ends_it_and_starts_the_next_sequence() {
    let (output, copies) = scan_all(&[b"\x1b]52;c;aGk=\x18after\x1b]52;c;aGk=\x1b[31mred"]);
    assert_eq!(output, b"after\x1b[31mred");
    assert!(copies.is_empty());
    let (output, copies) = scan_all(&[b"\x1b]52;c;aGk\x07"]);
    assert_eq!(
        (output.as_slice(), copies),
        (b"".as_slice(), vec!["hi".to_owned()])
    );
}

#[test]
fn a_trailing_start_is_output_once_the_output_ends() {
    let (output, copies) = scan_all(&[b"ends with \x1b]52"]);
    assert_eq!(output, b"ends with \x1b]52");
    assert!(copies.is_empty());
}
