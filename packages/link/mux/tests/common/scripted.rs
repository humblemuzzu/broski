//! A hub over scripted providers (`broski_mux::testing`), and the records the tests give them.

use std::sync::Arc;

use broski_mux::testing::{Found, Scripted};
use broski_mux::{AttachRequest, MuxHub};
use broski_mux_proto::{AttachMode, Resize, Terminal};

use super::MemorySettings;

pub fn terminal(id: &str, title: &str) -> Terminal {
    Terminal {
        id: id.to_owned(),
        provider: String::new(),
        group: Some("g1".to_owned()),
        title: title.to_owned(),
        cwd: None,
        cols: 80,
        rows: 24,
        agent: None,
        foreground: None,
        status: None,
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}

pub async fn hub_with(providers: &[Arc<Scripted>], settings: MemorySettings) -> (MuxHub, Found) {
    let found = Found::default();
    found
        .0
        .lock()
        .expect("found")
        .extend(providers.iter().cloned());
    let hub = MuxHub::start(
        Box::new(settings),
        super::unused_uploads(),
        vec![Box::new(found.clone())],
        super::home(),
    )
    .await;
    (hub, found)
}

pub fn attach_request() -> AttachRequest {
    AttachRequest {
        mode: AttachMode::Passive,
        size: Resize {
            cols: 80,
            rows: 24,
            cell_w_px: 0,
            cell_h_px: 0,
        },
        facts: None,
    }
}
