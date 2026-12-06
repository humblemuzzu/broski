//! Text sent as a paste, the way a terminal app pastes it: bracketed when the program asked for
//! bracketed paste, which only its output says.

const ON: &[u8] = b"\x1b[?2004h";
const OFF: &[u8] = b"\x1b[?2004l";
const START: &str = "\x1b[200~";
const END: &str = "\x1b[201~";

#[derive(Default)]
pub(super) struct PasteMode {
    on: bool,
    /// The end of the last output: a mode switch may be cut across two reads.
    tail: Vec<u8>,
}

impl PasteMode {
    pub(super) fn scan(&mut self, output: &[u8]) {
        let keep = ON.len() - 1;
        let mut tail = std::mem::take(&mut self.tail);
        let mut seam = tail.clone();
        seam.extend_from_slice(&output[..output.len().min(keep)]);
        self.apply(&seam);
        self.apply(output);
        tail.extend_from_slice(&output[output.len().saturating_sub(keep)..]);
        let excess = tail.len().saturating_sub(keep);
        tail.drain(..excess);
        self.tail = tail;
    }

    /// Newlines become the carriage returns a keyboard sends, and inside brackets the text cannot
    /// close the paste early.
    pub(super) fn encode(&self, text: &str) -> Vec<u8> {
        let mut text = text.replace("\r\n", "\r").replace('\n', "\r");
        if !self.on {
            return text.into_bytes();
        }
        while text.contains(END) {
            text = text.replace(END, "");
        }
        format!("{START}{text}{END}").into_bytes()
    }

    fn apply(&mut self, bytes: &[u8]) {
        let last = |pattern: &[u8]| {
            bytes
                .windows(pattern.len())
                .rposition(|window| window == pattern)
        };
        match (last(ON), last(OFF)) {
            (Some(on), Some(off)) => self.on = on > off,
            (Some(_), None) => self.on = true,
            (None, Some(_)) => self.on = false,
            (None, None) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mode_switch_cut_across_reads_is_seen() {
        let mut mode = PasteMode::default();
        mode.scan(b"prompt \x1b[?20");
        assert_eq!(mode.encode("ls"), b"ls");
        mode.scan(b"04h$ ");
        assert_eq!(mode.encode("a\nb"), b"\x1b[200~a\rb\x1b[201~");
        mode.scan(b"\x1b[?2004l");
        assert_eq!(mode.encode("ls"), b"ls");
    }

    #[test]
    fn pasted_text_cannot_end_the_paste() {
        let mut mode = PasteMode::default();
        mode.scan(b"\x1b[?2004h");
        let text = "x\x1b[20\x1b[201~1~y";
        assert_eq!(mode.encode(text), b"\x1b[200~xy\x1b[201~");
    }
}
