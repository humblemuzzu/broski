//! Each bound stops one value from growing without limit; frame decoding enforces the byte bounds.

use std::time::Duration;

/// Within this the machine answers every request; a request still unanswered after it and the
/// link's own delay has lost its link.
pub const REQUEST_DEADLINE: Duration = Duration::from_secs(15);
/// Requests one device may have the machine work on at once, across its sessions: a change whose
/// session is gone counts until it ends. Past them the machine answers `capacity`.
pub const MAX_IN_FLIGHT: usize = 64;

/// UTF-8 bytes of a request, and of a CLOSE or FACTS payload.
pub const MAX_CONTROL_BYTES: usize = 64 * 1024;
/// UTF-8 bytes of an answer or an event. A full state travels as one message; the machine admits
/// groups and terminals only while the whole state still fits.
pub const MAX_MACHINE_CONTROL_BYTES: usize = 1024 * 1024;
/// Objects and arrays one control message may nest, the outermost counted. Checked before the JSON
/// parser runs, whose own recursion limit would fail the message before its `id` is read; a deeper
/// message is still answered `invalid` when it names one.
pub const MAX_JSON_DEPTH: usize = 32;
pub const MAX_DATA_BYTES: usize = 64 * 1024;
/// What the daemon puts in one output frame, so a keystroke's echo never waits behind much output.
pub const DATA_CHUNK_BYTES: usize = 16 * 1024;
/// Open terminal channels per device session.
pub const MAX_CHANNELS: usize = 64;
pub const MAX_PROVIDERS: usize = 16;
pub const MAX_GROUPS: usize = 1_000;
pub const MAX_TERMINALS: usize = 1_000;
/// Ids, names, titles, labels, agent names and a provider's detail.
pub const MAX_LABEL_CHARS: usize = 256;
/// Paths, status messages and one argument of a command line.
pub const MAX_TEXT_CHARS: usize = 4_096;
pub const MAX_ARGS: usize = 256;
/// Columns or rows.
pub const MAX_GRID: u16 = 500;
/// The last lines of a terminal's screen a preview shows, and the UTF-8 bytes they take at most.
pub const PREVIEW_LINES: usize = 10;
pub const MAX_PREVIEW_BYTES: usize = 2 * 1024;
/// UTF-8 bytes of clipboard text either way: a terminal's copy a phone is offered, and the text
/// `mux.clipboard_set` puts on the machine's pasteboard. A longer copy is not offered.
pub const MAX_CLIPBOARD_BYTES: usize = 32 * 1024;
/// Bytes of one uploaded file; a provider may take fewer (herdr-core 8 MiB).
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
/// Previews one `previews` event carries: with every preview at its bounds, the event still fits
/// one message from the machine.
pub const MAX_PREVIEWS_PER_EVENT: usize = 32;

// A preview escapes to at most twice its bytes, and its id (at most `MAX_LABEL_CHARS` characters of
// four bytes, none a control character) as much again.
const _: () = assert!(
    MAX_PREVIEWS_PER_EVENT * (2 * MAX_PREVIEW_BYTES + 8 * MAX_LABEL_CHARS + 64) + 64
        <= MAX_MACHINE_CONTROL_BYTES
);
