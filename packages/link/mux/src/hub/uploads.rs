//! A file the phone uploads into a terminal goes to the terminal's provider when its caps say
//! `native_upload` (herdr-core's chunked put, Rex's upload stream), else into the daemon's own
//! folder (`UploadDir`), whose path the phone may then type. The caller writes exactly the size it
//! declared; a provider holds it to that.

use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::limits::MAX_UPLOAD_BYTES;
use broski_mux_proto::{ErrorKind, ReplyError};

use super::state::State;
use super::MuxHub;
use crate::connector::{Connector, Upload, UploadRequest};

/// How often files kept longer than a day are looked for.
const SWEEP_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Where an upload into a terminal goes.
enum Taker {
    Provider(Arc<dyn Connector>, String),
    Folder,
}

impl MuxHub {
    pub async fn upload(
        &self,
        terminal: &str,
        request: UploadRequest,
    ) -> Result<Box<dyn Upload>, ReplyError> {
        if request.size > MAX_UPLOAD_BYTES {
            return Err(ReplyError::new(
                ErrorKind::Invalid,
                format!("a file is at most {} MiB", MAX_UPLOAD_BYTES >> 20),
            ));
        }
        let taker = self.inner.lock().upload_taker(terminal)?;
        match taker {
            Taker::Provider(connector, native) => connector.upload(&native, request).await,
            Taker::Folder => self.inner.uploads.begin(&request.name).await,
        }
    }

    pub(super) async fn sweep_uploads_forever(&self) {
        let mut tick = tokio::time::interval(SWEEP_INTERVAL);
        loop {
            tick.tick().await;
            self.inner.uploads.sweep().await;
        }
    }
}

impl State {
    /// The provider of a terminal the state holds, when it takes uploads itself.
    fn upload_taker(&self, terminal: &str) -> Result<Taker, ReplyError> {
        let (connector, native) = self.route(terminal)?;
        if !self.has_terminal(terminal) {
            return Err(ReplyError::new(
                ErrorKind::NotFound,
                format!("no terminal {terminal}"),
            ));
        }
        let provider = terminal
            .split_once('/')
            .map_or(terminal, |(provider, _)| provider);
        let native_upload = self
            .entry(provider)
            .is_some_and(|entry| entry.provider.caps.native_upload);
        Ok(if native_upload {
            Taker::Provider(connector, native)
        } else {
            Taker::Folder
        })
    }
}
