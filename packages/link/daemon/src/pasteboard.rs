//! The Mac's pasteboard, written with text the person sent from the phone (`mux.clipboard_set`).
//! Nothing here reads it: the daemon never learns what the Mac's clipboard holds.

use std::process::Stdio;
use std::time::Duration;

use broski_mux::BoxFuture;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// `pbcopy` takes a few milliseconds; one that hangs is killed.
const PBCOPY_TIMEOUT: Duration = Duration::from_secs(2);
const PBCOPY: &str = "/usr/bin/pbcopy";

/// Where `mux.clipboard_set` puts its text. A test passes its own, so no test ever writes the
/// person's pasteboard.
pub trait Pasteboard: Send + Sync {
    /// Why it failed, in words for the phone.
    fn write(&self, text: String) -> BoxFuture<'static, Result<(), String>>;
}

/// `/usr/bin/pbcopy`, run with the text on its stdin. The daemon is a LaunchAgent in the person's
/// GUI session, which is what gives `pbcopy` the person's pasteboard.
pub struct Pbcopy;

impl Pasteboard for Pbcopy {
    fn write(&self, text: String) -> BoxFuture<'static, Result<(), String>> {
        Box::pin(async move {
            tokio::time::timeout(PBCOPY_TIMEOUT, pbcopy(text))
                .await
                .map_err(|_| "pbcopy did not finish in time".to_owned())?
        })
    }
}

/// Its environment is only the locale that makes it read UTF-8; dropped on a timeout, the child is
/// killed.
async fn pbcopy(text: String) -> Result<(), String> {
    let mut child = Command::new(PBCOPY)
        .env_clear()
        .env("LANG", "en_US.UTF-8")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| format!("pbcopy did not start: {error}"))?;
    let mut stdin = child.stdin.take().ok_or("pbcopy has no stdin")?;
    stdin
        .write_all(text.as_bytes())
        .await
        .map_err(|error| format!("pbcopy did not take the text: {error}"))?;
    drop(stdin);
    let status = child
        .wait()
        .await
        .map_err(|error| format!("pbcopy was lost: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("pbcopy failed ({status})"))
    }
}
