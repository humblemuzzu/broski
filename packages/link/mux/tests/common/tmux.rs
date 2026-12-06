//! A throwaway tmux server on a private socket, killed when the test ends however it ends: no
//! test ever reaches the person's own server. Its shells are `/bin/sh` with a temp HOME.

use std::future::poll_fn;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use broski_mux::{
    Attached, BoxFuture, Connector, Discovery, Downstream, LoginShell, MuxHub, TmuxDiscovery,
    TmuxServer, UploadDir,
};
use broski_mux_proto::{FullState, ProviderState, SizeControl};
use tempfile::TempDir;
use tokio::time::{timeout, Instant};

use super::{MemorySettings, WAIT};

pub const PROVIDER: &str = "tmux:default";

pub struct Tmux {
    dir: TempDir,
}

impl Tmux {
    /// One detached session `test`, 120x40.
    pub fn start() -> Tmux {
        let dir = tempfile::tempdir().expect("a temp dir");
        std::fs::create_dir(dir.path().join("home")).expect("a home");
        let tmux = Tmux { dir };
        tmux.run(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            "test",
            "-x",
            "120",
            "-y",
            "40",
        ]);
        tmux.run(&["set-option", "-g", "default-shell", "/bin/sh"]);
        tmux
    }

    pub fn socket(&self) -> PathBuf {
        self.dir.path().join("sock")
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    fn command(&self) -> Command {
        let mut command = Command::new("tmux");
        command
            .arg("-S")
            .arg(self.socket())
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", self.dir.path().join("home"))
            .env("SHELL", "/bin/sh")
            .env("TERM", "xterm-256color")
            .env("LANG", "en_US.UTF-8");
        command
    }

    /// What the command printed, trimmed; it must succeed.
    pub fn run(&self, args: &[&str]) -> String {
        let output = self.command().args(args).output().expect("tmux runs");
        assert!(
            output.status.success(),
            "tmux {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    /// A format of a target, as `display-message -p` prints it.
    pub fn show(&self, target: &str, format: &str) -> String {
        self.run(&["display-message", "-p", "-t", target, format])
    }

    /// Types `line` and Enter into `target`, as someone at the Mac would.
    pub fn type_line(&self, target: &str, line: &str) {
        self.run(&["send-keys", "-t", target, "-l", line]);
        self.run(&["send-keys", "-t", target, "Enter"]);
    }

    pub fn clients(&self) -> usize {
        self.run(&["list-clients", "-F", "#{client_name}"])
            .lines()
            .count()
    }

    /// Another screen on the session: a control client that reads everything and sizes itself.
    pub fn screen(&self, cols: u16, rows: u16) -> Screen {
        let mut child = self
            .command()
            .args(["-C", "attach-session", "-t", "test"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("a control client");
        let mut stdout = child.stdout.take().expect("piped");
        std::thread::spawn(move || std::io::copy(&mut stdout, &mut std::io::sink()));
        let screen = Screen(child);
        screen.send(&format!("refresh-client -C {cols}x{rows}"));
        screen
    }

    /// A hub sharing this server alone, once tmux is found (the login shell is asked first).
    pub async fn hub(&self) -> MuxHub {
        self.hub_and_connector().await.0
    }

    /// As `hub`, with the connector the hub shares the server through, for calls the hub itself
    /// would refuse before they reach a connector.
    pub async fn hub_and_connector(&self) -> (MuxHub, Arc<dyn Connector>) {
        let shell = LoginShell {
            program: PathBuf::from("/bin/sh"),
            home: self.dir.path().join("home"),
        };
        let tmux = Arc::new(TmuxDiscovery::new(shell, TmuxServer::Socket(self.socket())));
        let sources: Vec<Box<dyn Discovery>> = vec![Box::new(Shared(Arc::clone(&tmux)))];
        let hub = MuxHub::start(
            Box::new(MemorySettings::default()),
            UploadDir::new(self.dir.path().join("uploads")),
            sources,
            super::home(),
        )
        .await;
        let deadline = Instant::now() + WAIT;
        loop {
            let connected = hub.providers().iter().any(|provider| {
                provider.id == PROVIDER && provider.state == ProviderState::Connected
            });
            if connected {
                let connector = tmux.discover().await.pop().expect("the hub's connector");
                return (hub, connector);
            }
            assert!(Instant::now() < deadline, "tmux was never found");
            tokio::time::sleep(Duration::from_millis(50)).await;
            hub.rescan().await;
        }
    }
}

/// A source the test keeps a handle on: it finds the same connector the hub was given.
struct Shared(Arc<TmuxDiscovery>);

impl Discovery for Shared {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        self.0.discover()
    }
}

impl Drop for Tmux {
    fn drop(&mut self) {
        let _ = self.command().arg("kill-server").output();
    }
}

pub struct Screen(Child);

impl Screen {
    pub fn send(&self, line: &str) {
        use std::io::Write;
        let mut stdin = self.0.stdin.as_ref().expect("piped");
        writeln!(stdin, "{line}").expect("the screen takes commands");
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// `<provider>/<pane>`.
pub fn terminal(pane: &str) -> String {
    format!("{PROVIDER}/{pane}")
}

/// The hub's state once `ready` holds of it.
pub async fn until_state(hub: &MuxHub, ready: impl Fn(&FullState) -> bool) -> FullState {
    let deadline = Instant::now() + WAIT;
    loop {
        let state = hub.subscribe().0;
        if ready(&state) {
            return state;
        }
        assert!(
            Instant::now() < deadline,
            "the state never got there: {state:#?}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Until `ready` holds of what tmux shows, checked every 50 ms.
pub async fn until(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !ready() {
        assert!(Instant::now() < deadline, "never: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Items up to the first size control `ready` accepts, which it returns.
pub async fn until_size(
    attached: &mut Attached,
    ready: impl Fn(&SizeControl) -> bool,
) -> SizeControl {
    let deadline = Instant::now() + WAIT;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let item = timeout(left, poll_fn(|cx| attached.feed.poll_next(cx)))
            .await
            .expect("no such size came");
        match item {
            Downstream::SizeControl(size) if ready(&size) => return size,
            Downstream::Closed(closed) => panic!("closed ({closed:?}) before the size"),
            _ => {}
        }
    }
}

/// Output read until it holds `needle`; everything read is returned.
pub async fn read_bytes_until(attached: &mut Attached, needle: &[u8]) -> Vec<u8> {
    let deadline = Instant::now() + WAIT;
    let mut seen = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let item = timeout(left, poll_fn(|cx| attached.feed.poll_next(cx)))
            .await
            .unwrap_or_else(|_| panic!("no {needle:?} in {:?}", String::from_utf8_lossy(&seen)));
        match item {
            Downstream::Output(bytes) => seen.extend_from_slice(&bytes),
            Downstream::Closed(closed) => panic!("closed ({closed:?}) before {needle:?}"),
            Downstream::Reset(_) | Downstream::SizeControl(_) => {}
        }
        if seen.windows(needle.len()).any(|window| window == needle) {
            return seen;
        }
    }
}
