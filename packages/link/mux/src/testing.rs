//! For tests only (the `test-support` feature, which only dev-dependencies turn on): a terminal
//! provider whose reports the test makes, which a hub takes as it takes herdr-core or tmux, a
//! source that finds whatever the test puts in it, a real job for its terminals to say runs in
//! front, and the login shell a test's terminals run. The provider opens nothing and streams
//! nothing; its screens all read as `screen`, and a close ends by reporting the terminal removed.
//! A test can hold its closes and screen reads back, to see what becomes of a call under way.

use std::io::{BufRead, BufReader};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use broski_mux_proto::{
    ErrorKind, ProviderCaps, ProviderKind, ProviderState, ReplyError, Terminal,
};
use tokio::sync::watch;

use crate::connector::{
    AttachRequest, Attached, BoxFuture, Connector, CreateRequest, Discovery, ProviderEvent,
    SendOutcome, SendRequest,
};
use crate::hub::ProviderSink;
use crate::{Always, LoginShell};

/// How long `report` waits for the hub to start the provider.
const START_WAIT: Duration = Duration::from_secs(10);
/// A login `sh` reads macOS's `/etc/bashrc`, whose prompt names the host and the user, then this
/// profile from its HOME, so no test log or screenshot shows them.
const NEUTRAL_PROFILE: &str = "PS1='$ '\n";

/// What a test's terminals run: `/bin/sh` with `home`, made if missing, as its HOME, and a prompt of
/// `$ `.
pub fn login_shell(home: &Path) -> LoginShell {
    std::fs::create_dir_all(home).expect("the shell's home");
    std::fs::write(home.join(".profile"), NEUTRAL_PROFILE).expect("the shell's profile");
    LoginShell {
        program: PathBuf::from("/bin/sh"),
        home: home.to_path_buf(),
    }
}

/// Reports through the sink of its latest start, which it keeps after a stop, so a test can show
/// what the hub does with a report through a sink it no longer takes.
pub struct Scripted {
    id: &'static str,
    kind: ProviderKind,
    caps: ProviderCaps,
    sink: Mutex<Option<ProviderSink>>,
    pub starts: AtomicUsize,
    pub stops: AtomicUsize,
    pub screen: Mutex<String>,
    pub reads: AtomicUsize,
    /// The native ids of the terminals asked to close, as the asks came.
    pub closes: Mutex<Vec<String>>,
    /// Open unless the test holds closes and screen reads back.
    gate: watch::Sender<bool>,
}

impl Scripted {
    /// A provider that reports no agent status, as tmux does.
    pub fn new(id: &'static str) -> Arc<Scripted> {
        Scripted::with(id, ProviderKind::Tmux, ProviderCaps::default())
    }

    /// A provider that reports its terminals' agent statuses (OSC 7501), as herdr-core does.
    pub fn reporting_status(id: &'static str) -> Arc<Scripted> {
        let caps = ProviderCaps {
            status: true,
            ..ProviderCaps::default()
        };
        Scripted::with(id, ProviderKind::HerdrCore, caps)
    }

    fn with(id: &'static str, kind: ProviderKind, caps: ProviderCaps) -> Arc<Scripted> {
        Arc::new(Scripted {
            id,
            kind,
            caps,
            sink: Mutex::new(None),
            starts: AtomicUsize::new(0),
            stops: AtomicUsize::new(0),
            screen: Mutex::new(String::new()),
            reads: AtomicUsize::new(0),
            closes: Mutex::new(Vec::new()),
            gate: watch::Sender::new(true),
        })
    }

    /// Closes and screen reads wait from now on, until `let_through`.
    pub fn hold(&self) {
        self.gate.send_replace(false);
    }

    /// Lets every call held back go on, and every later one pass.
    pub fn let_through(&self) {
        self.gate.send_replace(true);
    }

    /// The calls held back now: one whose caller dropped it no longer waits.
    pub fn waiting(&self) -> usize {
        self.gate.receiver_count()
    }

    async fn pass(&self) {
        let mut gate = self.gate.subscribe();
        let _ = gate.wait_for(|open| *open).await;
    }

    /// A source that always finds this provider.
    pub fn source(self: &Arc<Self>) -> Box<dyn Discovery> {
        let connector: Arc<dyn Connector> = self.clone();
        Box::new(Always(connector))
    }

    /// The sink of its latest start.
    pub fn sink(&self) -> ProviderSink {
        self.lock().clone().expect("started")
    }

    /// Reports `event` now; the hub must have started the provider.
    pub fn emit(&self, event: ProviderEvent) {
        self.sink().emit(event);
    }

    /// Reports `event` once the hub has started the provider.
    pub async fn report(&self, event: ProviderEvent) {
        let deadline = tokio::time::Instant::now() + START_WAIT;
        while self.lock().is_none() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the hub never started the scripted provider"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.emit(event);
    }

    /// Reports `terminals` as everything the provider has, once the hub has started it.
    pub async fn snapshot(&self, terminals: Vec<Terminal>) {
        self.report(ProviderEvent::Snapshot {
            groups: Vec::new(),
            terminals,
        })
        .await;
    }

    fn lock(&self) -> MutexGuard<'_, Option<ProviderSink>> {
        self.sink.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub fn refused<T>() -> BoxFuture<'static, Result<T, ReplyError>> {
    Box::pin(async { Err(ReplyError::new(ErrorKind::Unsupported, "scripted")) })
}

impl Connector for Scripted {
    fn id(&self) -> &str {
        self.id
    }
    fn kind(&self) -> ProviderKind {
        self.kind
    }
    fn label(&self) -> &str {
        "Scripted"
    }
    fn start(&self, sink: ProviderSink) {
        sink.emit(ProviderEvent::State {
            state: ProviderState::Connected,
            detail: None,
            caps: self.caps,
        });
        *self.lock() = Some(sink);
        self.starts.fetch_add(1, Ordering::Relaxed);
    }
    fn stop(&self) {
        self.stops.fetch_add(1, Ordering::Relaxed);
    }
    fn attach<'a>(
        &'a self,
        _: &'a str,
        _: AttachRequest,
    ) -> BoxFuture<'a, Result<Attached, ReplyError>> {
        refused()
    }
    fn send<'a>(
        &'a self,
        _: &'a str,
        _: SendRequest,
    ) -> BoxFuture<'a, Result<SendOutcome, ReplyError>> {
        refused()
    }
    /// Reports from inside the read, which deadlocks a hub that reads under its own lock.
    fn read_screen<'a>(&'a self, _: &'a str, _: u32) -> BoxFuture<'a, Result<String, ReplyError>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.emit(ProviderEvent::Printed("unknown".into()));
        let screen = self
            .screen
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        Box::pin(async move {
            self.pass().await;
            Ok(screen)
        })
    }
    fn interrupt<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        refused()
    }
    fn create(&self, _: CreateRequest) -> BoxFuture<'_, Result<String, ReplyError>> {
        refused()
    }
    fn close<'a>(&'a self, native: &'a str, _: u32) -> BoxFuture<'a, Result<(), ReplyError>> {
        self.closes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(native.to_owned());
        Box::pin(async move {
            self.pass().await;
            self.emit(ProviderEvent::Removed(native.to_owned()));
            Ok(())
        })
    }
    fn undo_close<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Result<(), ReplyError>> {
        refused()
    }
}

/// A source that finds whatever the test put in it, so taking a provider out is its source no
/// longer finding it, and counts how often it was asked.
#[derive(Clone, Default)]
pub struct Found(pub Arc<Mutex<Vec<Arc<Scripted>>>>, pub Arc<AtomicUsize>);

impl Discovery for Found {
    fn discover(&self) -> BoxFuture<'_, Vec<Arc<dyn Connector>>> {
        self.1.fetch_add(1, Ordering::Relaxed);
        let found = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .map(|scripted| Arc::clone(scripted) as Arc<dyn Connector>)
            .collect();
        Box::pin(async move { found })
    }
}

/// A real job in a process group of its own, as a shell runs one in front: a launcher and the
/// program it started, either of which a provider may name as the process in front.
pub struct Job {
    launcher: Child,
    pub program: u32,
}

impl Job {
    pub fn start() -> Job {
        let mut launcher = Command::new("/bin/sh")
            .args(["-c", "sleep 600 & echo $!; wait"])
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .expect("the job starts");
        let mut line = String::new();
        BufReader::new(launcher.stdout.as_mut().expect("its stdout"))
            .read_line(&mut line)
            .expect("the job names its program");
        let program = line.trim().parse().expect("a pid");
        Job { launcher, program }
    }

    /// The job's process group: its launcher's pid.
    pub fn group(&self) -> u32 {
        self.launcher.id()
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Ok(group) = libc::pid_t::try_from(self.launcher.id()) {
            // SAFETY: the group is this job's, whose launcher has not been reaped.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
        let _ = self.launcher.wait();
    }
}
