//! Rex's sessions, windows and terminal blocks as Broski reports them: sessions and windows are
//! groups, terminal blocks in a window are terminals. Only the view's blocks count, since a
//! detached block, or one an undoable close holds out of every window, is not shown in Rex
//! either; the one exception is a close Broski made undoable, kept until its undo time passes.

use std::collections::BTreeMap;

use broski_mux_proto::{Group, Terminal};
use serde::Deserialize;
use serde_json::Value;

use super::facts::{exit_of, grid, Facts, Process};
use super::rpc::BlockAt;
use super::status::Record;
use super::wire::TERMINAL_CREATOR;

#[derive(Clone, Debug, Deserialize)]
pub(super) struct SessionRef {
    pub session_id: String,
    pub label: String,
}

#[derive(Deserialize)]
pub(super) struct View {
    pub revision: u64,
    pub label: Option<String>,
    pub windows: Option<Vec<ViewWindow>>,
}

#[derive(Deserialize)]
pub(super) struct ViewWindow {
    pub window_id: Option<String>,
    pub label: Option<String>,
    pub layers: Option<Vec<ViewLayer>>,
}

#[derive(Deserialize)]
pub(super) struct ViewLayer {
    pub blocks: Option<Vec<ViewBlock>>,
}

#[derive(Deserialize)]
pub(super) struct ViewBlock {
    pub block_id: Option<String>,
    pub label: Option<String>,
    pub creator_name: Option<String>,
    pub owner: Option<String>,
}

struct Session {
    id: String,
    label: String,
    revision: Option<u64>,
    /// Window ids and labels, in Rex's order.
    windows: Vec<(String, String)>,
}

/// What a newer view changed: blocks whose facts are still to be read, and blocks gone.
#[derive(Default)]
pub(super) struct ViewChange {
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

#[derive(Default)]
pub(super) struct Mirror {
    /// Bumped for every control connection, whose `seq` starts again at 1: an answer read on an
    /// earlier one is dropped.
    pub generation: u64,
    sessions: Vec<Session>,
    terminals: BTreeMap<String, Facts>,
}

impl Mirror {
    pub(super) fn reset(&mut self, sessions: Vec<SessionRef>) -> u64 {
        self.generation += 1;
        self.terminals.clear();
        self.sessions = sessions.into_iter().map(session).collect();
        self.generation
    }

    pub(super) fn session_ids(&self) -> Vec<String> {
        self.sessions
            .iter()
            .map(|session| session.id.clone())
            .collect()
    }

    pub(super) fn add_session(&mut self, created: SessionRef) {
        if !self
            .sessions
            .iter()
            .any(|known| known.id == created.session_id)
        {
            self.sessions.push(session(created));
        }
    }

    /// The order `session.list` gives, keeping what is known of each session.
    pub(super) fn order_sessions(&mut self, listed: &[SessionRef]) {
        self.sessions.sort_by_key(|session| {
            listed
                .iter()
                .position(|listed| listed.session_id == session.id)
                .unwrap_or(usize::MAX)
        });
    }

    /// The blocks of a destroyed session, all gone with it.
    pub(super) fn drop_session(&mut self, id: &str) -> Vec<String> {
        self.sessions.retain(|session| session.id != id);
        let gone: Vec<String> = self
            .terminals
            .iter()
            .filter(|(_, facts)| facts.session == id)
            .map(|(block, _)| block.clone())
            .collect();
        gone.iter().for_each(|block| {
            self.terminals.remove(block);
        });
        gone
    }

    pub(super) fn is_newer(&self, session: &str, revision: u64) -> bool {
        self.sessions
            .iter()
            .find(|known| known.id == session)
            .is_some_and(|known| known.revision.is_none_or(|held| revision > held))
    }

    /// `None` when the session is unknown or the view is not newer than the one held. `seq` is
    /// the answer's, for the owners the view names.
    pub(super) fn apply_view(&mut self, id: &str, view: View, seq: u64) -> Option<ViewChange> {
        if !self.is_newer(id, view.revision) {
            return None;
        }
        let session = self.sessions.iter_mut().find(|known| known.id == id)?;
        session.revision = Some(view.revision);
        if let Some(label) = view.label {
            session.label = label;
        }
        let mut windows = Vec::new();
        let mut placed = BTreeMap::new();
        for window in view.windows.unwrap_or_default() {
            let Some(window_id) = window.window_id else {
                continue;
            };
            windows.push((window_id.clone(), window.label.unwrap_or_default()));
            let blocks = window
                .layers
                .into_iter()
                .flatten()
                .flat_map(|layer| layer.blocks);
            for block in blocks.flatten() {
                if block.creator_name.as_deref() == Some(TERMINAL_CREATOR) {
                    if let Some(block_id) = block.block_id.clone() {
                        placed.insert(block_id, (window_id.clone(), block));
                    }
                }
            }
        }
        session.windows = windows;
        Some(self.place(id, placed, seq))
    }

    fn place(
        &mut self,
        session: &str,
        placed: BTreeMap<String, (String, ViewBlock)>,
        seq: u64,
    ) -> ViewChange {
        let mut change = ViewChange::default();
        self.terminals.retain(|block, facts| {
            let kept = facts.session != session
                || placed.contains_key(block)
                || facts.undo_until_ms.is_some();
            if !kept {
                change.removed.push(block.clone());
            }
            kept
        });
        for (block, (window, view)) in placed {
            let facts = self.terminals.entry(block.clone()).or_insert_with(|| {
                change.added.push(block.clone());
                Facts::new(session)
            });
            session.clone_into(&mut facts.session);
            facts.window = Some(window);
            facts.label = view.label.unwrap_or_default();
            facts.owner.read(view.owner, seq);
        }
        change
    }

    pub(super) fn blocks_of(&self, session: &str) -> Vec<String> {
        self.terminals
            .iter()
            .filter(|(_, facts)| facts.session == session)
            .map(|(block, _)| block.clone())
            .collect()
    }

    pub(super) fn facts(&mut self, block: &str) -> Option<&mut Facts> {
        self.terminals.get_mut(block)
    }

    pub(super) fn remove(&mut self, block: &str) -> bool {
        self.terminals.remove(block).is_some()
    }

    pub(super) fn terminal(&self, block: &str, me: Option<&str>) -> Option<Terminal> {
        self.terminals
            .get(block)
            .map(|facts| facts.terminal(block, me))
    }

    pub(super) fn terminals(&self, me: Option<&str>) -> Vec<Terminal> {
        self.terminals
            .iter()
            .map(|(block, facts)| facts.terminal(block, me))
            .collect()
    }

    pub(super) fn groups(&self) -> Vec<Group> {
        let mut groups = Vec::new();
        for (order, session) in (0u32..).zip(&self.sessions) {
            groups.push(group(&session.id, &session.label, None, order));
            for (order, (window, label)) in (0u32..).zip(&session.windows) {
                groups.push(group(window, label, Some(&session.id), order));
            }
        }
        groups
    }

    pub(super) fn at(&self, block: &str) -> Option<BlockAt> {
        self.terminals.get(block).map(|facts| BlockAt {
            session: facts.session.clone(),
            block: block.to_owned(),
        })
    }

    pub(super) fn session_labelled(&self, label: &str) -> Option<String> {
        self.sessions
            .iter()
            .find(|session| session.label == label)
            .map(|session| session.id.clone())
    }

    /// The session a group names: the session itself, or the one holding the window.
    pub(super) fn session_of_group(&self, group: &str) -> Option<String> {
        self.sessions
            .iter()
            .find(|session| {
                session.id == group || session.windows.iter().any(|(window, _)| window == group)
            })
            .map(|session| session.id.clone())
    }

    /// One of the terminal creator's events: `false` when it changes nothing Broski reports.
    pub(super) fn block_event(
        &mut self,
        block: &str,
        name: &str,
        payload: Value,
        seq: u64,
    ) -> bool {
        let Some(facts) = self.terminals.get_mut(block) else {
            return false;
        };
        let read = |field: &str| payload.get(field).cloned().unwrap_or(Value::Null);
        match name {
            "title_changed" => facts.title.event(string(&read("title")), seq),
            "pwd_changed" => facts.pwd.event(Some(string(&read("pwd"))), seq),
            "process_changed" => facts
                .foreground
                .event(decode::<Process>(read("foreground")), seq),
            "size_changed" => {
                let size = |field| read(field).as_u64().and_then(|n| u32::try_from(n).ok());
                if let (Some(columns), Some(rows)) = (size("columns"), size("rows")) {
                    facts.size.event(grid(columns, rows), seq);
                }
            }
            "child_exited" => {
                let code = read("exit_code").as_i64().unwrap_or(-1);
                facts.exit.event(Some(exit_of(code)), seq);
            }
            "program_status_changed" => {
                if let Some(record) = decode::<Record>(read("record")) {
                    facts.status.changed(string(&read("id")), record, seq);
                }
            }
            "program_status_removed" => {
                let ids = decode::<Vec<String>>(read("ids")).unwrap_or_default();
                facts.status.removed(ids, seq);
            }
            _ => return false,
        }
        true
    }
}

fn session(listed: SessionRef) -> Session {
    Session {
        id: listed.session_id,
        label: listed.label,
        revision: None,
        windows: Vec::new(),
    }
}

fn group(id: &str, name: &str, parent: Option<&str>, order: u32) -> Group {
    Group {
        id: id.to_owned(),
        provider: String::new(),
        name: name.to_owned(),
        cwd: None,
        parent: parent.map(str::to_owned),
        order,
    }
}

fn string(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Option<T> {
    serde_json::from_value(value).ok()
}
