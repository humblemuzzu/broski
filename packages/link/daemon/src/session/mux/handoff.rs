//! `mux.handoff`: a conversation the bridge hosts goes on in a terminal. The bridge is asked on its
//! feed (`link_handoff`) to end its own process of the session, which it refuses while the session
//! is working, and answers how to resume it (`link_handoff_result {cwd, argv}`); the terminal then
//! opens that command where the phone asked, and the link task names it the conversation's live
//! terminal once its program runs (plan §7.1, §7.3).

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use broski_mux::{CreateRequest, MuxHub};
use broski_mux_proto::{CreateAnswer, CreateParams, ErrorKind, HandoffParams, ReplyError};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::feed;

/// The bridge ends a process within its own 8 s; the terminal opens in what is left of the
/// request's 15 s.
const BRIDGE_WAIT: Duration = Duration::from_secs(10);
/// The bridge reads no feed frame longer than this.
const MAX_FRAME_BYTES: usize = 1024;

static ASKED: AtomicU64 = AtomicU64::new(0);

#[derive(Deserialize)]
struct Resume {
    cwd: String,
    argv: Vec<String>,
}

pub(super) async fn handoff(
    feed: feed::Handle,
    hub: MuxHub,
    params: HandoffParams,
) -> Result<CreateAnswer, ReplyError> {
    if let Some(why) = params.out_of_bounds() {
        return Err(ReplyError::new(ErrorKind::Invalid, why));
    }
    let request = format!("h-{}", ASKED.fetch_add(1, Ordering::Relaxed) + 1);
    let frame = json!({
        "type": "link_handoff",
        "request": request,
        "backend": params.session.backend,
        "session": params.session.session_id,
    });
    if frame.to_string().len() > MAX_FRAME_BYTES {
        return Err(ReplyError::new(
            ErrorKind::Invalid,
            "the session id is too long",
        ));
    }
    let answer = feed.send(frame, BRIDGE_WAIT).await.ok_or_else(|| {
        ReplyError::new(
            ErrorKind::ProviderOffline,
            "the bridge did not answer; is Broski running on this Mac?",
        )
    })?;
    let resume = resumed(&answer)?;
    let create = CreateParams {
        provider: params.provider,
        cwd: Some(resume.cwd),
        argv: Some(resume.argv),
        group: None,
    };
    if let Some(why) = create.out_of_bounds() {
        return Err(ReplyError::new(
            ErrorKind::ProviderOffline,
            format!("the bridge's resume command is out of bounds: {why}"),
        ));
    }
    let request = CreateRequest {
        cwd: create.cwd.unwrap_or_default(),
        argv: create.argv,
        group: None,
    };
    let terminal = hub.create(create.provider.as_deref(), request).await?;
    Ok(CreateAnswer { terminal })
}

/// The command the bridge answered, or why it let nothing go.
fn resumed(answer: &Value) -> Result<Resume, ReplyError> {
    if answer["type"] != "link_handoff_result" {
        return Err(ReplyError::new(
            ErrorKind::ProviderOffline,
            "the bridge answered something else",
        ));
    }
    let refused = |kind, message: &str| Err(ReplyError::new(kind, message));
    match answer["error"].as_str() {
        None => Resume::deserialize(answer).map_err(|_| {
            ReplyError::new(
                ErrorKind::ProviderOffline,
                "the bridge's answer is malformed",
            )
        }),
        Some("busy") => refused(
            ErrorKind::AgentBusy,
            "the conversation is working; it can move to a terminal once it is idle",
        ),
        Some("not_found") => refused(ErrorKind::NotFound, "the bridge has no such conversation"),
        Some("unsupported") => refused(
            ErrorKind::Unsupported,
            "this conversation cannot continue in a terminal",
        ),
        Some(_) => refused(
            ErrorKind::ProviderOffline,
            "the bridge could not let the conversation go",
        ),
    }
}
