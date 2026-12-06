//! Files the daemon keeps for a terminal whose provider takes no uploads itself (tmux, Broski
//! terminals): `<folder>/<uuid>-<name>`, written as `.part` and renamed once whole, `0600` in a
//! `0700` folder only the daemon writes, and removed a day after they were last written.

use std::io;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use broski_mux_proto::{ErrorKind, ReplyError, Uploaded};
use tokio::io::AsyncWriteExt;
use tracing::debug;

use super::name::sanitized;
use super::uuid;
use crate::connector::{BoxFuture, Upload};

/// A file older than this is gone: the program it was for has read it, or never will.
pub(crate) const KEPT_FOR: Duration = Duration::from_secs(24 * 60 * 60);
const PART: &str = ".part";

/// The daemon's folder of uploaded files (`<daemon home>/uploads`); made when the first file
/// arrives.
#[derive(Clone, Debug)]
pub struct UploadDir {
    dir: PathBuf,
}

impl UploadDir {
    pub fn new(dir: impl Into<PathBuf>) -> UploadDir {
        UploadDir { dir: dir.into() }
    }

    pub(crate) async fn begin(&self, name: &str) -> Result<Box<dyn Upload>, ReplyError> {
        let kept = format!("{}-{}", uuid()?, sanitized(name));
        let path = self.dir.join(&kept);
        let part = self.dir.join(format!("{kept}{PART}"));
        let file = create(&self.dir, &part).map_err(|error| {
            ReplyError::new(
                ErrorKind::ProviderOffline,
                format!("the file could not be kept: {error}"),
            )
        })?;
        Ok(Box::new(FileUpload {
            file: tokio::fs::File::from_std(file),
            part,
            path,
            whole: false,
        }))
    }

    /// Removes every file written longer ago than `KEPT_FOR`, a part of one included.
    pub(crate) async fn sweep(&self) {
        let Ok(mut entries) = tokio::fs::read_dir(&self.dir).await else {
            return;
        };
        let now = SystemTime::now();
        while let Ok(Some(entry)) = entries.next_entry().await {
            let old = entry
                .metadata()
                .await
                .and_then(|meta| meta.modified())
                .is_ok_and(|at| now.duration_since(at).unwrap_or_default() > KEPT_FOR);
            if old {
                if let Err(error) = tokio::fs::remove_file(entry.path()).await {
                    debug!(%error, "an old upload was not removed");
                }
            }
        }
    }
}

/// The folder as only this user may enter it, and the file as only it may read, made new.
fn create(dir: &Path, part: &Path) -> io::Result<std::fs::File> {
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(part)
}

struct FileUpload {
    file: tokio::fs::File,
    part: PathBuf,
    path: PathBuf,
    whole: bool,
}

impl Upload for FileUpload {
    fn write<'a>(&'a mut self, bytes: &'a [u8]) -> BoxFuture<'a, Result<(), ReplyError>> {
        Box::pin(async move { self.file.write_all(bytes).await.map_err(failed) })
    }

    fn finish(mut self: Box<Self>) -> BoxFuture<'static, Result<Uploaded, ReplyError>> {
        Box::pin(async move {
            self.file.sync_all().await.map_err(failed)?;
            tokio::fs::rename(&self.part, &self.path)
                .await
                .map_err(failed)?;
            self.whole = true;
            Ok(Uploaded {
                path: self.path.to_string_lossy().into_owned(),
                pasted: false,
            })
        })
    }
}

impl Drop for FileUpload {
    fn drop(&mut self) {
        if !self.whole {
            let _ = std::fs::remove_file(&self.part);
        }
    }
}

fn failed(error: io::Error) -> ReplyError {
    ReplyError::new(
        ErrorKind::ProviderOffline,
        format!("the file could not be written: {error}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn files_older_than_a_day_go_and_newer_ones_stay() {
        let folder = tempfile::tempdir().expect("folder");
        let uploads = UploadDir::new(folder.path());
        let old = folder.path().join("old");
        let part = folder.path().join("old.part");
        let new = folder.path().join("new");
        let a_day_ago = SystemTime::now() - KEPT_FOR - Duration::from_secs(60);
        for (path, at) in [
            (&old, a_day_ago),
            (&part, a_day_ago),
            (&new, SystemTime::now()),
        ] {
            let file = std::fs::File::create(path).expect("made");
            file.set_modified(at).expect("dated");
        }
        uploads.sweep().await;
        assert!(!old.exists() && !part.exists());
        assert!(new.exists());
    }
}
