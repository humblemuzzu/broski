//! The provider's methods beside attach, each one herdr-core call.

use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use broski_mux_proto::{ErrorKind, ReplyError, SendGate};
use serde_json::{json, Map, Value};

use super::conn::Conn;
use super::rpc::CallError;
use crate::connector::{CreateRequest, SendOutcome, SendRequest, Uploaded};

/// herdr-core holds a send while the person types or leaves a draft (up to a minute). Past this,
/// it is asked to give the send up, and does unless the text is already going in.
const SEND_HOLD: Duration = Duration::from_secs(8);
/// Settling output (at most 5 s) and watching the agent start (at most 5 s) fit before it, and it
/// stays under the daemon's 15 s for the phone's request.
const SEND_DEADLINE: Duration = Duration::from_secs(14);
/// What `terminal.put` takes in one call.
const MAX_UPLOAD: usize = 8 << 20;
/// What a new terminal says it is, as the Herdr app's terminals do.
const TERMINAL_ENV: [(&str, &str); 2] = [("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];
/// `terminal.kill` waits for the program; its record may still read `live` for a moment after.
const REMOVE_TRIES: usize = 10;
const REMOVE_RETRY: Duration = Duration::from_millis(100);

/// The text pasted and Enter pressed by herdr-core, which waits for the person to stop typing and
/// refuses a blocked program. It always presses Enter, so a send without submit is unsupported.
pub(super) async fn send(
    conn: &Arc<Conn>,
    terminal: &str,
    request: SendRequest,
) -> Result<SendOutcome, ReplyError> {
    if !request.submit {
        return Ok(SendOutcome::Unsupported);
    }
    let mut params = json!({"terminal": terminal, "text": request.text});
    if request.gate == SendGate::RequireIdle {
        params["if"] = "idle".into();
    }
    let mut asked = conn.ask("terminal.send", params, None);
    let answer = match asked.answer(SEND_HOLD).await {
        Err(CallError::Timeout) => {
            asked.cancel();
            asked.answer(SEND_DEADLINE - SEND_HOLD).await
        }
        answer => answer,
    };
    match answer {
        Ok(_) => Ok(SendOutcome::Sent),
        Err(error) => match error.kind() {
            Some("cancelled") => Ok(SendOutcome::HumanTyping),
            Some("blocked") => Ok(SendOutcome::Blocked),
            Some("status_mismatch") => Ok(SendOutcome::Busy),
            _ => Err(error.reply()),
        },
    }
}

pub(super) async fn read_screen(
    conn: &Arc<Conn>,
    terminal: &str,
    lines: u32,
) -> Result<String, ReplyError> {
    let read = call(
        conn,
        "terminal.read",
        json!({"terminal": terminal, "lines": lines}),
    )
    .await?;
    Ok(read["text"].as_str().unwrap_or_default().to_owned())
}

/// herdr-core presses the program's own stop key: Esc for an agent that reports its status,
/// Ctrl+C for anything else. It is not asked to wait and see what that did.
pub(super) async fn interrupt(conn: &Arc<Conn>, terminal: &str) -> Result<(), ReplyError> {
    call(
        conn,
        "terminal.interrupt",
        json!({"terminal": terminal, "timeout": 0}),
    )
    .await?;
    Ok(())
}

/// Kept like the Herdr app keeps its terminals: a shell lost with its holder comes back. `labels`
/// place it in one of the app's spaces or tabs, where the app shows it.
pub(super) async fn create(
    conn: &Arc<Conn>,
    request: CreateRequest,
    labels: Option<Map<String, Value>>,
) -> Result<String, ReplyError> {
    let env: Map<String, Value> = TERMINAL_ENV
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).into()))
        .collect();
    let mut params = json!({"env": env, "keep": true});
    if !request.cwd.is_empty() {
        params["cwd"] = request.cwd.into();
    }
    if let Some(argv) = request.argv {
        params["argv"] = argv.into();
    }
    if let Some(labels) = labels {
        params["labels"] = labels.into();
    }
    let created = call(conn, "terminal.run", params).await?;
    created["address"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| {
            ReplyError::new(ErrorKind::ProviderOffline, "terminal.run named no terminal")
        })
}

/// Killed, then removed from herdr-core's list. herdr-core keeps nothing to undo.
pub(super) async fn close(
    conn: &Arc<Conn>,
    terminal: &str,
    undo_secs: u32,
) -> Result<(), ReplyError> {
    if undo_secs > 0 {
        return Err(unsupported("undo a close"));
    }
    let named = json!({"terminal": terminal});
    call(conn, "terminal.kill", named.clone()).await?;
    for _ in 0..REMOVE_TRIES {
        match conn.call("terminal.rm", named.clone()).await {
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == Some("live") => tokio::time::sleep(REMOVE_RETRY).await,
            Err(error) => return Err(error.reply()),
        }
    }
    Err(ReplyError::new(
        ErrorKind::Conflict,
        "the terminal was killed but has not ended",
    ))
}

/// The file lands in herdr-core's own folder for the terminal; nothing is typed.
pub(super) async fn upload(
    conn: &Arc<Conn>,
    terminal: &str,
    name: &str,
    bytes: Vec<u8>,
) -> Result<Uploaded, ReplyError> {
    if bytes.len() > MAX_UPLOAD {
        return Err(ReplyError::new(
            ErrorKind::Invalid,
            format!("herdr-core takes files of {} MiB at most", MAX_UPLOAD >> 20),
        ));
    }
    let params = json!({"terminal": terminal, "name": name, "data": STANDARD.encode(bytes)});
    let put = call(conn, "terminal.put", params).await?;
    let path = put["path"]
        .as_str()
        .ok_or_else(|| ReplyError::new(ErrorKind::ProviderOffline, "terminal.put named no path"))?;
    Ok(Uploaded {
        path: path.to_owned(),
        pasted: false,
    })
}

pub(super) fn unsupported(what: &str) -> ReplyError {
    ReplyError::new(ErrorKind::Unsupported, format!("herdr-core cannot {what}"))
}

async fn call(conn: &Arc<Conn>, method: &str, params: Value) -> Result<Value, ReplyError> {
    conn.call(method, params)
        .await
        .map_err(|error| error.reply())
}
