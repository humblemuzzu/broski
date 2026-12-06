//! Shared terminals on the Mac: the terminal hub the daemon runs once, the interface every
//! terminal provider implements, Broski's own terminals and the connectors to the multiplexers
//! people run. Doc: `docs/architecture/terminals.md`.

mod broski;
mod clipboard;
mod connector;
mod herdr;
mod hub;
mod process;
mod report;
mod rex;
mod ring;
mod socket;
#[cfg(feature = "test-support")]
pub mod testing;
mod tmux;
mod uploads;

use std::sync::Arc;

pub use broski::{BroskiTerminals, LoginShell};
pub use connector::{
    Always, AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, Downstream,
    Feed, ProviderEvent, SendOutcome, SendRequest, Upload, UploadRequest, Upstream, UpstreamHandle,
};
pub use herdr::{HerdrCore, HerdrSessions};
pub use hub::{
    Attachment, HubStatus, MuxHub, Next, ProviderSink, ProviderStatus, Settings, Subscription,
    TerminalChange, TerminalWatch,
};
pub use process::process_group;
pub use rex::RexDiscovery;
pub use tmux::{TmuxDiscovery, TmuxServer};
pub use uploads::UploadDir;

/// Every source of providers the machine looks at. A connector is registered by its one line here.
pub fn sources(shell: LoginShell) -> Vec<Box<dyn Discovery>> {
    vec![
        Box::new(HerdrSessions::of_user(&shell.home)),
        Box::new(RexDiscovery::from_env()),
        Box::new(TmuxDiscovery::new(shell.clone(), TmuxServer::Default)),
        Box::new(Always(Arc::new(BroskiTerminals::new(shell)))),
    ]
}
