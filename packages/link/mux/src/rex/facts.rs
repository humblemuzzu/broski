//! What Broski knows of one Rex terminal, from its block methods and its events, and the
//! normalized `Terminal` made of it. A field read by a method and changed by an event keeps
//! whichever is newer: a method's answer includes every event up to its `seq`, so an event
//! numbered past it wins.

use broski_mux_proto::{Exit, Foreground, Owner, Terminal};
use serde::Deserialize;
use serde_json::json;

use super::rpc::{BlockAt, Rpc};
use super::status::{Record, StatusBook};

/// A value and the `seq` that set it: an answer's, or an event's.
#[derive(Default)]
pub(super) struct Field<T> {
    pub value: T,
    seq: u64,
}

impl<T> Field<T> {
    /// An answer that includes every event up to `seq`.
    pub(super) fn read(&mut self, value: T, seq: u64) {
        if seq >= self.seq {
            self.value = value;
            self.seq = seq;
        }
    }

    pub(super) fn event(&mut self, value: T, seq: u64) {
        if seq > self.seq {
            self.value = value;
            self.seq = seq;
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
pub(super) struct Process {
    pub pid: u32,
    pub name: String,
    pub cwd: Option<String>,
}

#[derive(Default)]
pub(super) struct Facts {
    pub session: String,
    pub window: Option<String>,
    /// The block's label in the view, such as `shell`: the title while a program set none.
    pub label: String,
    pub title: Field<String>,
    pub pwd: Field<Option<String>>,
    pub foreground: Field<Option<Process>>,
    pub exit: Field<Option<Exit>>,
    pub size: Field<(u16, u16)>,
    pub owner: Field<Option<String>>,
    pub status: StatusBook,
    /// A close Broski made undoable: the record stays, out of every window, until then.
    pub undo_until_ms: Option<u64>,
}

impl Facts {
    pub(super) fn new(session: &str) -> Facts {
        Facts {
            session: session.to_owned(),
            size: Field {
                value: (80, 24),
                seq: 0,
            },
            ..Facts::default()
        }
    }

    /// The terminal as the hub reports it; `me` is this client's id in Rex.
    pub(super) fn terminal(&self, block: &str, me: Option<&str>) -> Terminal {
        let foreground = self.foreground.value.as_ref();
        let status = self.status.chosen();
        let title = [self.title.value.as_str(), self.label.as_str()]
            .into_iter()
            .find(|title| !title.is_empty())
            .map(str::to_owned)
            .or_else(|| foreground.map(|process| process.name.clone()))
            .unwrap_or_default();
        Terminal {
            id: block.to_owned(),
            provider: String::new(),
            group: self.window.clone(),
            title,
            cwd: self
                .pwd
                .value
                .as_deref()
                .map(folder)
                .or_else(|| foreground.and_then(|process| process.cwd.clone())),
            cols: self.size.value.0,
            rows: self.size.value.1,
            agent: status
                .as_ref()
                .and_then(|status| status.app.clone())
                .or_else(|| foreground.map(|process| process.name.clone())),
            foreground: foreground.map(|process| Foreground {
                pid: Some(process.pid),
                name: process.name.clone(),
                argv: None,
            }),
            status,
            owner: self.owner.value.as_deref().map(|owner| {
                if Some(owner) == me {
                    Owner::ThisPhone
                } else {
                    Owner::AnotherScreen
                }
            }),
            exited: self.exit.value,
            undo_until_ms: self.undo_until_ms,
            linked: None,
        }
    }
}

/// Rex reports a folder as a `file://<host>/<path>` URL when the shell sent OSC 7, else as a path.
pub(super) fn folder(pwd: &str) -> String {
    let Some(rest) = pwd.strip_prefix("file://") else {
        return pwd.to_owned();
    };
    let path = rest.find('/').map_or("/", |at| &rest[at..]);
    percent_encoding::percent_decode_str(path)
        .decode_utf8_lossy()
        .into_owned()
}

/// Rex's exit code is -1 when the program has none, as when a signal ended it.
pub(super) fn exit_of(code: i64) -> Exit {
    Exit {
        code: i32::try_from(code).ok().filter(|code| *code >= 0),
        signal: None,
    }
}

#[derive(Deserialize)]
struct TitleReply {
    title: String,
}

#[derive(Deserialize)]
struct PwdReply {
    pwd: Option<String>,
}

#[derive(Deserialize)]
struct ProcessReply {
    foreground: Option<Process>,
    last_exit: Option<LastExit>,
}

#[derive(Deserialize)]
struct LastExit {
    exit_code: i64,
}

#[derive(Deserialize)]
struct SizeReply {
    columns: u32,
    rows: u32,
    owner: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct StatusReply {
    pub records: Vec<Record>,
}

/// A terminal's block methods, each answer with its `seq`; one that failed is left out.
pub(super) struct Loaded {
    title: Option<(u64, TitleReply)>,
    pwd: Option<(u64, PwdReply)>,
    process: Option<(u64, ProcessReply)>,
    size: Option<(u64, SizeReply)>,
    status: Option<(u64, StatusReply)>,
}

pub(super) async fn read(rpc: &Rpc, at: &BlockAt) -> Loaded {
    let (title, pwd, process, size, status) = tokio::join!(
        rpc.terminal(at, "title", json!({})),
        rpc.terminal(at, "pwd", json!({})),
        rpc.terminal(at, "process", json!({})),
        rpc.terminal(at, "size", json!({})),
        rpc.terminal(at, "program_status", json!({})),
    );
    Loaded {
        title: title.ok(),
        pwd: pwd.ok(),
        process: process.ok(),
        size: size.ok(),
        status: status.ok(),
    }
}

impl Loaded {
    pub(super) fn apply(self, facts: &mut Facts) {
        if let Some((seq, reply)) = self.title {
            facts.title.read(reply.title, seq);
        }
        if let Some((seq, reply)) = self.pwd {
            facts.pwd.read(reply.pwd, seq);
        }
        if let Some((seq, reply)) = self.process {
            facts.foreground.read(reply.foreground, seq);
            let exit = reply.last_exit.map(|last| exit_of(last.exit_code));
            facts.exit.read(exit, seq);
        }
        if let Some((seq, reply)) = self.size {
            facts.size.read(grid(reply.columns, reply.rows), seq);
            facts.owner.read(reply.owner, seq);
        }
        if let Some((seq, reply)) = self.status {
            facts.status.read(reply.records, seq);
        }
    }
}

/// A grid from Rex's 32-bit sizes, cut to what the model carries.
pub(super) fn grid(columns: u32, rows: u32) -> (u16, u16) {
    let clamp = |value: u32| u16::try_from(value).unwrap_or(u16::MAX);
    (clamp(columns), clamp(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_comes_out_of_its_file_url() {
        assert_eq!(
            folder("file://studio.local/Users/me/My%20Code"),
            "/Users/me/My Code"
        );
        assert_eq!(folder("/tmp"), "/tmp");
        assert_eq!(folder("file://host"), "/");
    }

    #[test]
    fn an_event_newer_than_an_answer_wins_and_an_older_one_does_not() {
        let mut title = Field::default();
        title.event("from the event".to_owned(), 7);
        title.read("from an answer read at 5".to_owned(), 5);
        assert_eq!(title.value, "from the event");
        title.read("from an answer read at 9".to_owned(), 9);
        title.event("an event the answer included".to_owned(), 8);
        assert_eq!(title.value, "from an answer read at 9");
    }
}
