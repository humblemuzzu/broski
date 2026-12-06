use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use broski_link_core::crypto::PairingOffer;
use broski_link_daemon::durations::Durations;
use broski_link_daemon::{run, Always, BroskiTerminals, Discovery, Handle, LoginShell, RunOptions};
use broski_mux::testing::Scripted;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

/// A private daemon home that outlives one daemon, so a test can restart the machine on it.
pub struct Home {
    dir: TempDir,
    pub path: PathBuf,
    scripted: Option<Arc<Scripted>>,
}

impl Home {
    pub fn new() -> Home {
        let dir = tempfile::tempdir().expect("temp home");
        let path = dir.path().join("link");
        Home {
            dir,
            path,
            scripted: None,
        }
    }

    /// A home whose daemons also have `scripted`'s terminals.
    pub fn with_scripted(scripted: Arc<Scripted>) -> Home {
        Home {
            scripted: Some(scripted),
            ..Home::new()
        }
    }

    pub fn bridge_socket(&self) -> PathBuf {
        self.path.join("bridge.sock")
    }

    /// The daemon's providers: Broski terminals and the test's scripted ones, never a multiplexer
    /// the person runs.
    pub fn mux_sources(&self) -> Vec<Box<dyn Discovery>> {
        let broski: Box<dyn Discovery> =
            Box::new(Always(Arc::new(BroskiTerminals::new(self.login_shell()))));
        std::iter::once(broski)
            .chain(self.scripted.as_ref().map(Scripted::source))
            .collect()
    }

    /// The person's home: the HOME the daemon's terminals have, where one made with no folder
    /// starts, and the folder the machine's bridge serves.
    pub fn terminals_home(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    /// What the daemon's terminals run: `/bin/sh`, with a HOME of their own.
    fn login_shell(&self) -> LoginShell {
        let home = self.terminals_home();
        std::fs::create_dir_all(&home).expect("the terminals' home");
        LoginShell {
            program: PathBuf::from("/bin/sh"),
            home,
        }
    }
}

impl Default for Home {
    fn default() -> Home {
        Home::new()
    }
}

/// The real daemon, in-process, on a private home, never advertised on the network and never
/// handing the phone the addresses of the network it runs on.
pub struct TestDaemon {
    pub lan: Option<SocketAddr>,
    handle: Handle,
}

impl TestDaemon {
    pub async fn start(home: &Home, relay: Option<&str>, lan: bool) -> TestDaemon {
        Self::start_with_screen_port(home, relay, lan, 5900).await
    }

    pub async fn start_with_screen_port(
        home: &Home,
        relay: Option<&str>,
        lan: bool,
        screen_port: u16,
    ) -> TestDaemon {
        let handle = run(RunOptions {
            home: home.path.clone(),
            relay: relay.map(str::to_owned),
            relay_register_token: None,
            lan_port: 0,
            lan,
            bridge_socket: home.bridge_socket(),
            bridge_cmd: None,
            advertise: false,
            scan_interfaces: false,
            screen_port,
            watch_dialogs: false,
            mux_sources: home.mux_sources(),
            mux_home: home.terminals_home(),
            pasteboard: None,
            durations: Durations::default(),
        })
        .await
        .expect("the daemon starts");
        let lan = handle
            .lan_port
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)));
        TestDaemon { lan, handle }
    }

    pub fn lan(&self) -> SocketAddr {
        self.lan.expect("the daemon listens on the lan")
    }

    pub async fn ask(&self, request: Value) -> Value {
        ask(&self.handle.control_path(), request).await
    }

    pub async fn offer(&self) -> PairingOffer {
        let reply = self.ask(json!({"cmd": "pair"})).await;
        PairingOffer::parse(reply["uri"].as_str().expect("pair uri")).expect("a valid offer")
    }

    /// Whether the daemon holds a session for `device` and whether a connection is attached to it.
    pub async fn session_attached(&self, device: &str) -> Option<bool> {
        let status = self.ask(json!({"cmd": "status"})).await;
        status["sessions"]
            .as_array()?
            .iter()
            .find(|session| session["device"] == device[..8])
            .map(|session| session["connected"] == true)
    }

    pub async fn stop(self) {
        self.handle.stop().await;
    }
}

async fn ask(path: &Path, request: Value) -> Value {
    let mut stream = UnixStream::connect(path).await.expect("control socket");
    stream
        .write_all(format!("{request}\n").as_bytes())
        .await
        .expect("write the request");
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .await
        .expect("read the reply");
    serde_json::from_str(&line).expect("the reply is json")
}
