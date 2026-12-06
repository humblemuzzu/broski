//! The screens' subscriptions on one machine. Each is pulled by one loop at a time and stopped by its
//! `detach` or `stop`, which makes a pull in progress return `None`; releasing the object stops it
//! too, once no pull holds it.

use std::sync::Arc;

use broski_client as client;
use broski_client::{ClientError, SessionListUpdate, SessionUpdate};
use broski_contract::{SessionCapabilities, SessionRef, SessionSnapshot};

/// A chat screen's session: the snapshot first, then change records to apply in order.
#[derive(uniffi::Object)]
pub struct SessionView(pub(crate) Arc<client::SessionView>);

#[uniffi::export]
impl SessionView {
    /// The next update; `None` after `Ended` or once detached.
    pub async fn next_update(&self) -> Option<SessionUpdate> {
        self.0.next_update().await
    }

    /// The live state now, once the session has been attached.
    pub fn snapshot(&self) -> Option<SessionSnapshot> {
        self.0.snapshot()
    }

    /// The session viewed now, which a replacement changes.
    pub fn session(&self) -> Option<SessionRef> {
        self.0.session()
    }

    pub fn capabilities(&self) -> Option<SessionCapabilities> {
        self.0.capabilities()
    }

    /// Stops the view; the last view of a session detaches it on the bridge.
    pub fn detach(&self) {
        self.0.close();
    }
}

/// One screen's list of sessions, page by page, kept current by the bridge's catalog.
#[derive(uniffi::Object)]
pub struct SessionList(pub(crate) Arc<client::SessionList>);

#[uniffi::export]
impl SessionList {
    pub fn rows(&self) -> SessionListUpdate {
        self.0.rows()
    }

    /// The rows each time they change; `None` once stopped or the machine ended.
    pub async fn next_change(&self) -> Option<SessionListUpdate> {
        self.0.next_change().await
    }

    /// The next page; nothing when one is on its way or there is no more.
    pub async fn load_more(&self) -> Result<(), ClientError> {
        self.0.load_more().await
    }

    /// The first page again, in place of every row.
    pub async fn refresh(&self) -> Result<(), ClientError> {
        self.0.refresh().await
    }

    pub fn stop(&self) {
        self.0.close();
    }
}
