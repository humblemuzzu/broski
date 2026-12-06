//! herdr-core's terminal records, kept as its snapshot and events leave them, and how the hub reports
//! one. A record carries no agent: it is the app the program reports (OSC 7501), else what runs in
//! the terminal now, else the program it started with, as `hc ls` derives it.

use broski_mux_proto::{Foreground, Status, StatusState, Terminal};
use serde::Deserialize;
use serde_json::{Map, Value};

#[derive(Clone, Debug, Deserialize)]
pub(super) struct Record {
    pub(super) address: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    pub(super) labels: Map<String, Value>,
    #[serde(default)]
    argv: Vec<String>,
    #[serde(default)]
    cwd: String,
    /// `live` or `finished`.
    #[serde(default)]
    pub(super) state: String,
    #[serde(default)]
    created_ms: u64,
    #[serde(default)]
    pub(super) cols: u16,
    #[serde(default)]
    pub(super) rows: u16,
    #[serde(default)]
    pub(super) status: Option<Reported>,
    #[serde(default)]
    pub(super) status_ms: Option<u64>,
    #[serde(default)]
    pub(super) title: String,
    #[serde(default)]
    pub(super) foreground: Option<Running>,
}

/// The root status a program reported through OSC 7501.
#[derive(Clone, Debug, Deserialize)]
pub(super) struct Reported {
    state: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    progress: Option<u64>,
    #[serde(default)]
    app: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    msg: String,
}

/// The foreground process group's leader and its folder.
#[derive(Clone, Debug, Deserialize)]
pub(super) struct Running {
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    name: String,
    #[serde(default)]
    argv: Vec<String>,
    #[serde(default)]
    cwd: String,
}

impl Record {
    /// A terminal on another machine this core added: its address is `machine/t7`.
    pub(super) fn is_remote(address: &str) -> bool {
        address.contains('/')
    }

    pub(super) fn label(&self, key: &str) -> Option<&str> {
        self.labels
            .get(key)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
    }

    pub(super) fn terminal(&self, group: Option<String>) -> Terminal {
        let running = self.foreground.as_ref();
        let program = self.argv.first().map(|program| basename(program));
        Terminal {
            id: self.address.clone(),
            provider: String::new(),
            group,
            title: first([
                Some(self.title.as_str()),
                self.name.as_deref(),
                running.map(|running| running.name.as_str()),
                program,
            ])
            .unwrap_or_default()
            .to_owned(),
            cwd: first([running.map(|running| running.cwd.as_str()), Some(&self.cwd)])
                .map(str::to_owned),
            cols: self.cols,
            rows: self.rows,
            agent: first([
                self.status.as_ref().map(|status| status.app.as_str()),
                running.map(|running| running.name.as_str()),
                program,
            ])
            .map(str::to_owned),
            foreground: running
                .filter(|running| !running.name.is_empty())
                .map(|running| Foreground {
                    pid: running.pid,
                    name: running.name.clone(),
                    argv: Some(running.argv.clone()),
                }),
            status: self.status(),
            owner: None,
            exited: None,
            undo_until_ms: None,
            linked: None,
        }
    }

    /// The status as the hub models it; a word outside the protocol's five is left out.
    pub(super) fn status(&self) -> Option<Status> {
        let reported = self.status.as_ref()?;
        let state = match reported.state.as_str() {
            "idle" => StatusState::Idle,
            "working" => StatusState::Working,
            "blocked" => StatusState::Blocked,
            "done" => StatusState::Done,
            "error" => StatusState::Error,
            _ => return None,
        };
        let text = |text: &str| (!text.is_empty()).then(|| text.to_owned());
        Some(Status {
            state,
            kind: reported.kind.clone().filter(|kind| !kind.is_empty()),
            progress: reported
                .progress
                .map(|progress| u8::try_from(progress.min(100)).expect("at most 100")),
            app: text(&reported.app),
            title: text(&reported.title),
            msg: text(&reported.msg),
            at_ms: self.status_ms.unwrap_or(self.created_ms),
        })
    }
}

fn first<const N: usize>(candidates: [Option<&str>; N]) -> Option<&str> {
    candidates
        .into_iter()
        .flatten()
        .find(|candidate| !candidate.is_empty())
}

fn basename(program: &str) -> &str {
    program.rsplit('/').next().unwrap_or(program)
}
