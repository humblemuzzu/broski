use std::collections::BTreeMap;

use super::*;

const KEYS: u32 = STREAM_MUX_CTRL;
const WINDOW: usize = 16 * 1024 * 1024;

/// A link with a real unacked window, counted per stream, that also pushes back on demand, is not
/// up yet, or refuses one message.
struct FakeLink {
    delivered: Vec<(u32, String)>,
    unacked: BTreeMap<u32, usize>,
    limit: usize,
    window_closed: bool,
    refuse: Option<u32>,
    not_ready: bool,
    poison: bool,
}

impl Default for FakeLink {
    fn default() -> FakeLink {
        FakeLink {
            delivered: Vec::new(),
            unacked: BTreeMap::new(),
            limit: WINDOW,
            window_closed: false,
            refuse: None,
            not_ready: false,
            poison: false,
        }
    }
}

impl Sink for FakeLink {
    fn send(&mut self, stream: u32, bytes: &[u8]) -> Result<(), LinkError> {
        if std::mem::take(&mut self.poison) {
            return Err(LinkError::Closed);
        }
        if self.not_ready {
            return Err(LinkError::NoSession);
        }
        let pending = self.unacked.values().sum();
        let full = pending + bytes.len() > self.limit;
        if self.window_closed || full || self.refuse == Some(stream) {
            return Err(LinkError::Proto(proto::Error::Backpressure {
                pending,
                limit: self.limit,
            }));
        }
        *self.unacked.entry(stream).or_default() += bytes.len();
        let text = String::from_utf8_lossy(&bytes[..bytes.len().min(16)]).into_owned();
        self.delivered.push((stream, text));
        Ok(())
    }

    fn unacked_on(&self, stream: u32) -> usize {
        self.unacked.get(&stream).copied().unwrap_or(0)
    }
}

impl FakeLink {
    fn texts(&self) -> Vec<&str> {
        self.delivered
            .iter()
            .map(|(_, text)| text.as_str())
            .collect()
    }
}

fn ready() -> OutboundQueue {
    let mut queue = OutboundQueue::default();
    queue.set_ready(true);
    queue
}

fn len(queue: &OutboundQueue) -> usize {
    queue.tiers.iter().map(VecDeque::len).sum()
}

fn bytes(queue: &OutboundQueue) -> usize {
    queue.bytes.iter().sum()
}

#[test]
fn a_closed_window_keeps_every_message_in_order_until_it_opens() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.window_closed = true;
    for text in ["one", "two", "three"] {
        queue.push(1, text.into(), None).expect("queued");
        assert!(queue.pump(&mut link).is_empty(), "nothing was shed");
    }
    assert!(link.delivered.is_empty());
    assert_eq!(len(&queue), 3);

    link.window_closed = false;
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["one", "two", "three"]);
    assert_eq!(bytes(&queue), 0);
}

#[test]
fn a_message_sent_while_the_window_is_closed_waits_behind_the_others() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.window_closed = true;
    queue.push(1, "first".into(), None).expect("queued");
    queue.push(1, "second".into(), None).expect("queued");
    queue.pump(&mut link);
    link.window_closed = false;
    queue.push(1, "third".into(), None).expect("queued");
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["first", "second", "third"]);
}

#[test]
fn nothing_leaves_before_a_session_is_ready() {
    let (mut queue, mut link) = (OutboundQueue::default(), FakeLink::default());
    queue.push(1, "early".into(), None).expect("queued");
    queue.push(KEYS, "key".into(), None).expect("queued");
    queue.pump(&mut link);
    assert!(link.delivered.is_empty());
    queue.set_ready(true);
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["key", "early"]);
}

#[test]
fn a_full_queue_refuses_the_newest_send() {
    let mut queue = ready();
    queue
        .push(1, vec![0; OUTBOUND_QUEUE_MAX], None)
        .expect("exactly the bound fits");
    assert_eq!(
        queue.push(1, b"one byte too many".to_vec(), None),
        Err(SendFailure::QueueFull)
    );
    assert_eq!(len(&queue), 1);
}

#[test]
fn a_message_larger_than_the_queue_could_ever_hold_is_refused_at_once() {
    let mut queue = ready();
    assert_eq!(
        queue.push(1, vec![0; OUTBOUND_QUEUE_MAX + 1], Some("req_4".into())),
        Err(SendFailure::TooLarge)
    );
    assert_eq!(
        queue.push(KEYS, vec![0; PRIORITY_QUEUE_MAX + 1], None),
        Err(SendFailure::TooLarge)
    );
    assert_eq!(len(&queue), 0);
}

#[test]
fn a_refused_message_is_dropped_alone_with_its_tag_not_as_a_barrier() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.poison = true;
    queue
        .push(1, "poisoned".into(), Some("req_9".into()))
        .expect("queued");
    queue.push(1, "after".into(), None).expect("queued");
    assert_eq!(queue.pump(&mut link), [Some("req_9".to_owned())]);
    assert_eq!(link.texts(), ["after"]);
    assert_eq!(bytes(&queue), 0);
}

#[test]
fn a_link_that_is_not_up_yet_holds_messages_instead_of_refusing_them() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.not_ready = true;
    queue.push(1, "waits".into(), None).expect("queued");
    assert!(queue.pump(&mut link).is_empty());
    assert_eq!(len(&queue), 1);
    link.not_ready = false;
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["waits"]);
}

#[test]
fn control_goes_first_and_a_reset_reports_every_dropped_message_by_tier() {
    let (mut queue, mut link) = (OutboundQueue::default(), FakeLink::default());
    queue
        .push(1, "aa".into(), Some("a".into()))
        .expect("queued");
    queue
        .push(KEYS, "k".into(), Some("k".into()))
        .expect("queued");
    queue.push(1, "bbb".into(), None).expect("queued");
    queue.push_front(0, "hello".into());
    assert_eq!(bytes(&queue), 11);
    assert_eq!(
        queue.reset(),
        [None, Some("k".to_owned()), Some("a".to_owned()), None]
    );
    assert_eq!(bytes(&queue), 0);
    assert!(queue.reset().is_empty(), "an empty reset reports nothing");

    queue.push(1, "bridge".into(), None).expect("queued");
    queue.push(0, "notify".into(), None).expect("queued");
    queue.push_front(0, "push".into());
    queue.push_front(0, "hello".into());
    queue.set_ready(true);
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["hello", "push", "notify", "bridge"]);
}

#[test]
fn a_keystroke_goes_before_a_bulk_backlog() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.window_closed = true;
    queue
        .push(STREAM_BRIDGE, "bridge".into(), None)
        .expect("queued");
    queue
        .push(STREAM_MUX_DATA, "upload".into(), None)
        .expect("queued");
    queue.push(KEYS, "key".into(), None).expect("queued");
    queue.pump(&mut link);
    link.window_closed = false;
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["key", "bridge", "upload"]);
}

#[test]
fn a_blocked_tier_does_not_hold_up_the_others() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.refuse = Some(KEYS);
    queue.push(KEYS, "key".into(), None).expect("queued");
    queue.push(0, "control".into(), None).expect("queued");
    queue
        .push(STREAM_BRIDGE, "bridge".into(), None)
        .expect("queued");
    assert!(queue.pump(&mut link).is_empty());
    assert_eq!(link.texts(), ["control", "bridge"]);

    link.refuse = None;
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["control", "bridge", "key"]);
}

#[test]
fn bulk_waits_unreported_at_its_window_while_keystrokes_still_go() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.unacked.insert(STREAM_BRIDGE, BULK_WINDOW - 10);
    queue
        .push(STREAM_SCREEN, vec![b's'; 11], None)
        .expect("queued");
    queue.push(KEYS, "key".into(), None).expect("queued");
    assert!(queue.pump(&mut link).is_empty(), "nothing is refused");
    assert_eq!(link.texts(), ["key"]);
    assert_eq!(len(&queue), 1, "the bulk message is still queued");

    link.unacked.clear();
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["key", "sssssssssss"]);
}

#[test]
fn a_bulk_flood_neither_refuses_a_keystroke_nor_holds_it_back() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    let chunk = 16 * 1024;
    while queue.push(STREAM_MUX_DATA, vec![b'd'; chunk], None).is_ok() {}
    assert_eq!(
        queue.push(STREAM_BRIDGE, vec![b'b'; chunk], None),
        Err(SendFailure::QueueFull)
    );
    queue
        .push(KEYS, "key".into(), None)
        .expect("a full bulk tier refuses no keystroke");

    assert!(queue.pump(&mut link).is_empty());
    assert_eq!(link.texts()[0], "key", "the keystroke left first");
    let bulk = link.unacked_on(STREAM_MUX_DATA);
    assert!(bulk <= BULK_WINDOW && bulk + chunk > BULK_WINDOW);
    assert!(len(&queue) > 0, "the rest of the bulk waits for acks");

    queue.push(KEYS, "next".into(), None).expect("queued");
    queue.pump(&mut link);
    assert_eq!(
        link.texts().last(),
        Some(&"next"),
        "bulk left the window to it"
    );
}

#[test]
fn a_bulk_message_larger_than_its_window_goes_alone() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.unacked.insert(STREAM_SCREEN, 10);
    queue
        .push(STREAM_BRIDGE, vec![b'l'; 2 * BULK_WINDOW], None)
        .expect("queued");
    queue
        .push(STREAM_BRIDGE, "small".into(), None)
        .expect("queued");
    assert!(queue.pump(&mut link).is_empty());
    assert!(
        link.delivered.is_empty(),
        "it waits for every bulk message before it"
    );

    link.unacked.clear();
    queue.pump(&mut link);
    assert_eq!(
        link.delivered.len(),
        1,
        "nothing follows it into the window"
    );
    link.unacked.clear();
    queue.pump(&mut link);
    assert_eq!(link.texts().last(), Some(&"small"));
}

/// Typing keeps a keystroke unacked over every round trip, so the link is never empty; bulk is
/// gated on bulk alone, or a message larger than its window would never leave.
#[test]
fn keystrokes_in_flight_never_hold_back_a_bulk_message_larger_than_its_window() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.unacked.insert(KEYS, 10);
    link.unacked.insert(STREAM_CONTROL, 200);
    queue
        .push(STREAM_BRIDGE, vec![b'l'; 2 * BULK_WINDOW], None)
        .expect("queued");
    queue.push(KEYS, "key".into(), None).expect("queued");
    assert!(queue.pump(&mut link).is_empty());
    assert_eq!(link.texts(), ["key", "llllllllllllllll"]);
    assert_eq!(len(&queue), 0);
}

#[test]
fn every_stream_keeps_its_order_inside_its_tier() {
    let (mut queue, mut link) = (ready(), FakeLink::default());
    link.window_closed = true;
    let sends = [
        (STREAM_BRIDGE, "b1"),
        (KEYS, "k1"),
        (STREAM_MUX_DATA, "d1"),
        (STREAM_SCREEN, "s1"),
        (KEYS, "k2"),
        (STREAM_BRIDGE, "b2"),
        (STREAM_MUX_DATA, "d2"),
    ];
    for (stream, text) in sends {
        queue.push(stream, text.into(), None).expect("queued");
    }
    queue.pump(&mut link);
    link.window_closed = false;
    queue.pump(&mut link);
    assert_eq!(link.texts(), ["k1", "k2", "b1", "d1", "s1", "b2", "d2"]);
}
