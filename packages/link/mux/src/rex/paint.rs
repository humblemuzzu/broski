//! A terminal's screen as Rex renders it with `com.superlogical.terminal.format`: escape sequences
//! that redraw it (the repaint a phone gets in place of Rex's private snapshot) or plain text.
//! A result larger than one reply is read in pages with `blob_read`.

use broski_mux_proto::ReplyError;
use serde::Deserialize;
use serde_json::{json, Value};

use super::rpc::{BlockAt, Rpc};

/// One reply's share of a result, under Rex's 1 MiB message bound.
const PAGE: u64 = 512 * 1024;
/// A repaint's bound: past it the oldest scrollback is left out.
const PAINT_MAX: u64 = 2 * 1024 * 1024;
/// What `read_screen` reads at most, its last lines kept.
const TEXT_MAX: u64 = 256 * 1024;
/// Everything a phone's emulator needs to continue from the paint: modes, cursor, charsets and the
/// rest. Not the palette: the phone keeps its own colors, as it skips Rex's theme records.
const VT_EXTRAS: [&str; 11] = [
    "extra_charsets",
    "extra_cursor",
    "extra_hyperlink",
    "extra_keyboard",
    "extra_kitty_keyboard",
    "extra_modes",
    "extra_protection",
    "extra_pwd",
    "extra_scrolling_region",
    "extra_style",
    "extra_tabstops",
];

#[derive(Deserialize)]
struct Formatted {
    content: String,
    id: Option<u64>,
    total: Option<u64>,
}

#[derive(Deserialize)]
struct Blob {
    data: String,
    eof: bool,
}

/// Screen and scrollback as escape sequences, ending with the cursor where it is.
pub(super) async fn vt(rpc: &Rpc, at: &BlockAt) -> Result<Vec<u8>, ReplyError> {
    let mut args = json!({"format": "vt"});
    for extra in VT_EXTRAS {
        args[extra] = Value::Bool(true);
    }
    Ok(read(rpc, at, args, PAINT_MAX, "\r\n").await?.into_bytes())
}

/// The last `lines` lines of screen and scrollback, each line as the program wrote it, however the
/// terminal wrapped it.
pub(super) async fn text(rpc: &Rpc, at: &BlockAt, lines: u32) -> Result<String, ReplyError> {
    let args = json!({"format": "text", "trim": true, "unwrap": true});
    last_lines(rpc, at, args, lines).await
}

/// The screen alone: Rex renders the scrollback with it, so its last `rows` rows, as wrapped.
pub(super) async fn screen(rpc: &Rpc, at: &BlockAt, rows: u16) -> Result<String, ReplyError> {
    let args = json!({"format": "text", "trim": true});
    last_lines(rpc, at, args, rows.into()).await
}

async fn last_lines(
    rpc: &Rpc,
    at: &BlockAt,
    args: Value,
    lines: u32,
) -> Result<String, ReplyError> {
    let content = read(rpc, at, args, TEXT_MAX, "\n").await?;
    let all: Vec<&str> = content.lines().collect();
    let keep = usize::try_from(lines).unwrap_or(usize::MAX).min(all.len());
    Ok(all[all.len() - keep..].join("\n"))
}

/// The whole result when it fits `cap`, else its end from the first whole line on.
async fn read(
    rpc: &Rpc,
    at: &BlockAt,
    mut args: Value,
    cap: u64,
    line_break: &str,
) -> Result<String, ReplyError> {
    args["max_bytes"] = PAGE.into();
    let (_, first): (u64, Formatted) = rpc.terminal(at, "format", args).await?;
    let Some(id) = first.id else {
        return Ok(first.content);
    };
    let cut = first.total.is_some_and(|total| total > cap);
    let (mut content, mut offset) = match first.total {
        Some(total) if cut => (String::new(), total - cap),
        _ => {
            let read = first.content.len() as u64;
            (first.content, read)
        }
    };
    loop {
        let args = json!({"id": id, "offset": offset, "max_bytes": PAGE});
        let (_, page): (u64, Blob) = rpc.terminal(at, "blob_read", args).await?;
        offset += page.data.len() as u64;
        content.push_str(&page.data);
        if page.eof || page.data.is_empty() || content.len() as u64 > cap {
            break;
        }
    }
    if cut {
        if let Some(at) = content.find(line_break) {
            content.drain(..at + line_break.len());
        }
    }
    Ok(content)
}
