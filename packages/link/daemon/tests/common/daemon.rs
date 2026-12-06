use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use broski_link_core::crypto::PairingOffer;
use broski_link_daemon::{
    run, Always, BroskiTerminals, Discovery, Handle, LoginShell, Pasteboard, RunOptions,
};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

pub struct Options {
    pub lan: bool,
    pub relay: Option<String>,
    pub bridge_socket: Option<PathBuf>,
    pub bridge_cmd: Option<Vec<String>>,
    pub seed: Option<Vec<u8>>,
    /// Off by default: a test daemon announcing itself on the developer's real network shows up in
    /// real phones' browsers under the developer's machine name.
    pub advertise: bool,
    /// Off by default: the interface addresses of the developer's machine are not routes a test
    /// phone should be told about.
    pub scan_interfaces: bool,
    pub durations: broski_link_daemon::durations::Durations,
    /// The daemon's providers: Broski terminals alone unless a test brings its own.
    pub mux_sources: Option<Vec<Box<dyn Discovery>>>,
    /// What `mux.clipboard_set` writes; never the person's pasteboard in a test.
    pub pasteboard: Option<Arc<dyn Pasteboard>>,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            lan: true,
            relay: None,
            bridge_socket: None,
            bridge_cmd: None,
            seed: None,
            advertise: false,
            scan_interfaces: false,
            durations: broski_link_daemon::durations::Durations::default(),
            mux_sources: None,
            pasteboard: None,
        }
    }
}

/// A test daemon's only provider: Broski terminals, never a multiplexer the person runs.
pub fn broski_terminals(dir: &Path) -> Vec<Box<dyn Discovery>> {
    vec![Box::new(Always(Arc::new(BroskiTerminals::new(
        login_shell(dir),
    ))))]
}

/// The HOME a test daemon's terminals have under `dir`, where one made with no folder starts.
pub fn terminals_home(dir: &Path) -> PathBuf {
    dir.join("home")
}

async fn launch(home: &Path, temp: &Path, options: &mut Options) -> Handle {
    run(RunOptions {
        home: home.to_owned(),
        relay: options.relay.clone(),
        relay_register_token: None,
        lan_port: 0,
        lan: options.lan,
        bridge_socket: options.bridge_socket.clone().expect("a bridge socket"),
        bridge_cmd: options.bridge_cmd.clone(),
        advertise: options.advertise,
        scan_interfaces: options.scan_interfaces,
        screen_port: 5900,
        watch_dialogs: false,
        mux_sources: options
            .mux_sources
            .take()
            .unwrap_or_else(|| broski_terminals(temp)),
        mux_home: terminals_home(temp),
        pasteboard: options.pasteboard.clone(),
        durations: options.durations,
    })
    .await
    .expect("the daemon starts")
}

fn lan_of(handle: &Handle) -> Option<SocketAddr> {
    handle
        .lan_port
        .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
}

/// What a test daemon's terminals run: `/bin/sh`, with a HOME of their own under `dir`.
fn login_shell(dir: &Path) -> LoginShell {
    let home = terminals_home(dir);
    std::fs::create_dir_all(&home).expect("the terminals' home");
    LoginShell {
        program: PathBuf::from("/bin/sh"),
        home,
    }
}

/// The daemon running in-process on a private home, reachable through its real socket.
pub struct TestDaemon {
    pub home: PathBuf,
    pub bridge_socket: PathBuf,
    pub lan: Option<SocketAddr>,
    handle: Option<Handle>,
    /// What `restart` starts the daemon with again, with the sources it is given.
    options: Options,
    temp: TempDir,
}

impl TestDaemon {
    pub async fn start(mut options: Options) -> TestDaemon {
        super::init_logs();
        let temp = tempfile::tempdir().expect("temp home");
        let home = temp.path().join("link");
        let bridge_socket = options
            .bridge_socket
            .get_or_insert_with(|| home.join("bridge.sock"))
            .clone();
        let handle = launch(&home, temp.path(), &mut options).await;
        TestDaemon {
            home,
            bridge_socket,
            lan: lan_of(&handle),
            handle: Some(handle),
            options,
            temp,
        }
    }

    /// Stops the daemon and starts it again on the same home, finding `mux_sources`, as the
    /// machine does after a crash or an update.
    pub async fn restart(&mut self, mux_sources: Vec<Box<dyn Discovery>>) {
        if let Some(handle) = self.handle.take() {
            handle.stop().await;
        }
        self.options.mux_sources = Some(mux_sources);
        let handle = launch(&self.home, self.temp.path(), &mut self.options).await;
        self.lan = lan_of(&handle);
        self.handle = Some(handle);
    }

    pub fn lan(&self) -> SocketAddr {
        self.lan.expect("the daemon is listening on the lan")
    }

    pub fn control_path(&self) -> PathBuf {
        self.handle.as_ref().expect("running").control_path()
    }

    pub async fn ask(&self, request: Value) -> Value {
        let path = self.control_path();
        let mut stream = UnixStream::connect(&path).await.expect("control socket");
        let mut line = String::new();
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .expect("write request");
        BufReader::new(stream)
            .read_line(&mut line)
            .await
            .expect("read reply");
        serde_json::from_str(&line).expect("reply is json")
    }

    pub async fn offer(&self) -> PairingOffer {
        let reply = self.ask(json!({"cmd": "pair"})).await;
        let uri = reply["uri"].as_str().expect("pair uri");
        PairingOffer::parse(uri).expect("the daemon builds a valid offer")
    }

    /// The state the daemon reports for the bridge.
    pub async fn bridge_state(&self) -> String {
        let reply = self.ask(json!({"cmd": "status"})).await;
        reply["bridge"]["state"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    pub async fn stop(mut self) {
        if let Some(handle) = self.handle.take() {
            handle.stop().await;
        }
        drop(self.temp);
    }
}
