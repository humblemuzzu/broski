//! Shared terminals on the Mac: the terminal hub the daemon runs once, the interface every
//! terminal provider implements, and its connectors: Broski's own terminals and herdr-core. Doc:
//! `docs/architecture/terminals.md`.

mod broski;
mod connector;
mod herdr;
mod hub;
mod socket;

use std::sync::Arc;

pub use broski::{BroskiTerminals, LoginShell};
pub use connector::{
    Always, AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, Downstream,
    Feed, ProviderEvent, SendOutcome, SendRequest, Uploaded, Upstream, UpstreamHandle,
};
pub use herdr::{HerdrCore, HerdrSessions};
pub use hub::{
    Attachment, HubStatus, MuxHub, Next, ProviderSink, ProviderStatus, Settings, Subscription,
};

/// Every source of providers the machine looks at. A connector is registered by its one line here.
pub fn sources(shell: LoginShell) -> Vec<Box<dyn Discovery>> {
    vec![
        Box::new(HerdrSessions::of_user(&shell.home)),
        Box::new(Always(Arc::new(BroskiTerminals::new(shell)))),
    ]
}
