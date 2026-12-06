use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::time::Instant;

use tokio::io::{AsyncBufReadExt, AsyncRead};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::backoff::{self, Backoff};
use crate::bridge_status::{BridgeMonitor, Supervision};
use crate::link_key::LinkKey;
use crate::stop::stopped;

const BACKOFF_MIN: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(30);
const HEALTHY: Duration = Duration::from_secs(60);
/// A restart asked for over the link is honoured at most this often: a paired phone cannot respawn
/// the bridge faster than the supervisor itself would.
const MIN_RESTART_INTERVAL: Duration = Duration::from_secs(1);
/// How long a bridge told to stop (SIGTERM) gets before it is killed. Its own teardown is bounded at
/// 5 s (`lifecycle/teardown.ts`), after which it lets agents' holders go on without it; twice that
/// leaves it room on a loaded machine and still keeps a restart short.
const STOP_GRACE: Duration = Duration::from_secs(10);

/// `--bridge-cmd <program> [args...]`: the daemon owns the bridge process.
#[derive(Clone)]
pub struct Supervisor {
    requests: mpsc::Sender<Request>,
    last_restart: Arc<Mutex<Option<Instant>>>,
}

enum Request {
    Restart,
}

enum Outcome {
    Exited(String),
    SpawnFailed(String),
    Restart,
    Stop,
}

impl Supervisor {
    /// False when another restart was accepted within `MIN_RESTART_INTERVAL`.
    pub fn restart(&self) -> bool {
        let mut last = self
            .last_restart
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if last.is_some_and(|at| at.elapsed() < MIN_RESTART_INTERVAL) {
            return false;
        }
        if self.requests.try_send(Request::Restart).is_err() {
            return false;
        }
        *last = Some(Instant::now());
        true
    }
}

pub fn spawn(
    command: Vec<String>,
    socket: PathBuf,
    key: Arc<LinkKey>,
    monitor: Arc<BridgeMonitor>,
    shutdown: watch::Receiver<bool>,
) -> Option<(Supervisor, JoinHandle<()>)> {
    let (program, args) = command.split_first()?;
    let (program, args) = (program.clone(), args.to_vec());
    let (requests, rx) = mpsc::channel(4);
    let task = tokio::spawn(run(program, args, socket, key, monitor, rx, shutdown));
    Some((
        Supervisor {
            requests,
            last_restart: Arc::new(Mutex::new(None)),
        },
        task,
    ))
}

async fn run(
    program: String,
    args: Vec<String>,
    socket: PathBuf,
    key: Arc<LinkKey>,
    monitor: Arc<BridgeMonitor>,
    mut requests: mpsc::Receiver<Request>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut backoff = Backoff::new(BACKOFF_MIN, BACKOFF_MAX);
    loop {
        if *shutdown.borrow() {
            return;
        }
        monitor.supervised(Supervision::Starting, None);
        let started = Instant::now();
        let outcome = attempt(&program, &args, &socket, &key, &mut requests, &mut shutdown).await;
        report(&outcome, &monitor);
        if let Outcome::Stop = outcome {
            return;
        }
        // A restart asked for by the phone is a run that ended early like any other: it counts
        // against the backoff, which is what keeps a phone from respawning the bridge in a loop.
        if backoff::healthy(started, HEALTHY) {
            backoff.reset();
        }
        tokio::select! {
            _ = tokio::time::sleep(backoff.next()) => {}
            _ = stopped(&mut shutdown) => return,
        }
    }
}

async fn attempt(
    program: &str,
    args: &[String],
    socket: &Path,
    key: &LinkKey,
    requests: &mut mpsc::Receiver<Request>,
    shutdown: &mut watch::Receiver<bool>,
) -> Outcome {
    match start(program, args, socket, key).await {
        Ok(mut child) => supervise(&mut child, requests, shutdown).await,
        Err(error) => Outcome::SpawnFailed(error),
    }
}

fn report(outcome: &Outcome, monitor: &Arc<BridgeMonitor>) {
    match outcome {
        Outcome::Exited(detail) => {
            warn!(detail = %detail, "bridge process ended");
            monitor.supervised(Supervision::Crashed, Some(detail.clone()));
        }
        Outcome::SpawnFailed(error) => {
            warn!(error = %error, "bridge process not started");
            monitor.supervised(Supervision::Crashed, Some(error.clone()));
        }
        Outcome::Restart | Outcome::Stop => {}
    }
}

async fn supervise(
    child: &mut Child,
    requests: &mut mpsc::Receiver<Request>,
    shutdown: &mut watch::Receiver<bool>,
) -> Outcome {
    tokio::select! {
        status = child.wait() => match status {
            Ok(status) => Outcome::Exited(format!("bridge exited with {status}")),
            Err(error) => Outcome::Exited(format!("bridge wait failed: {error}")),
        },
        request = requests.recv() => match request {
            Some(Request::Restart) => {
                stop(child, STOP_GRACE).await;
                warn!("bridge restart requested");
                Outcome::Restart
            }
            None => {
                stop(child, STOP_GRACE).await;
                Outcome::Stop
            }
        },
        _ = stopped(shutdown) => {
            stop(child, STOP_GRACE).await;
            Outcome::Stop
        }
    }
}

/// SIGTERM, so the bridge runs its teardown; SIGKILL if it is still there after `grace`.
async fn stop(child: &mut Child, grace: Duration) {
    if let Some(pid) = child.id().and_then(|pid| libc::pid_t::try_from(pid).ok()) {
        // SAFETY: `pid` is this child's, which has not been reaped: `child.wait()` has not returned.
        unsafe { libc::kill(pid, libc::SIGTERM) };
        if tokio::time::timeout(grace, child.wait()).await.is_ok() {
            return;
        }
        warn!("bridge did not stop within {grace:?} of SIGTERM; killing it");
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

async fn start(
    program: &str,
    args: &[String],
    socket: &Path,
    key: &LinkKey,
) -> Result<Child, String> {
    let mut child = bridge_command(program, args)
        .arg("--link-socket")
        .arg(socket)
        .arg("--link-key-file")
        .arg(key.path())
        .spawn()
        .map_err(|error| format!("cannot start {program}: {error}"))?;
    if let Some(stdout) = child.stdout.take() {
        forward(stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        forward(stderr);
    }
    Ok(child)
}

/// The bridge runs in a process group of its own, so no terminal's foreground group holds it (a
/// daemon started from a shell is that shell's), and its stdin is no terminal, which a background
/// group must not read. Signals reach it from the daemon alone: SIGTERM and SIGKILL by pid in
/// `stop`, SIGKILL by `kill_on_drop`. A daemon gone without either (killed outright) leaves the
/// bridge to notice its parent changed and stop itself (`serve/parent-watch.ts`), as no group
/// signal of launchd's or the shell's reaches it any more.
fn bridge_command(program: &str, args: &[String]) -> Command {
    let mut command = Command::new(program);
    command
        .args(args)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

fn forward<R: AsyncRead + Unpin + Send + 'static>(reader: R) {
    tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(reader).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            debug!(target: "broski_link::bridge_process", "{line}");
        }
    });
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    fn supervisor() -> (Supervisor, mpsc::Receiver<Request>) {
        let (requests, rx) = mpsc::channel(4);
        (
            Supervisor {
                requests,
                last_restart: Arc::new(Mutex::new(None)),
            },
            rx,
        )
    }

    /// A stand-in bridge, started as the bridge is.
    fn shell(script: &str) -> Child {
        bridge_command("/bin/sh", &["-c".to_owned(), script.to_owned()])
            .spawn()
            .expect("sh starts")
    }

    async fn stopped_status(mut child: Child, grace: Duration) -> std::process::ExitStatus {
        stop(&mut child, grace).await;
        child.wait().await.expect("the child was reaped")
    }

    #[tokio::test]
    async fn a_bridge_that_ends_on_sigterm_is_given_the_chance_to() {
        let child = shell("trap 'exit 7' TERM; while :; do sleep 0.05; done");
        tokio::time::sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        let status = stopped_status(child, Duration::from_secs(5)).await;
        assert_eq!(
            status.code(),
            Some(7),
            "the bridge ran its own exit on SIGTERM"
        );
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "it was not held to the grace"
        );
    }

    #[tokio::test]
    async fn a_bridge_that_outlives_the_grace_is_killed() {
        use std::os::unix::process::ExitStatusExt;
        let child = shell("trap '' TERM; while :; do sleep 0.05; done");
        tokio::time::sleep(Duration::from_millis(200)).await;
        let started = Instant::now();
        let status = stopped_status(child, Duration::from_millis(300)).await;
        assert_eq!(
            status.signal(),
            Some(libc::SIGKILL),
            "the bridge was killed"
        );
        assert!(
            started.elapsed() >= Duration::from_millis(300),
            "it had its grace first"
        );
    }

    #[tokio::test]
    async fn the_bridge_leads_a_process_group_of_its_own_with_no_terminal_for_stdin() {
        let mut child = shell("[ -t 0 ] && exit 3; sleep 0.3; read line; exit $?");
        let pid = libc::pid_t::try_from(child.id().expect("running")).expect("a pid");
        // SAFETY: `getpgid` and `getpgrp` only read the process table.
        let (group, ours) = unsafe { (libc::getpgid(pid), libc::getpgrp()) };
        assert_eq!(group, pid, "the bridge leads its own group");
        assert_ne!(group, ours, "and is not in the daemon's");
        let status = child.wait().await.expect("reaped");
        assert_eq!(status.code(), Some(1), "its stdin is empty, not a terminal");
    }

    #[tokio::test]
    async fn a_second_restart_inside_the_window_is_refused() {
        let (supervisor, mut rx) = supervisor();
        assert!(supervisor.restart(), "the first restart is accepted");
        assert!(
            rx.recv().await.is_some(),
            "the supervisor was asked to restart"
        );
        assert!(
            !supervisor.restart(),
            "a second restart inside the window is refused"
        );

        tokio::time::sleep(MIN_RESTART_INTERVAL + Duration::from_millis(20)).await;
        assert!(
            supervisor.restart(),
            "the window passing lets a restart through again"
        );
    }
}
