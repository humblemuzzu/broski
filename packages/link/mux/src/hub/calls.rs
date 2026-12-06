//! The calls a phone makes on one terminal, each routed to the provider its id names.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use broski_mux_proto::{ErrorKind, ReplyError};

use super::{Attachment, Counted, MuxHub};
use crate::connector::{AttachRequest, CreateRequest, SendOutcome, SendRequest};

impl MuxHub {
    pub async fn attach(
        &self,
        terminal: &str,
        request: AttachRequest,
    ) -> Result<Attachment, ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        let attached = connector.attach(&native, request).await?;
        self.inner.channels.fetch_add(1, Ordering::Relaxed);
        Ok(Attachment {
            attached,
            _counted: Counted(Arc::clone(&self.inner.channels)),
        })
    }

    /// An empty text is refused for every provider: Enter alone is a keystroke, which an attached
    /// channel types.
    pub async fn send(
        &self,
        terminal: &str,
        request: SendRequest,
    ) -> Result<SendOutcome, ReplyError> {
        if request.text.is_empty() {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                "there is no text to send",
            ));
        }
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.send(&native, request).await
    }

    pub async fn interrupt(&self, terminal: &str) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.interrupt(&native).await
    }

    pub async fn read_screen(&self, terminal: &str, lines: u32) -> Result<String, ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.read_screen(&native, lines).await
    }

    /// The new terminal's id. A group is named in the hub's ids and handed to its provider in
    /// that provider's own. A `cwd` that is not an absolute path to a folder (none at all, a
    /// relative one, one that is gone) starts the terminal in the person's home, whatever the
    /// provider would do with it.
    pub async fn create(
        &self,
        provider: Option<&str>,
        mut request: CreateRequest,
    ) -> Result<String, ReplyError> {
        let (connector, group) = self
            .inner
            .lock()
            .creator(provider, request.group.as_deref())?;
        request.group = group;
        let cwd = Path::new(&request.cwd);
        if !(cwd.is_absolute() && cwd.is_dir()) {
            request.cwd = self.inner.home.to_string_lossy().into_owned();
        }
        let native = connector.create(request).await?;
        Ok(format!("{}/{native}", connector.id()))
    }

    pub async fn close(&self, terminal: &str, undo_secs: u32) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.close(&native, undo_secs).await
    }

    pub async fn undo_close(&self, terminal: &str) -> Result<(), ReplyError> {
        let (connector, native) = self.inner.lock().route(terminal)?;
        connector.undo_close(&native).await
    }
}
