//! Each bound stops one value from growing without limit; frame decoding enforces the byte bounds.

/// UTF-8 bytes of one control message on channel 0: a request, an answer or an event.
pub const MAX_CONTROL_BYTES: usize = 64 * 1024;
pub const MAX_DATA_BYTES: usize = 64 * 1024;
/// What the daemon puts in one output frame, so a keystroke's echo never waits behind much output.
pub const DATA_CHUNK_BYTES: usize = 16 * 1024;
/// Open terminal channels per device session.
pub const MAX_CHANNELS: usize = 64;
pub const MAX_PROVIDERS: usize = 16;
pub const MAX_GROUPS: usize = 1_000;
pub const MAX_TERMINALS: usize = 1_000;
/// Ids, names, titles, labels and agent names.
pub const MAX_LABEL_CHARS: usize = 256;
/// Paths, details, status messages and one argument of a command line.
pub const MAX_TEXT_CHARS: usize = 4_096;
