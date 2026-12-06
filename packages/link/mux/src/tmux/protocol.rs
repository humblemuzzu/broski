//! tmux's control mode, one line at a time (tmux(1), CONTROL MODE). Outside a reply block a line
//! is a notification; inside one, every line is the reply's until the `%end` or `%error` that
//! repeats its `%begin`'s time, number and flags, so a reply line that only looks like an end
//! never closes it.

/// `%begin <time> <number> <flags>`: flags is 1 for a command this client sent, 0 for one tmux
/// ran on its own (the attach itself, a hook).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Guard {
    time: u64,
    number: u64,
    pub(super) ours: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Notification {
    Begin(Guard),
    /// A pane's bytes, unescaped. One write of the program may arrive over several of these.
    Output {
        pane: u32,
        bytes: Vec<u8>,
    },
    /// tmux stopped sending a pane's output to this client: it fell `pause-after` behind.
    Pause(u32),
    /// The pane's output flows again, from where the pane is now: what came between is lost.
    Continue(u32),
    LayoutChange(u32),
    /// Windows or sessions were added, closed or renamed.
    Structure,
    SessionChanged(u32),
    Exit,
    Other,
}

/// Whether `line` ends the block `guard` opened, and if so whether with an error.
pub(super) fn closes(line: &[u8], guard: &Guard) -> Option<bool> {
    let (error, rest) = if let Some(rest) = line.strip_prefix(b"%end ") {
        (false, rest)
    } else {
        (true, line.strip_prefix(b"%error ")?)
    };
    (parse_guard(rest)? == *guard).then_some(error)
}

pub(super) fn notification(line: &[u8]) -> Notification {
    let (name, rest) = split_word(line);
    match name {
        b"%begin" => parse_guard(rest).map_or(Notification::Other, Notification::Begin),
        b"%output" => output(rest).unwrap_or(Notification::Other),
        b"%extended-output" => extended_output(rest).unwrap_or(Notification::Other),
        b"%pause" => id(rest, b'%').map_or(Notification::Other, Notification::Pause),
        b"%continue" => id(rest, b'%').map_or(Notification::Other, Notification::Continue),
        b"%layout-change" => {
            id(split_word(rest).0, b'@').map_or(Notification::Other, Notification::LayoutChange)
        }
        b"%session-changed" => {
            id(split_word(rest).0, b'$').map_or(Notification::Other, Notification::SessionChanged)
        }
        b"%window-add"
        | b"%window-close"
        | b"%window-renamed"
        | b"%unlinked-window-add"
        | b"%unlinked-window-close"
        | b"%unlinked-window-renamed"
        | b"%window-pane-changed"
        | b"%session-window-changed"
        | b"%session-renamed"
        | b"%sessions-changed" => Notification::Structure,
        b"%exit" => Notification::Exit,
        _ => Notification::Other,
    }
}

/// `%output %<pane> <value>`.
fn output(rest: &[u8]) -> Option<Notification> {
    let (pane, value) = split_word(rest);
    Some(Notification::Output {
        pane: id(pane, b'%')?,
        bytes: unescape(value),
    })
}

/// `%extended-output %<pane> <age> … : <value>`: arguments up to a lone `:` are for later tmux.
fn extended_output(rest: &[u8]) -> Option<Notification> {
    let (pane, rest) = split_word(rest);
    let colon = rest.windows(3).position(|w| w == b" : ")?;
    Some(Notification::Output {
        pane: id(pane, b'%')?,
        bytes: unescape(&rest[colon + 3..]),
    })
}

/// A byte below 0x20 and a backslash arrive as `\ooo`; every other byte as itself.
pub(super) fn unescape(value: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(value.len());
    let mut at = 0;
    while at < value.len() {
        if let Some(byte) = octal(&value[at..]) {
            bytes.push(byte);
            at += 4;
        } else {
            bytes.push(value[at]);
            at += 1;
        }
    }
    bytes
}

fn octal(escape: &[u8]) -> Option<u8> {
    let [b'\\', a, b, c, ..] = *escape else {
        return None;
    };
    let digit = |d: u8| (b'0'..=b'7').contains(&d).then(|| u32::from(d - b'0'));
    u8::try_from(digit(a)? * 64 + digit(b)? * 8 + digit(c)?).ok()
}

fn parse_guard(rest: &[u8]) -> Option<Guard> {
    let mut words = rest.split(|&byte| byte == b' ');
    let mut number = || std::str::from_utf8(words.next()?).ok()?.parse::<u64>().ok();
    let guard = Guard {
        time: number()?,
        number: number()?,
        ours: number()? == 1,
    };
    words.next().is_none().then_some(guard)
}

/// `%12` with `sigil` `%` is 12; tmux's ids are `%` panes, `@` windows and `$` sessions.
pub(super) fn id(word: &[u8], sigil: u8) -> Option<u32> {
    std::str::from_utf8(word.strip_prefix(&[sigil])?)
        .ok()?
        .parse()
        .ok()
}

fn split_word(line: &[u8]) -> (&[u8], &[u8]) {
    match line.iter().position(|&byte| byte == b' ') {
        Some(space) => (&line[..space], &line[space + 1..]),
        None => (line, &[]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_unescaped_byte_for_byte() {
        let line = b"%output %3 a\\033[1m\\134 \\015\\012\xf0\x9f\\";
        assert_eq!(
            notification(line),
            Notification::Output {
                pane: 3,
                bytes: b"a\x1b[1m\\ \r\n\xf0\x9f\\".to_vec(),
            }
        );
        let extended = b"%extended-output %12 40 : x : y";
        assert_eq!(
            notification(extended),
            Notification::Output {
                pane: 12,
                bytes: b"x : y".to_vec(),
            }
        );
    }

    #[test]
    fn a_block_ends_only_with_its_own_guard() {
        let Notification::Begin(guard) = notification(b"%begin 1796532140 321 1") else {
            panic!("a begin");
        };
        assert!(guard.ours);
        assert_eq!(closes(b"%end 1796532140 321 1", &guard), Some(false));
        assert_eq!(closes(b"%error 1796532140 321 1", &guard), Some(true));
        assert_eq!(closes(b"%end 1796532140 322 1", &guard), None);
        assert_eq!(closes(b"%end 1796532140 321 1 x", &guard), None);
        let Notification::Begin(attach) = notification(b"%begin 1796532140 319 0") else {
            panic!("a begin");
        };
        assert!(!attach.ours);
    }

    #[test]
    fn notifications_name_their_pane_window_or_session() {
        assert_eq!(notification(b"%pause %7"), Notification::Pause(7));
        assert_eq!(notification(b"%continue %7"), Notification::Continue(7));
        assert_eq!(
            notification(b"%layout-change @2 b25d,80x24,0,0,1 b25d,80x24,0,0,1 *"),
            Notification::LayoutChange(2)
        );
        assert_eq!(
            notification(b"%session-changed $4 work"),
            Notification::SessionChanged(4)
        );
        assert_eq!(
            notification(b"%window-renamed @1 vim"),
            Notification::Structure
        );
        assert_eq!(notification(b"%exit detached"), Notification::Exit);
        assert_eq!(notification(b"%message hi"), Notification::Other);
    }
}
