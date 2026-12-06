//! The environment the person's login shell builds, as a terminal app's interactive login has it:
//! where they installed their tools is on its PATH, which a service start never sees. The bridge
//! asks the same way (`platform/shell-env-resolve.ts`).

use std::ffi::OsString;
use std::io;
use std::os::unix::ffi::OsStringExt;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

use super::login::LoginShell;
use super::random_hex;

const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BYTES: u64 = 1024 * 1024;
/// Brackets `env -0`'s output with a marker new each time, so whatever the profile prints around
/// it is never parsed: the bridge's prefix.
const MARKER_PREFIX: &str = "__BROSKI_SHELL_ENV_";
/// Set while the shell is asked, as the bridge sets it, so a profile can skip slow work.
const RESOLVING: &str = "BROSKI_RESOLVING_SHELL_ENV";

impl LoginShell {
    /// One interactive login shell, killed with its process group when it does not finish within
    /// 10 s, prints more than 1 MiB or cannot be read; a shell that finished leaves what its
    /// profile started in the background running.
    pub(crate) async fn environment(&self) -> io::Result<Vec<(OsString, OsString)>> {
        let marker = format!(
            "{MARKER_PREFIX}{}__",
            random_hex().map_err(io::Error::other)?
        );
        let script = format!("printf '%s' '{marker}'; env -0; printf '%s' '{marker}'");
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
        let mut out = Vec::new();
        let ran = match tokio::time::timeout(TIMEOUT, run(&mut child, &mut out)).await {
            Ok(ran) => ran,
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "the login shell did not finish in time",
            )),
        };
        if ran.is_err() {
            if let Some(group) = child.id().and_then(|pid| libc::pid_t::try_from(pid).ok()) {
                // SAFETY: killpg takes plain integers; the group is the shell's own, made at spawn.
                unsafe { libc::killpg(group, libc::SIGKILL) };
            }
            let _ = child.wait().await;
        }
        ran?;
        parse(&out, &marker).ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "no environment between markers")
        })
    }
}

/// Everything the shell prints, then its end.
async fn run(child: &mut Child, out: &mut Vec<u8>) -> io::Result<()> {
    let stdout = child.stdout.take().expect("stdout is piped");
    stdout.take(MAX_BYTES + 1).read_to_end(out).await?;
    if out.len() as u64 > MAX_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the login shell printed more than 1 MiB",
        ));
    }
    child.wait().await.map(drop)
}

/// The `NAME=value` entries between the marker and its next appearance.
fn parse(out: &[u8], marker: &str) -> Option<Vec<(OsString, OsString)>> {
    let marker = marker.as_bytes();
    let start = find(out, marker)? + marker.len();
    let end = start + find(&out[start..], marker)?;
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

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    /// A job the profile leaves running, its stdout elsewhere, its pid in `$HOME/job.pid`.
    const JOB: &str = "sleep 30 >/dev/null 2>&1 &\necho $! > \"$HOME/job.pid\"\n";

    fn with_profile(profile: &str) -> (tempfile::TempDir, LoginShell) {
        let home = tempfile::tempdir().expect("a home");
        std::fs::write(home.path().join(".profile"), profile).expect("a profile");
        let shell = LoginShell {
            program: "/bin/sh".into(),
            home: home.path().to_path_buf(),
        };
        (home, shell)
    }

    fn job(home: &Path) -> libc::pid_t {
        let pid = std::fs::read_to_string(home.join("job.pid")).expect("the job's pid");
        pid.trim().parse().expect("a pid")
    }

    fn alive(pid: libc::pid_t) -> bool {
        // SAFETY: signal 0 only asks whether the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[tokio::test]
    async fn a_shell_that_finished_leaves_its_background_jobs_running() {
        let (home, shell) = with_profile(JOB);
        let env = shell.environment().await.expect("the environment");
        assert!(env
            .iter()
            .any(|(name, value)| name == "HOME" && value == home.path()));
        let job = job(home.path());
        tokio::time::sleep(Duration::from_millis(500)).await;
        let lived = alive(job);
        // SAFETY: the job is the test's own sleep.
        unsafe { libc::kill(job, libc::SIGKILL) };
        assert!(lived, "the profile's job outlives a shell that finished");
    }

    #[tokio::test]
    async fn a_shell_that_prints_too_much_is_killed_with_its_group() {
        let (home, shell) = with_profile(&format!("{JOB}yes | head -c 2000000\n"));
        let error = shell.environment().await.expect_err("too much");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let job = job(home.path());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while alive(job) {
            assert!(tokio::time::Instant::now() < deadline, "the job was killed");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[test]
    fn only_what_lies_between_the_markers_is_read() {
        let marker = "__BROSKI_SHELL_ENV_0123456789abcdef__";
        let out = format!("welcome\n{marker}PATH=/opt/bin:/usr/bin\0MULTI=a\nb=c\0{marker}bye\n");
        let env = parse(out.as_bytes(), marker).expect("markers");
        assert_eq!(
            env,
            [
                ("PATH".into(), "/opt/bin:/usr/bin".into()),
                ("MULTI".into(), "a\nb=c".into()),
            ]
        );
        assert_eq!(parse(b"no markers at all", marker), None);
    }
}
