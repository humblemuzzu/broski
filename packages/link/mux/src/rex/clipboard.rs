//! What a terminal block's programs copy, as Rex tells it: `clipboard_written` for a program's OSC
//! 52 copy, `selection_copied` for text the person selected in the terminal. Rex leaves the text out
//! of an event too large to carry it; such a copy is read whole (`clipboard_read`, `blob_read`) when
//! it is within `MAX_CLIPBOARD_BYTES`, else not offered. The OSC 52 bytes themselves are taken out
//! of the block's stream (`tap.rs`), so a copy is told once.

use std::sync::Arc;

use broski_mux_proto::limits::MAX_CLIPBOARD_BYTES;
use serde::Deserialize;
use serde_json::{json, Value};
use tracing::debug;

use super::rpc::BlockAt;
use super::Shared;
use crate::connector::ProviderEvent;

/// What one read of a stored copy answers.
#[derive(Deserialize)]
struct Page {
    data: String,
    total: u64,
    eof: bool,
}

/// The block method that reads what the event named, for the events that tell of a copy.
pub(super) fn reader(event: &str) -> Option<&'static str> {
    match event {
        "clipboard_written" => Some("clipboard_read"),
        "selection_copied" => Some("blob_read"),
        _ => None,
    }
}

pub(super) fn copied(shared: &Arc<Shared>, block: &str, method: &'static str, payload: &Value) {
    if let Some(text) = payload["text"].as_str() {
        offer(shared, block, text.to_owned());
        return;
    }
    let (Some(id), Ok(at)) = (payload["id"].as_u64(), shared.at(block)) else {
        return;
    };
    if payload["bytes"]
        .as_u64()
        .is_some_and(|bytes| bytes == 0 || bytes > MAX_CLIPBOARD_BYTES as u64)
    {
        return;
    }
    let shared = Arc::clone(shared);
    tokio::spawn(async move {
        if let Some(text) = read(&shared, &at, method, id).await {
            offer(&shared, &at.block, text);
        }
    });
}

fn offer(shared: &Shared, block: &str, text: String) {
    if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
        return;
    }
    shared.report.emit(ProviderEvent::Clipboard {
        terminal: block.to_owned(),
        text,
    });
}

/// The whole copy, read a page at a time; `None` past `MAX_CLIPBOARD_BYTES` or once Rex no
/// longer has it.
async fn read(shared: &Shared, at: &BlockAt, method: &str, id: u64) -> Option<String> {
    let mut text = String::new();
    loop {
        let args = json!({"id": id, "offset": text.len(), "max_bytes": MAX_CLIPBOARD_BYTES});
        let page = shared.rpc.terminal::<Page>(at, method, args).await;
        let (_, page) = page
            .inspect_err(|error| debug!(message = error.message, "a Rex copy was not read"))
            .ok()?;
        if page.total > MAX_CLIPBOARD_BYTES as u64 {
            return None;
        }
        text.push_str(&page.data);
        if page.eof {
            return Some(text);
        }
        if page.data.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
            return None;
        }
    }
}
