//! Every pane of the server, as `list-panes -a` lists it, in the hub's shape: a session and its
//! windows are groups, a pane is a terminal. Ids are tmux's own (`$1`, `@2`, `%3`), which never
//! collide with each other.

use std::collections::BTreeSet;

use broski_mux_proto::limits::{MAX_GROUPS, MAX_TERMINALS};
use broski_mux_proto::{Exit, Foreground, Group, Terminal};

use super::protocol::id;
use super::server::Cmd;
use crate::process::foreground_pid;

/// The title comes last, so a unit separator inside it stays inside it.
const FIELDS: [&str; 18] = [
    "#{session_id}",
    "#{session_name}",
    "#{session_path}",
    "#{window_id}",
    "#{window_index}",
    "#{window_name}",
    "#{pane_id}",
    "#{pane_width}",
    "#{pane_height}",
    "#{pane_pid}",
    "#{pane_dead}",
    "#{pane_dead_status}",
    "#{pane_dead_signal}",
    "#{pane_current_command}",
    "#{pane_current_path}",
    "#{host}",
    "#{window_activity}",
    "#{pane_title}",
];
const SEPARATOR: char = '\u{1f}';

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Pane {
    pub(super) id: u32,
    pub(super) session: u32,
    pub(super) session_name: String,
    session_path: String,
    pub(super) window: u32,
    window_index: u32,
    window_name: String,
    pub(super) cols: u16,
    pub(super) rows: u16,
    pid: Option<u32>,
    pub(super) dead: Option<Exit>,
    command: String,
    path: String,
    title: String,
    /// When the pane's window last printed, in whole seconds since the epoch.
    pub(super) activity: u64,
}

pub(super) fn list_panes() -> Cmd {
    let format = FIELDS.join(&SEPARATOR.to_string());
    Cmd::new(["list-panes", "-a", "-F", &format])
}

/// The panes listed, each once: a window linked into several sessions lists its panes once per
/// session, and the first is kept.
pub(super) fn panes(lines: &[Vec<u8>]) -> Vec<Pane> {
    let mut seen = BTreeSet::new();
    lines
        .iter()
        .filter_map(|line| parse(&String::from_utf8_lossy(line)))
        .filter(|pane| seen.insert(pane.id))
        .take(MAX_TERMINALS)
        .collect()
}

fn parse(line: &str) -> Option<Pane> {
    let fields: Vec<&str> = line.splitn(FIELDS.len(), SEPARATOR).collect();
    let [session, session_name, session_path, window, window_index, window_name, pane, cols, rows, pid, dead, status, signal, command, path, host, activity, title] =
        fields[..]
    else {
        return None;
    };
    Some(Pane {
        id: id(pane.as_bytes(), b'%')?,
        session: id(session.as_bytes(), b'$')?,
        session_name: session_name.to_owned(),
        session_path: session_path.to_owned(),
        window: id(window.as_bytes(), b'@')?,
        window_index: window_index.parse().ok()?,
        window_name: window_name.to_owned(),
        cols: cols.parse().ok()?,
        rows: rows.parse().ok()?,
        pid: pid.parse().ok(),
        dead: (dead == "1").then(|| Exit {
            code: status.parse().ok(),
            signal: signal.parse().ok(),
        }),
        command: command.to_owned(),
        path: path.to_owned(),
        activity: activity.parse().unwrap_or(0),
        title: if title.is_empty() || title == host {
            String::new()
        } else {
            title.to_owned()
        },
    })
}

/// Sessions and their windows in the order listed, then the panes.
pub(super) fn snapshot(panes: &[Pane]) -> (Vec<Group>, Vec<Terminal>) {
    let mut groups: Vec<Group> = Vec::new();
    let mut known = BTreeSet::new();
    let mut sessions = 0;
    for pane in panes {
        if known.insert(format!("${}", pane.session)) {
            sessions += 1;
            groups.push(Group {
                id: format!("${}", pane.session),
                provider: String::new(),
                name: pane.session_name.clone(),
                cwd: (!pane.session_path.is_empty()).then(|| pane.session_path.clone()),
                parent: None,
                order: sessions,
            });
        }
        if known.insert(format!("@{}", pane.window)) {
            groups.push(Group {
                id: format!("@{}", pane.window),
                provider: String::new(),
                name: pane.window_name.clone(),
                cwd: None,
                parent: Some(format!("${}", pane.session)),
                order: pane.window_index,
            });
        }
    }
    groups.truncate(MAX_GROUPS);
    (groups, panes.iter().map(terminal).collect())
}

/// A pane's title is the program's (OSC 2), else what runs in it: tmux titles a pane with the
/// host's name until its program names it.
fn terminal(pane: &Pane) -> Terminal {
    let title = if pane.title.is_empty() {
        pane.command.clone()
    } else {
        pane.title.clone()
    };
    let foreground = (pane.dead.is_none() && !pane.command.is_empty()).then(|| Foreground {
        pid: pane.pid.and_then(foreground_pid),
        name: pane.command.clone(),
        argv: None,
    });
    Terminal {
        id: format!("%{}", pane.id),
        provider: String::new(),
        group: Some(format!("@{}", pane.window)),
        title,
        cwd: (!pane.path.is_empty()).then(|| pane.path.clone()),
        cols: pane.cols,
        rows: pane.rows,
        agent: None,
        foreground,
        status: None,
        owner: None,
        exited: pane.dead,
        undo_until_ms: None,
        linked: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(fields: [&str; 18]) -> Vec<u8> {
        fields.join("\u{1f}").into_bytes()
    }

    #[test]
    fn panes_become_sessions_windows_and_terminals() {
        let lines = [
            line([
                "$0", "work", "/w", "@1", "0", "sh", "%2", "80", "24", "", "0", "", "", "sh", "/w",
                "box", "7", "box",
            ]),
            line([
                "$0", "work", "/w", "@1", "0", "sh", "%3", "80", "24", "", "1", "3", "", "", "/w",
                "box", "7", "build",
            ]),
            line([
                "$1", "other", "/o", "@1", "0", "sh", "%2", "80", "24", "", "0", "", "", "sh",
                "/w", "box", "7", "box",
            ]),
            b"not a pane".to_vec(),
        ];
        let panes = panes(&lines);
        assert_eq!(panes.len(), 2, "a pane linked twice is listed once");
        let (groups, terminals) = snapshot(&panes);
        let ids: Vec<&str> = groups.iter().map(|group| group.id.as_str()).collect();
        assert_eq!(ids, ["$0", "@1"]);
        assert_eq!(groups[1].parent.as_deref(), Some("$0"));
        assert_eq!(terminals[0].title, "sh", "the host's name is no title");
        assert_eq!(terminals[0].group.as_deref(), Some("@1"));
        assert_eq!(terminals[1].title, "build");
        assert_eq!(
            terminals[1].exited,
            Some(Exit {
                code: Some(3),
                signal: None
            })
        );
        assert_eq!(terminals[1].foreground, None);
    }
}
