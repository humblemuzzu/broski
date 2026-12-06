//! What a connector reports, put in the hub's shape: ids prefixed with the provider's, and every
//! string and list cut to its bound so one provider cannot grow the state past what fits a message.

use broski_mux_proto::limits::{MAX_ARGS, MAX_LABEL_CHARS, MAX_TEXT_CHARS};
use broski_mux_proto::{Group, Provider, Status, Terminal};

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
    clamp_some(&mut status.msg, MAX_TEXT_CHARS);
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

pub(super) fn provider(provider: &mut Provider) {
    clamp(&mut provider.label, MAX_LABEL_CHARS);
    clamp_some(&mut provider.detail, MAX_LABEL_CHARS);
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
