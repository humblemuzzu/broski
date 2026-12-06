//! What a connector reports, put in the hub's shape: ids prefixed with the provider's, and every
//! string and list cut to its bound so one provider cannot grow the state past what fits a message.

use broski_mux_proto::limits::{
    MAX_ARGS, MAX_LABEL_CHARS, MAX_PREVIEW_BYTES, MAX_TEXT_CHARS, PREVIEW_LINES,
};
use broski_mux_proto::{Group, LinkedSession, Provider, Status, Terminal};

/// `<provider>/<native>`, or `None` when that id would be empty or past its bound: an id cannot be
/// cut without naming something else.
pub(super) fn scoped(provider: &str, native: &str) -> Option<String> {
    let id = format!("{provider}/{native}");
    let fits = !native.is_empty()
        && id.chars().count() <= MAX_LABEL_CHARS
        && !id.chars().any(char::is_control);
    fits.then_some(id)
}

pub(super) fn terminal(provider: &str, mut terminal: Terminal) -> Option<Terminal> {
    terminal.id = scoped(provider, &terminal.id)?;
    provider.clone_into(&mut terminal.provider);
    terminal.linked = None;
    terminal.group = terminal.group.and_then(|group| scoped(provider, &group));
    clamp(&mut terminal.title, MAX_LABEL_CHARS);
    clamp_some(&mut terminal.cwd, MAX_TEXT_CHARS);
    clamp_some(&mut terminal.agent, MAX_LABEL_CHARS);
    if let Some(foreground) = &mut terminal.foreground {
        clamp(&mut foreground.name, MAX_LABEL_CHARS);
        if let Some(argv) = &mut foreground.argv {
            argv.truncate(MAX_ARGS);
            argv.iter_mut().for_each(|arg| clamp(arg, MAX_TEXT_CHARS));
        }
    }
    if let Some(status) = &mut terminal.status {
        self::status(status);
    }
    Some(terminal)
}

pub(super) fn status(status: &mut Status) {
    clamp_some(&mut status.kind, MAX_LABEL_CHARS);
    clamp_some(&mut status.app, MAX_LABEL_CHARS);
    clamp_some(&mut status.title, MAX_LABEL_CHARS);
    if let Some(msg) = &mut status.msg {
        // One line, as it is drawn and pushed; the words of separate lines stay apart.
        *msg = msg.replace(char::is_control, " ").trim().to_owned();
        clamp(msg, MAX_TEXT_CHARS);
    }
    status.progress = status.progress.map(|progress| progress.min(100));
}

pub(super) fn group(provider: &str, mut group: Group) -> Option<Group> {
    group.id = scoped(provider, &group.id)?;
    provider.clone_into(&mut group.provider);
    group.parent = group.parent.and_then(|parent| scoped(provider, &parent));
    clamp(&mut group.name, MAX_LABEL_CHARS);
    clamp_some(&mut group.cwd, MAX_TEXT_CHARS);
    Some(group)
}

/// A link names a session by ids, which cannot be cut without naming another: one past the bounds
/// is no link.
pub(super) fn linked(linked: LinkedSession) -> Option<LinkedSession> {
    let fits = |id: &str| {
        !id.is_empty() && id.chars().count() <= MAX_LABEL_CHARS && !id.chars().any(char::is_control)
    };
    (fits(&linked.backend) && fits(&linked.session_id)).then_some(linked)
}

pub(super) fn provider(provider: &mut Provider) {
    clamp(&mut provider.label, MAX_LABEL_CHARS);
    clamp_some(&mut provider.detail, MAX_LABEL_CHARS);
}

/// The last `PREVIEW_LINES` lines of a screen down to its last one with text, at most
/// `MAX_PREVIEW_BYTES` from the end, with tabs as spaces and no control characters but the
/// newlines between lines.
pub(super) fn preview(screen: &str) -> String {
    let lines: Vec<String> = screen
        .lines()
        .map(|line| {
            let mut line = line.replace('\t', " ");
            line.retain(|c| !c.is_control());
            line.truncate(line.trim_end().len());
            line
        })
        .collect();
    let used = lines
        .iter()
        .rposition(|line| !line.is_empty())
        .map_or(0, |last| last + 1);
    let mut text = lines[used.saturating_sub(PREVIEW_LINES)..used].join("\n");
    if text.len() > MAX_PREVIEW_BYTES {
        let mut cut = text.len() - MAX_PREVIEW_BYTES;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.drain(..cut);
    }
    text
}

/// Control characters go first: a title is drawn as text, and one escaped character can take six
/// bytes of JSON.
pub(super) fn clamp(text: &mut String, max_chars: usize) {
    if text.chars().any(char::is_control) {
        text.retain(|c| !c.is_control());
    }
    if let Some((at, _)) = text.char_indices().nth(max_chars) {
        text.truncate(at);
    }
}

fn clamp_some(text: &mut Option<String>, max_chars: usize) {
    if let Some(text) = text {
        clamp(text, max_chars);
    }
}
