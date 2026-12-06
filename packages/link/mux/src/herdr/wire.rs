//! herdr-core's framed mode, `[channel u32 LE][kind u8][len u32 LE][payload]`, the plain-mode
//! `hello` that switches a connection to it, and what that `hello` must answer. Spec: herdr-core's
//! `schema/README.md`.

use std::io;

use broski_mux_proto::ProviderCaps;
use serde_json::{json, Value};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::OwnedWriteHalf;

pub(super) const DATA: u8 = 0;
/// `u32 LE`: stream bytes the viewer consumed, so the core may send that many more.
pub(super) const CREDIT: u8 = 1;
pub(super) const CLOSE: u8 = 2;
pub(super) const RESIZE: u8 = 3;
pub(super) const FOCUS: u8 = 4;
pub(super) const FACTS: u8 = 5;
pub(super) const AUTOMATIC_INPUT: u8 = 6;
pub(super) const SIZE_CONTROL: u8 = 7;

const HEADER: usize = 9;
pub(super) const MAX_PAYLOAD: usize = 16 << 20;
/// DATA a stream is sent before its viewer credits anything.
pub(super) const WINDOW: u32 = 256 * 1024;
/// The bit of a SIZE_CONTROL's flags that says this viewer leads.
const LEADS: u8 = 1;
/// The plain-mode reply to `hello`, which comes before any frame.
const MAX_HELLO_LINE: u64 = 1 << 20;
/// The generation of herdr-core's protocol this client speaks.
const GENERATION: u64 = 1;
/// The oldest core this connector is written for: the oldest the Herdr app runs on.
const MIN_VERSION: (u64, u64, u64) = (0, 1, 11);
const REQUIRED: [&str; 2] = ["terminal.attach", "events.subscribe"];

pub(super) struct Frame {
    pub(super) channel: u32,
    pub(super) kind: u8,
    pub(super) payload: Vec<u8>,
}

pub(super) fn encode(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let len = u32::try_from(payload.len()).expect("a frame payload is under 4 GiB");
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(payload);
    out
}

/// One JSON-RPC message on channel 0.
pub(super) fn message(message: &Value) -> Vec<u8> {
    encode(0, DATA, message.to_string().as_bytes())
}

/// `u16 LE` cols, then rows: herdr-core's RESIZE and the head of its SIZE_CONTROL.
pub(super) fn grid(cols: u16, rows: u16) -> [u8; 4] {
    let [c0, c1] = cols.to_le_bytes();
    let [r0, r1] = rows.to_le_bytes();
    [c0, c1, r0, r1]
}

/// A SIZE_CONTROL payload: the grid and whether this viewer leads.
pub(super) fn size_control(payload: &[u8]) -> Option<(u16, u16, bool)> {
    let [c0, c1, r0, r1, flags] = payload.try_into().ok()?;
    Some((
        u16::from_le_bytes([c0, c1]),
        u16::from_le_bytes([r0, r1]),
        flags & LEADS != 0,
    ))
}

/// The next frame; `None` at a clean end between frames.
pub(super) async fn read_frame(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error),
    }
    let channel = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
    let len = u32::from_le_bytes([header[5], header[6], header[7], header[8]]) as usize;
    if len > MAX_PAYLOAD {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("a frame of {len} bytes, over herdr-core's {MAX_PAYLOAD}"),
        ));
    }
    let mut payload = vec![0; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(Frame {
        channel,
        kind: header[4],
        payload,
    }))
}

/// Sends `hello {framed: true}` in plain mode and reads its one-line reply. The connection speaks
/// frames from the byte after that line's newline, so `reader` must be the buffered reader the
/// frames are then read from.
pub(super) async fn hello(
    reader: &mut (impl AsyncBufRead + Unpin),
    writer: &mut OwnedWriteHalf,
) -> io::Result<Value> {
    let request = json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "hello",
        "params": {"framed": true, "generation": GENERATION},
    });
    writer.write_all(format!("{request}\n").as_bytes()).await?;
    let mut line = Vec::new();
    reader
        .take(MAX_HELLO_LINE)
        .read_until(b'\n', &mut line)
        .await?;
    if line.last() != Some(&b'\n') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "no complete answer to hello",
        ));
    }
    serde_json::from_slice(&line).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

/// The generation, then the version, then the methods and features this connector needs.
pub(super) fn check(hello: &Value) -> Result<ProviderCaps, String> {
    if let Some(error) = hello.get("error") {
        return Err(format!("herdr-core refused hello: {}", error["message"]));
    }
    let result = &hello["result"];
    let generation = result["generation"].as_u64().unwrap_or_default();
    if generation != GENERATION {
        return Err(format!(
            "herdr-core speaks protocol generation {generation}; this Broski speaks {GENERATION}"
        ));
    }
    let version = result["version"].as_str().unwrap_or_default();
    if semver(version) < MIN_VERSION {
        let (major, minor, patch) = MIN_VERSION;
        return Err(format!(
            "herdr-core {version} is older than {major}.{minor}.{patch}; update it"
        ));
    }
    if result["framed"] != true {
        return Err("herdr-core did not switch to framed mode".to_owned());
    }
    let listed = |list: &str, name: &str| {
        result[list]
            .as_array()
            .is_some_and(|names| names.iter().any(|listed| listed == name))
    };
    if let Some(missing) = REQUIRED.iter().find(|method| !listed("methods", method)) {
        return Err(format!("herdr-core {version} has no {missing}"));
    }
    Ok(ProviderCaps {
        passive_attach: true,
        size_control: listed("features", "size_control"),
        // herdr-core has no release: leading is activity, and the Mac takes the size back when
        // the person types there.
        size_release: false,
        automatic_input: listed("features", "automatic_input"),
        atomic_send: listed("methods", "terminal.send"),
        undo_close: false,
        native_upload: PUT_METHODS.iter().all(|method| listed("methods", method)),
        status: listed("features", "status"),
        groups: true,
        create: listed("methods", "terminal.run"),
        read_screen: listed("methods", "terminal.read"),
        // An attach streams what herdr-core's own emulator renders, not the program's bytes: OSC 52
        // copies and queries never reach it (checked on 0.1.23), and herdr-core tells of no copy.
        clipboard: false,
    })
}

/// A file taken in pieces as they arrive (`calls.rs`); without them the daemon keeps the file.
const PUT_METHODS: [&str; 4] = [
    "terminal.put_begin",
    "terminal.put_chunk",
    "terminal.put_finish",
    "terminal.put_abort",
];

fn semver(version: &str) -> (u64, u64, u64) {
    let mut parts = version
        .split(['.', '-', '+'])
        .map(|part| part.parse::<u64>().unwrap_or_default());
    let mut next = || parts.next().unwrap_or_default();
    (next(), next(), next())
}
