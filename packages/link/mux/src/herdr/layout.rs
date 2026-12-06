//! Grouping from the Herdr app's own layout, read and never written: the `herdr-app` document
//! (spaces, each with tabs, each a row/column tree of blocks showing terminals) and the
//! `herdr.space`/`herdr.tab` labels the app puts on its terminals, which still place a terminal the
//! document does not show. A terminal belongs to its tab, a tab to its space.

use std::collections::HashMap;

use broski_mux_proto::Group;
use serde_json::{Map, Value};

use super::record::Record;

pub(super) const DOCUMENT: &str = "herdr-app";
const SPACE_LABEL: &str = "herdr.space";
const TAB_LABEL: &str = "herdr.tab";
/// `<space name> / <tab name>`: where the app shows a terminal, in its own words.
const WHERE_LABEL: &str = "where";
const SPACE: &str = "space:";
const TAB: &str = "tab:";
const MAX_DEPTH: usize = 32;

#[derive(Clone, Debug, Default)]
pub(super) struct Layout {
    spaces: Vec<Space>,
}

#[derive(Clone, Debug)]
struct Space {
    id: String,
    name: String,
    folder: String,
    tabs: Vec<Tab>,
}

#[derive(Clone, Debug)]
struct Tab {
    id: String,
    name: String,
    terminals: Vec<String>,
}

/// The groups as the hub reports them, spaces before their tabs, and each terminal's innermost one.
#[derive(Default)]
pub(super) struct Grouping {
    pub(super) groups: Vec<Group>,
    of: HashMap<String, String>,
}

impl Layout {
    /// The document as `doc.get` returns it. Spaces on another machine are left out, and anything
    /// malformed is skipped.
    pub(super) fn parse(document: &Value) -> Layout {
        let spaces = document["spaces"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|space| space["machine"].as_str().is_none_or(str::is_empty))
            .filter_map(|space| {
                Some(Space {
                    id: text(&space["id"])?,
                    name: text(&space["name"]).unwrap_or_default(),
                    folder: text(&space["folder"]).unwrap_or_default(),
                    tabs: tabs(&space["tabs"]),
                })
            })
            .collect();
        Layout { spaces }
    }

    pub(super) fn group(&self, terminals: &[Record]) -> Grouping {
        let mut grouping = Grouping::default();
        for space in &self.spaces {
            grouping.space(space, terminals);
        }
        for record in terminals {
            grouping.labelled(record);
        }
        grouping
    }
}

impl Grouping {
    pub(super) fn of(&self, terminal: &str) -> Option<String> {
        self.of.get(terminal).cloned()
    }

    /// The labels that put a new terminal in `group`, so the app shows it there.
    pub(super) fn labels(&self, group: &str) -> Option<Map<String, Value>> {
        let found = self.groups.iter().find(|found| found.id == group)?;
        let mut labels = Map::new();
        match found.id.strip_prefix(TAB) {
            Some(tab) => {
                let space = found.parent.as_deref()?.strip_prefix(SPACE)?;
                labels.insert(SPACE_LABEL.to_owned(), space.into());
                labels.insert(TAB_LABEL.to_owned(), tab.into());
            }
            None => {
                labels.insert(SPACE_LABEL.to_owned(), found.id.strip_prefix(SPACE)?.into());
            }
        }
        Some(labels)
    }

    fn space(&mut self, space: &Space, terminals: &[Record]) {
        let id = format!("{SPACE}{}", space.id);
        let folder = (!space.folder.is_empty()).then(|| space.folder.clone());
        self.push(&id, space_name(space, terminals), folder, None);
        for tab in &space.tabs {
            let tab_id = format!("{TAB}{}", tab.id);
            self.push(&tab_id, tab.name.clone(), None, Some(&id));
            for terminal in &tab.terminals {
                self.of
                    .entry(terminal.clone())
                    .or_insert_with(|| tab_id.clone());
            }
        }
    }

    /// A terminal the document does not show, placed by the labels the app gave it.
    fn labelled(&mut self, record: &Record) {
        let Some(space) = record.label(SPACE_LABEL) else {
            return;
        };
        if self.of.contains_key(&record.address) {
            return;
        }
        let place = record
            .label(WHERE_LABEL)
            .and_then(|place| place.rsplit_once(" / "));
        let space_id = format!("{SPACE}{space}");
        let space_name = place.map_or(space, |(space, _)| space);
        self.push(&space_id, space_name.to_owned(), None, None);
        let group = match record.label(TAB_LABEL) {
            Some(tab) => {
                let tab_id = format!("{TAB}{tab}");
                let tab_name = place.map_or(tab, |(_, tab)| tab);
                self.push(&tab_id, tab_name.to_owned(), None, Some(&space_id));
                tab_id
            }
            None => space_id,
        };
        self.of.insert(record.address.clone(), group);
    }

    /// Adds a group once, ordered after its siblings.
    fn push(&mut self, id: &str, name: String, cwd: Option<String>, parent: Option<&str>) {
        if self.groups.iter().any(|group| group.id == id) {
            return;
        }
        let siblings = self
            .groups
            .iter()
            .filter(|group| group.parent.as_deref() == parent)
            .count();
        self.groups.push(Group {
            id: id.to_owned(),
            provider: String::new(),
            name,
            cwd,
            parent: parent.map(str::to_owned),
            order: u32::try_from(siblings).unwrap_or(u32::MAX),
        });
    }
}

/// A tab with no name is called by its place in its space (1, 2, …), as the app calls it.
fn tabs(tabs: &Value) -> Vec<Tab> {
    let tabs = tabs.as_array().into_iter().flatten().enumerate();
    tabs.filter_map(|(index, tab)| {
        let mut terminals = Vec::new();
        blocks(&tab["root"], 0, &mut terminals);
        Some(Tab {
            id: text(&tab["id"])?,
            name: text(&tab["name"]).unwrap_or_else(|| (index + 1).to_string()),
            terminals,
        })
    })
    .collect()
}

fn blocks(node: &Value, depth: usize, terminals: &mut Vec<String>) {
    if depth > MAX_DEPTH {
        return;
    }
    if let Some(terminal) = node["content"]["terminal"].as_str() {
        if !Record::is_remote(terminal) {
            terminals.push(terminal.to_owned());
        }
    }
    for child in node["children"].as_array().into_iter().flatten() {
        blocks(child, depth + 1, terminals);
    }
}

/// A space with no name is called what the app calls it (its `where` label carries that), else
/// after its folder.
fn space_name(space: &Space, terminals: &[Record]) -> String {
    if !space.name.is_empty() {
        return space.name.clone();
    }
    let mut shown = space
        .tabs
        .iter()
        .flat_map(|tab| tab.terminals.iter().map(move |address| (tab, address)));
    let called = shown.find_map(|(tab, address)| {
        let record = terminals.iter().find(|record| &record.address == address)?;
        let place = record.label(WHERE_LABEL)?;
        place
            .strip_suffix(tab.name.as_str())?
            .strip_suffix(" / ")
            .map(str::to_owned)
    });
    let folder = space.folder.trim_end_matches('/').rsplit('/').next();
    called
        .or_else(|| folder.filter(|name| !name.is_empty()).map(str::to_owned))
        .unwrap_or_else(|| space.id.clone())
}

fn text(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}
