//! A pane's screen as bytes a fresh emulator draws: tmux never repaints a control client, so the
//! connector asks for the screen (`capture-pane`) and the state around it (`display-message`) in
//! one line, which tmux answers without reading the pane in between, and replays them.

use std::io::Write as _;

use super::server::Cmd;

/// Scrollback replayed above the screen.
const HISTORY_LINES: u32 = 2_000;

const PROBE: &str = "#{pane_width} #{pane_height} #{window_width} #{window_height} \
                     #{window_active} #{session_attached} #{history_size} #{cursor_x} #{cursor_y} \
                     #{cursor_flag} #{alternate_on} #{alternate_saved_x} #{alternate_saved_y} \
                     #{keypad_cursor_flag} #{keypad_flag} #{bracket_paste_flag} #{insert_flag} \
                     #{origin_flag} #{scroll_region_upper} #{scroll_region_lower}";

/// A pane's size, its window's, and the screen state no capture carries.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct Probe {
    pub(super) cols: u16,
    pub(super) rows: u16,
    pub(super) window_cols: u16,
    pub(super) window_rows: u16,
    /// The pane's window is the one its session shows.
    pub(super) window_active: bool,
    /// Clients attached to the pane's session, this one included.
    pub(super) clients: u32,
    history: u32,
    cursor: (u16, u16),
    cursor_visible: bool,
    alternate: bool,
    saved_cursor: (u16, u16),
    cursor_keys: bool,
    keypad: bool,
    bracketed_paste: bool,
    insert: bool,
    origin: bool,
    region: (u16, u16),
}

pub(super) fn probe(pane: u32) -> Cmd {
    Cmd::new(["display-message", "-p", "-t", &format!("%{pane}"), PROBE])
}

/// The probe, the scrollback, the screen, and the main screen kept behind an alternate one.
pub(super) fn capture(pane: u32) -> [Cmd; 4] {
    let target = format!("%{pane}");
    let history = format!("-{HISTORY_LINES}");
    let screen = ["capture-pane", "-p", "-e", "-J", "-t", &target];
    let with = |extra: &[&str]| Cmd::new(screen.iter().chain(extra).copied());
    [
        probe(pane),
        with(&["-S", &history, "-E", "-1"]),
        with(&["-S", "0"]),
        with(&["-a", "-q"]),
    ]
}

impl Probe {
    pub(super) fn parse(line: &[u8]) -> Option<Probe> {
        let values: Vec<u32> = std::str::from_utf8(line)
            .ok()?
            .split(' ')
            .map(str::parse)
            .collect::<Result<_, _>>()
            .ok()?;
        let [cols, rows, window_cols, window_rows, active, clients, history, x, y, visible, alternate, saved_x, saved_y, cursor_keys, keypad, paste, insert, origin, upper, lower] =
            values[..]
        else {
            return None;
        };
        Some(Probe {
            cols: cell(cols),
            rows: cell(rows),
            window_cols: cell(window_cols),
            window_rows: cell(window_rows),
            window_active: active == 1,
            clients,
            history,
            cursor: (cell(x), cell(y)),
            cursor_visible: visible == 1,
            alternate: alternate == 1,
            saved_cursor: (cell(saved_x), cell(saved_y)),
            cursor_keys: cursor_keys == 1,
            keypad: keypad == 1,
            bracketed_paste: paste == 1,
            insert: insert == 1,
            origin: origin == 1,
            region: (cell(upper), cell(lower)),
        })
    }
}

/// tmux sizes stay under 10,000; a larger value saturates rather than wrapping.
fn cell(value: u32) -> u16 {
    u16::try_from(value).unwrap_or(u16::MAX)
}

/// The replay of `capture`'s answer. A capture has no cursor and no modes, so they follow it.
pub(super) fn paint(
    probe: &Probe,
    history: &[Vec<u8>],
    screen: &[Vec<u8>],
    main: &[Vec<u8>],
) -> Vec<u8> {
    let mut out = Vec::new();
    let history = if probe.history == 0 { &[][..] } else { history };
    if probe.alternate {
        lines(&mut out, history.iter().chain(main));
        position(&mut out, probe.saved_cursor);
        out.extend_from_slice(b"\x1b[?1049h\x1b[H");
        lines(&mut out, screen.iter());
    } else {
        lines(&mut out, history.iter().chain(screen));
    }
    out.extend_from_slice(b"\x1b[0m");
    modes(&mut out, probe);
    out
}

fn lines<'a>(out: &mut Vec<u8>, lines: impl Iterator<Item = &'a Vec<u8>>) {
    for (index, line) in lines.enumerate() {
        if index > 0 {
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(line);
    }
}

/// The scroll region first: setting it homes the cursor.
fn modes(out: &mut Vec<u8>, probe: &Probe) {
    let (upper, lower) = probe.region;
    if upper != 0 || lower.saturating_add(1) != probe.rows {
        write!(out, "\x1b[{};{}r", upper + 1, lower.saturating_add(1)).expect("a Vec");
    }
    let (x, y) = probe.cursor;
    if probe.origin {
        out.extend_from_slice(b"\x1b[?6h");
        position(out, (x, y.saturating_sub(upper)));
    } else {
        position(out, (x, y));
    }
    let flags: [(bool, &[u8]); 5] = [
        (probe.insert, b"\x1b[4h"),
        (probe.cursor_keys, b"\x1b[?1h"),
        (probe.keypad, b"\x1b="),
        (probe.bracketed_paste, b"\x1b[?2004h"),
        (!probe.cursor_visible, b"\x1b[?25l"),
    ];
    for (on, sequence) in flags {
        if on {
            out.extend_from_slice(sequence);
        }
    }
}

fn position(out: &mut Vec<u8>, (x, y): (u16, u16)) {
    write!(out, "\x1b[{};{}H", y.saturating_add(1), x.saturating_add(1)).expect("a Vec");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines_of(text: &[&str]) -> Vec<Vec<u8>> {
        text.iter().map(|line| line.as_bytes().to_vec()).collect()
    }

    #[test]
    fn the_screen_follows_its_history_and_the_cursor_and_modes_follow_the_screen() {
        let probe = Probe::parse(b"20 3 20 3 1 2 1 2 2 1 0 0 0 1 0 1 0 0 0 2").expect("a probe");
        let painted = paint(
            &probe,
            &lines_of(&["old"]),
            &lines_of(&["$ ls", "a b", "$ "]),
            &lines_of(&["stale"]),
        );
        assert_eq!(
            painted,
            b"old\r\n$ ls\r\na b\r\n$ \x1b[0m\x1b[3;3H\x1b[?1h\x1b[?2004h".to_vec()
        );
    }

    #[test]
    fn an_alternate_screen_is_drawn_over_the_main_one() {
        let probe = Probe::parse(b"20 2 20 2 1 1 0 1 1 0 1 4 1 0 0 0 0 0 0 1").expect("a probe");
        let painted = paint(
            &probe,
            &lines_of(&["not history"]),
            &lines_of(&["vim", "~"]),
            &lines_of(&["$ vim", ""]),
        );
        assert_eq!(
            painted,
            b"$ vim\r\n\x1b[2;5H\x1b[?1049h\x1b[Hvim\r\n~\x1b[0m\x1b[2;2H\x1b[?25l".to_vec()
        );
    }

    #[test]
    fn a_probe_with_a_missing_or_extra_field_is_refused() {
        assert_eq!(Probe::parse(b"80 24"), None);
        let extra = b"20 2 20 2 1 1 0 1 1 0 1 4 1 0 0 0 0 0 0 1 9";
        assert_eq!(Probe::parse(extra), None);
    }
}
