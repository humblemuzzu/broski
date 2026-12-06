//! The environment the person's login shell builds, as a terminal app's interactive login has it:
//! where they installed their tools is on its PATH, which a service start never sees. The bridge
//! asks the same way (`platform/shell-env-resolve.ts`).

use std::ffi::OsString;
use std::io;
use std::os::unix::ffi::OsStringExt;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::Command;

use super::login::LoginShell;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BYTES: u64 = 1024 * 1024;
/// Brackets `env -0`'s output, so whatever the profile prints around it is never parsed.
const MARKER: &str = "__BROSKI_LOGIN_ENV__";
/// Set while the shell is asked, as the bridge sets it, so a profile can skip slow work.
const RESOLVING: &str = "BROSKI_RESOLVING_SHELL_ENV";

impl LoginShell {
    /// One interactive login shell, killed with its process group when it does not finish within
    /// 10 s or prints more than 1 MiB.
    pub(crate) async fn environment(&self) -> io::Result<Vec<(OsString, OsString)>> {
        let script = format!("printf '%s' '{MARKER}'; env -0; printf '%s' '{MARKER}'");
        let mut child = Command::new(&self.program)
            .args(["-i", "-l", "-c", &script])
            .env_clear()
            .envs(self.env())
            .env(RESOLVING, "1")
            .current_dir(&self.home)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let group = child.id();
        let mut out = Vec::new();
        let mut stdout = child
            .stdout
            .take()
            .expect("stdout is piped")
            .take(MAX_BYTES);
        let read = stdout.read_to_end(&mut out);
        let finished = tokio::time::timeout(TIMEOUT, read).await;
        if let Some(group) = group.and_then(|pid| libc::pid_t::try_from(pid).ok()) {
            // SAFETY: killpg takes plain integers; the group is the shell's own, made at spawn.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
        let _ = child.wait().await;
        match finished {
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "the login shell did not finish in time",
            )),
            Ok(Err(error)) => Err(error),
            Ok(Ok(_)) => parse(&out).ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "no environment between markers")
            }),
        }
    }
}

/// The `NAME=value` entries between the first marker and the last.
fn parse(out: &[u8]) -> Option<Vec<(OsString, OsString)>> {
    let marker = MARKER.as_bytes();
    let start = find(out, marker)? + marker.len();
    let end = start + rfind(&out[start..], marker)?;
    let entries = out[start..end]
        .split(|&byte| byte == 0)
        .filter_map(|entry| {
            let equals = entry.iter().position(|&byte| byte == b'=')?;
            (equals > 0).then(|| {
                (
                    OsString::from_vec(entry[..equals].to_vec()),
                    OsString::from_vec(entry[equals + 1..].to_vec()),
                )
            })
        })
        .collect();
    Some(entries)
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn rfind(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).rposition(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_lies_between_the_markers_is_read() {
        let out = format!("welcome\n{MARKER}PATH=/opt/bin:/usr/bin\0MULTI=a\nb=c\0{MARKER}bye\n");
        let env = parse(out.as_bytes()).expect("markers");
        assert_eq!(
            env,
            [
                ("PATH".into(), "/opt/bin:/usr/bin".into()),
                ("MULTI".into(), "a\nb=c".into()),
            ]
        );
        assert_eq!(parse(b"no markers at all"), None);
    }
}
