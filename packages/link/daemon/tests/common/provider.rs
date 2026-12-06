//! A terminal provider whose reports the test makes (`broski_mux::testing`), and the records it
//! reports.

use std::sync::Arc;

use broski_link_daemon::Discovery;
use broski_mux::testing::Scripted;
use broski_mux_proto::{Foreground, Status, StatusState, Terminal};

pub const PROVIDER: &str = "script";

/// The provider, and the sources a test daemon finds it through.
pub fn scripted() -> (Arc<Scripted>, Vec<Box<dyn Discovery>>) {
    let provider = Scripted::reporting_status(PROVIDER);
    let sources = vec![provider.source()];
    (provider, sources)
}

/// A terminal `native` with `pid` in front and the agent's status `state` since `at_ms`.
pub fn terminal(native: &str, pid: Option<u32>, status: Option<(StatusState, u64)>) -> Terminal {
    Terminal {
        id: native.into(),
        provider: String::new(),
        group: None,
        title: "release notes".into(),
        cwd: Some("/Users/me/src".into()),
        cols: 80,
        rows: 24,
        agent: Some("claude".into()),
        foreground: pid.map(|pid| Foreground {
            pid: Some(pid),
            name: "claude".into(),
            argv: None,
        }),
        status: status.map(|(state, at_ms)| Status {
            state,
            kind: None,
            progress: None,
            app: Some("claude".into()),
            title: None,
            msg: Some("Allow Bash?\nrm -rf build".into()),
            at_ms,
        }),
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}
