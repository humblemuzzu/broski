//! A file uploaded into one of the machine's terminals: `mux.upload_begin`, its bytes as
//! `UPLOAD_DATA` frames on `STREAM_MUX_DATA`, `mux.upload_finish`. One at a time per machine (the
//! machine gives up an older one when a new one begins). The frames go out paced on the link's bulk
//! tier, so an upload never fills the budget the bridge's messages share, and under the machine's
//! lock, so none reaches a link session that started over since the upload began; the machine
//! keeps no upload across one. An upload that fails, or whose caller stops waiting, is given up on
//! the machine.

use broski_mux_proto::limits::{MAX_DATA_BYTES, REQUEST_DEADLINE};
use broski_mux_proto::{Frame, Kind, UploadAnswer, UploadBeginParams, UploadParams, Uploaded};
use tokio::time::Instant;

use super::requests::MuxWaiter;
use crate::error::ClientError;
use crate::machine::state::Shared;
use crate::requests::LINK_GRACE;
use crate::wait;

/// Upload bytes the bulk tier may hold unsent before the next frame waits: a little more than
/// the link takes in one go, so the upload keeps it busy without crowding the bridge out.
const QUEUED: usize = 256 * 1024;

impl Shared {
    pub(crate) async fn mux_upload(
        &self,
        terminal: String,
        name: String,
        bytes: Vec<u8>,
    ) -> Result<Uploaded, ClientError> {
        let size = bytes.len() as u64;
        let params = UploadBeginParams {
            terminal,
            name,
            size,
        };
        if let Some(detail) = params.out_of_bounds() {
            return Err(ClientError::InvalidRequest { detail });
        }
        let _one_at_a_time = self.uploading().lock().await;
        let epoch = self.lock().mux.epoch;
        let UploadAnswer { upload } = self.mux_call("mux.upload_begin", params).await?;
        let mut open = Open {
            shared: self,
            upload,
            epoch,
            landed: false,
        };
        open.check()?;
        for chunk in bytes.chunks(MAX_DATA_BYTES) {
            open.room(QUEUED).await?;
            open.send(chunk)?;
        }
        open.room(0).await?;
        let uploaded = self
            .mux_call("mux.upload_finish", UploadParams { upload })
            .await;
        open.landed = uploaded.is_ok();
        uploaded
    }
}

/// An upload begun on the machine; dropped before it landed, it is given up there.
struct Open<'a> {
    shared: &'a Shared,
    upload: u32,
    /// `Mux.epoch` when the upload began: a later one means the machine let go of it.
    epoch: u64,
    landed: bool,
}

impl Open<'_> {
    /// The machine still holds the upload: no link session started over since it began.
    fn check(&self) -> Result<(), ClientError> {
        if self.shared.lock().mux.epoch == self.epoch {
            Ok(())
        } else {
            Err(ClientError::LinkReset)
        }
    }

    /// Waits until the bulk tier holds at most `queued` bytes the link has not taken. At 0 every
    /// frame of the upload is in the link, so `mux.upload_finish`, which goes on the interactive
    /// tier ahead of any bulk still queued, reaches the machine after the last of them.
    async fn room(&self, queued: usize) -> Result<(), ClientError> {
        let deadline = Instant::now() + REQUEST_DEADLINE + LINK_GRACE;
        let room = self.shared.session().bulk_drained(queued);
        match wait::within(self.shared.runtime(), deadline, room).await {
            None => Err(ClientError::Timeout),
            Some(Err(failure)) => Err(ClientError::NotSent { failure }),
            Some(Ok(())) => Ok(()),
        }
    }

    fn send(&self, chunk: &[u8]) -> Result<(), ClientError> {
        let state = self.shared.lock();
        if state.mux.epoch != self.epoch {
            return Err(ClientError::LinkReset);
        }
        let frame = Frame {
            channel: self.upload,
            kind: Kind::UploadData,
            payload: chunk,
        };
        self.shared
            .session()
            .send_mux_data(frame.encode())
            .map_err(|failure| ClientError::NotSent { failure })
    }
}

impl Drop for Open<'_> {
    fn drop(&mut self) {
        if self.landed {
            return;
        }
        let mut state = self.shared.lock();
        if state.mux.epoch == self.epoch {
            let params = UploadParams {
                upload: self.upload,
            };
            let _ =
                self.shared
                    .mux_send(&mut state, "mux.upload_abort", params, MuxWaiter::Ignored);
        }
    }
}

/// `path` as one shell word, for a provider that does not type the path itself (`Uploaded.pasted`
/// false): as it is when every character is plain, else in single quotes with each `'` closed,
/// escaped and opened again.
pub fn quoted_path(path: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._-+=:@,%".contains(c);
    if !path.is_empty() && path.chars().all(plain) {
        return path.to_owned();
    }
    format!("'{}'", path.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::quoted_path;

    #[test]
    fn a_path_becomes_one_shell_word() {
        assert_eq!(quoted_path("/tmp/a-b_c.png"), "/tmp/a-b_c.png");
        assert_eq!(quoted_path("/tmp/my file.png"), "'/tmp/my file.png'");
        assert_eq!(quoted_path("/tmp/it's;rm -rf"), r"'/tmp/it'\''s;rm -rf'");
        assert_eq!(quoted_path("$(x)`y`"), "'$(x)`y`'");
        assert_eq!(quoted_path(""), "''");
    }
}
