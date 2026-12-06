//! One terminal view's updates not handed to the UI yet. Output, resets and sizes stay in the order
//! they came, adjacent output joined into one update; the title and the status are the newest value
//! each, handed over before the stream, and so are the last `MAX_COPIES` copies its programs made. The output it holds is bounded: a UI that stops pulling past
//! `MAX_VIEW_BYTES` loses the whole stream at once, never bytes from its middle, and gets a fresh
//! repaint when it pulls again (`ViewState`).

use std::collections::VecDeque;
use std::sync::Arc;

use broski_mux_proto::Status;
use tokio::sync::Notify;

use super::view::MuxTerminalUpdate;

/// Output a view holds for a UI that is not pulling: more than any provider's repaint (a Broski
/// terminal replays at most 512 KiB), so a UI that pulls keeps up with a reattach.
pub(crate) const MAX_VIEW_BYTES: usize = 1024 * 1024;
/// Copies a view holds for a UI that is not pulling; an older one goes first.
const MAX_COPIES: usize = 4;

pub(crate) enum Item {
    Output(Vec<u8>),
    Reset(u32),
    Size { cols: u16, rows: u16, leads: bool },
    Reattaching,
}

pub(crate) enum Taken {
    Update(MuxTerminalUpdate),
    Wait(Arc<Notify>),
    Finished,
}

pub(crate) struct ViewQueue {
    pub(crate) notify: Arc<Notify>,
    items: VecDeque<Item>,
    bytes: usize,
    title: Option<String>,
    status: Option<Option<Status>>,
    copies: VecDeque<String>,
    end: Option<MuxTerminalUpdate>,
    finished: bool,
}

impl ViewQueue {
    pub(crate) fn new() -> ViewQueue {
        ViewQueue {
            notify: Arc::new(Notify::new()),
            items: VecDeque::new(),
            bytes: 0,
            title: None,
            status: None,
            copies: VecDeque::new(),
            end: None,
            finished: false,
        }
    }

    /// False when the output it holds would pass `MAX_VIEW_BYTES`: the stream is dropped whole.
    pub(crate) fn push(&mut self, item: Item) -> bool {
        if let Item::Output(bytes) = &item {
            if self.bytes + bytes.len() > MAX_VIEW_BYTES {
                self.clear();
                return false;
            }
            self.bytes += bytes.len();
        }
        match (self.items.back_mut(), item) {
            (Some(Item::Output(last)), Item::Output(bytes)) => last.extend_from_slice(&bytes),
            (_, item) => self.items.push_back(item),
        }
        self.notify.notify_one();
        true
    }

    /// What the stream held is superseded: a reattach repaints from a reset.
    pub(crate) fn clear(&mut self) {
        self.items.clear();
        self.bytes = 0;
    }

    pub(crate) fn title(&mut self, title: String) {
        self.title = Some(title);
        self.notify.notify_one();
    }

    pub(crate) fn status(&mut self, status: Option<Status>) {
        self.status = Some(status);
        self.notify.notify_one();
    }

    pub(crate) fn copied(&mut self, text: String) {
        if self.copies.len() == MAX_COPIES {
            self.copies.pop_front();
        }
        self.copies.push_back(text);
        self.notify.notify_one();
    }

    /// The last update: what the stream still holds goes first.
    pub(crate) fn end(&mut self, end: MuxTerminalUpdate) {
        if self.end.is_none() && !self.finished {
            self.end = Some(end);
        }
        self.notify.notify_one();
    }

    pub(crate) fn take(&mut self) -> Taken {
        if self.finished {
            return Taken::Finished;
        }
        if let Some(title) = self.title.take() {
            return Taken::Update(MuxTerminalUpdate::Title { title });
        }
        if let Some(status) = self.status.take() {
            return Taken::Update(MuxTerminalUpdate::Status { status });
        }
        if let Some(text) = self.copies.pop_front() {
            return Taken::Update(MuxTerminalUpdate::Clipboard { text });
        }
        if let Some(item) = self.items.pop_front() {
            return Taken::Update(match item {
                Item::Output(data) => {
                    self.bytes -= data.len();
                    MuxTerminalUpdate::Output { data }
                }
                Item::Reset(history_bytes) => MuxTerminalUpdate::Reset { history_bytes },
                Item::Size { cols, rows, leads } => {
                    MuxTerminalUpdate::SizeControl { cols, rows, leads }
                }
                Item::Reattaching => MuxTerminalUpdate::Reattaching,
            });
        }
        match self.end.take() {
            Some(end) => {
                self.finished = true;
                Taken::Update(end)
            }
            None => Taken::Wait(Arc::clone(&self.notify)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn taken(queue: &mut ViewQueue) -> Option<MuxTerminalUpdate> {
        match queue.take() {
            Taken::Update(update) => Some(update),
            Taken::Wait(_) | Taken::Finished => None,
        }
    }

    #[test]
    fn output_joins_only_between_resets_and_sizes() {
        let mut queue = ViewQueue::new();
        for item in [
            Item::Output(b"a".to_vec()),
            Item::Output(b"b".to_vec()),
            Item::Reset(2),
            Item::Output(b"c".to_vec()),
            Item::Size {
                cols: 80,
                rows: 24,
                leads: false,
            },
            Item::Output(b"d".to_vec()),
            Item::Output(b"e".to_vec()),
        ] {
            assert!(queue.push(item));
        }
        let updates: Vec<MuxTerminalUpdate> = std::iter::from_fn(|| taken(&mut queue)).collect();
        assert_eq!(
            updates,
            vec![
                MuxTerminalUpdate::Output {
                    data: b"ab".to_vec()
                },
                MuxTerminalUpdate::Reset { history_bytes: 2 },
                MuxTerminalUpdate::Output {
                    data: b"c".to_vec()
                },
                MuxTerminalUpdate::SizeControl {
                    cols: 80,
                    rows: 24,
                    leads: false
                },
                MuxTerminalUpdate::Output {
                    data: b"de".to_vec()
                },
            ]
        );
    }

    #[test]
    fn copies_come_before_the_stream_and_only_the_newest_are_kept() {
        let mut queue = ViewQueue::new();
        assert!(queue.push(Item::Output(b"x".to_vec())));
        for n in 0..6 {
            queue.copied(format!("copy {n}"));
        }
        let updates: Vec<MuxTerminalUpdate> = std::iter::from_fn(|| taken(&mut queue)).collect();
        let mut expected: Vec<MuxTerminalUpdate> = (2..6)
            .map(|n| MuxTerminalUpdate::Clipboard {
                text: format!("copy {n}"),
            })
            .collect();
        expected.push(MuxTerminalUpdate::Output {
            data: b"x".to_vec(),
        });
        assert_eq!(updates, expected);
    }

    #[test]
    fn output_past_the_budget_drops_the_whole_stream_and_keeps_the_title() {
        let mut queue = ViewQueue::new();
        queue.title("make".to_owned());
        assert!(queue.push(Item::Reset(0)));
        assert!(queue.push(Item::Output(vec![b'x'; MAX_VIEW_BYTES])));
        assert!(!queue.push(Item::Output(b"y".to_vec())));
        assert_eq!(
            taken(&mut queue),
            Some(MuxTerminalUpdate::Title {
                title: "make".to_owned()
            })
        );
        assert_eq!(taken(&mut queue), None, "nothing of the stream is left");
        assert!(
            queue.push(Item::Output(vec![b'z'; MAX_VIEW_BYTES])),
            "the budget is whole again"
        );
    }
}
