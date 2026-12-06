//! `terminal.attach` for one Broski channel, on the provider's one connection. Active joins as the
//! viewer that leads; passive joins `resumed` (it leads only once it types, resizes, focuses or
//! claims) and at the grid the terminal already has, so joining never resizes it, even when no other
//! screen shows it and herdr-core gives the size to the only typing viewer there is; observe never
//! types or sizes.

use std::sync::Arc;

use broski_mux_proto::{AttachMode, ReplyError};
use serde_json::{json, Map, Value};

use super::conn::{Route, CALL_DEADLINE};
use super::stream::{grid_of, Stream, StreamFeed, StreamInput};
use super::Live;
use crate::connector::{AttachRequest, Attached};

/// Lines of scrollback herdr-core paints above the screen on attach.
const HISTORY_LINES: u32 = 1000;
/// What herdr-core's `Display` reads from the phone's facts; the grid in them is not for attach.
const DISPLAY_FACTS: [&str; 4] = ["fg", "bg", "cursor", "cell"];

/// `host`: the terminal's grid as last reported, which a passive attach joins at.
pub(super) async fn open(
    live: &Live,
    terminal: &str,
    request: &AttachRequest,
    host: Option<(u16, u16)>,
) -> Result<Attached, ReplyError> {
    let phone = (request.size.cols, request.size.rows);
    let (cols, rows) = match request.mode {
        AttachMode::Passive => host.unwrap_or(phone),
        AttachMode::Active | AttachMode::Observe => phone,
    };
    let mut params = json!({
        "terminal": terminal,
        "cols": cols,
        "rows": rows,
        "history": HISTORY_LINES,
        "display": display(request),
        "observe": request.mode == AttachMode::Observe,
        "resumed": request.mode == AttachMode::Passive,
    });
    if live.caps.size_control {
        params["size_control"] = true.into();
    }
    let stream = Arc::new(Stream::new(
        terminal,
        request.mode,
        phone,
        live.caps.automatic_input,
    ));
    let route = Route::Stream(Arc::clone(&stream));
    let mut asked = live.conn.ask("terminal.attach", params, Some(route));
    let result = asked
        .answer(CALL_DEADLINE)
        .await
        .map_err(|error| error.reply())?;
    let (cols, rows) = grid_of(&result["terminal"]);
    Ok(Attached {
        cols,
        rows,
        leads: request.mode == AttachMode::Active,
        feed: Box::new(StreamFeed {
            stream: Arc::clone(&stream),
            conn: Arc::clone(&live.conn),
        }),
        input: Box::new(StreamInput {
            stream,
            conn: Arc::clone(&live.conn),
        }),
    })
}

/// The phone's colors and cell size, which herdr-core answers the program's display queries with.
fn display(request: &AttachRequest) -> Value {
    let facts = request
        .facts
        .as_deref()
        .and_then(|facts| serde_json::from_slice::<Map<String, Value>>(facts).ok())
        .unwrap_or_default();
    let mut display: Map<String, Value> = facts
        .into_iter()
        .filter(|(key, _)| DISPLAY_FACTS.contains(&key.as_str()))
        .collect();
    let (width, height) = (request.size.cell_w_px, request.size.cell_h_px);
    if !display.contains_key("cell") && width > 0 && height > 0 {
        display.insert("cell".to_owned(), json!([width, height]));
    }
    Value::Object(display)
}
