//! Shared terminals on the Mac: the terminal hub the daemon runs once, the interface every
//! terminal provider implements, and Broski's own terminals. Doc: `docs/architecture/terminals.md`.

mod broski;
mod connector;
mod hub;

use std::sync::Arc;

pub use broski::{BroskiTerminals, LoginShell};
pub use connector::{
    Always, AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, Downstream,
    Feed, ProviderEvent, SendOutcome, SendRequest, Uploaded, Upstream, UpstreamHandle,
};
pub use hub::{
    Attachment, HubStatus, MuxHub, Next, ProviderSink, ProviderStatus, Settings, Subscription,
};

/// Every source of providers the machine looks at. A connector is registered by its one line here.
pub fn sources(shell: LoginShell) -> Vec<Box<dyn Discovery>> {
    vec![Box::new(Always(Arc::new(BroskiTerminals::new(shell))))]
}
