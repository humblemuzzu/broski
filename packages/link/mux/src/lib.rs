//! Shared terminals on the Mac: the terminal hub the daemon runs once, the interface every
//! terminal provider implements, Broski's own terminals and tmux. Doc:
//! `docs/architecture/terminals.md`.

mod broski;
mod connector;
mod hub;
mod reporter;
mod tmux;

use std::sync::Arc;

pub use broski::{BroskiTerminals, LoginShell};
pub use connector::{
    Always, AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, Downstream,
    Feed, ProviderEvent, SendOutcome, SendRequest, Uploaded, Upstream, UpstreamHandle,
};
pub use hub::{
    Attachment, HubStatus, MuxHub, Next, ProviderSink, ProviderStatus, Settings, Subscription,
};
pub use tmux::TmuxServer;

/// Every source of providers the machine looks at. A connector is registered by its one line here.
pub fn sources(shell: LoginShell, tmux: TmuxServer) -> Vec<Box<dyn Discovery>> {
    vec![
        Box::new(Always(Arc::new(BroskiTerminals::new(shell.clone())))),
        Box::new(tmux::TmuxSource::new(shell, tmux)),
    ]
}
