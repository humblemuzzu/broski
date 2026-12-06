#![allow(dead_code)]

pub mod broski;
pub mod fake_herdr;
pub mod fake_rex;
pub mod rex_client;
pub mod scripted;
pub mod tmux;

use std::collections::BTreeSet;
use std::future::poll_fn;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use broski_mux::{
    Downstream, Feed, MuxHub, Next, Settings, Subscription, UploadDir, UploadRequest,
};
use broski_mux_proto::limits::MAX_DATA_BYTES;
use broski_mux_proto::{
    Event, FullState, Preview, ReplyError, Resize, ServerEvent, SizeControl, Uploaded,
};
use tokio::time::{sleep, timeout, Instant};

pub const WAIT: Duration = Duration::from_secs(10);

/// Where a test's hub starts a terminal made with no folder.
pub fn home() -> PathBuf {
    std::env::temp_dir()
}

/// The daemon's upload folder for a hub nothing is uploaded through the folder of; a test that
/// uploads into a tmux or Broski terminal brings a folder of its own.
pub fn unused_uploads() -> UploadDir {
    UploadDir::new(std::env::temp_dir().join("broski-mux-tests-unused-uploads"))
}

/// Settings kept in memory, shared with the test that reads what the hub saved.
#[derive(Clone, Default)]
pub struct MemorySettings(pub Arc<Mutex<BTreeSet<String>>>);

impl Settings for MemorySettings {
    fn load(&self) -> BTreeSet<String> {
        self.0.lock().expect("settings").clone()
    }

    fn save(&self, disabled: &BTreeSet<String>) {
        *self.0.lock().expect("settings") = disabled.clone();
    }
}

/// `bytes` uploaded into `terminal` through the hub, in the pieces a phone's frames carry.
pub async fn upload(
    hub: &MuxHub,
    terminal: &str,
    name: &str,
    bytes: &[u8],
) -> Result<Uploaded, ReplyError> {
    let request = UploadRequest {
        name: name.to_owned(),
        size: bytes.len() as u64,
    };
    let mut upload = hub.upload(terminal, request).await?;
    for piece in bytes.chunks(MAX_DATA_BYTES) {
        upload.write(piece).await?;
    }
    upload.finish().await
}

pub async fn next_item(feed: &mut Box<dyn Feed>) -> Downstream {
    timeout(WAIT, poll_fn(|cx| feed.poll_next(cx)))
        .await
        .expect("the feed went quiet")
}

/// Every item the feed has until it is quiet for `quiet`.
pub async fn gather(feed: &mut Box<dyn Feed>, quiet: Duration) -> Vec<Downstream> {
    let mut items = Vec::new();
    while let Ok(item) = timeout(quiet, poll_fn(|cx| feed.poll_next(cx))).await {
        items.push(item);
    }
    items
}

pub fn size_of(item: &Downstream) -> Option<SizeControl> {
    match item {
        Downstream::SizeControl(size) => Some(*size),
        _ => None,
    }
}

/// The next size the feed tells of that is `wanted`.
pub async fn size_until(
    feed: &mut Box<dyn Feed>,
    wanted: impl Fn(&SizeControl) -> bool,
) -> SizeControl {
    let deadline = Instant::now() + WAIT;
    loop {
        let item = timeout(
            deadline.saturating_duration_since(Instant::now()),
            poll_fn(|cx| feed.poll_next(cx)),
        )
        .await
        .expect("no such size");
        if let Some(size) = size_of(&item).filter(|size| wanted(size)) {
            return size;
        }
    }
}

/// A phone's grid, with 8×16 px cells.
pub fn grid(cols: u16, rows: u16) -> Resize {
    Resize {
        cols,
        rows,
        cell_w_px: 8,
        cell_h_px: 16,
    }
}

/// The hub's state once `done` holds of it.
pub async fn state_until(hub: &MuxHub, what: &str, done: impl Fn(&FullState) -> bool) -> FullState {
    let deadline = Instant::now() + WAIT;
    loop {
        let (state, _) = hub.subscribe();
        if done(&state) {
            return state;
        }
        assert!(Instant::now() < deadline, "never {what}");
        sleep(Duration::from_millis(20)).await;
    }
}

/// Output read until `needle` appears; panics on a close before it.
pub async fn read_until(feed: &mut Box<dyn Feed>, needle: &str) -> String {
    let deadline = Instant::now() + WAIT;
    let mut seen = Vec::new();
    loop {
        let item = timeout(
            deadline.saturating_duration_since(Instant::now()),
            poll_fn(|cx| feed.poll_next(cx)),
        )
        .await
        .unwrap_or_else(|_| panic!("no {needle:?} in {:?}", String::from_utf8_lossy(&seen)));
        match item {
            Downstream::Output(bytes) => seen.extend_from_slice(&bytes),
            Downstream::Closed(closed) => panic!("closed ({closed:?}) before {needle:?}"),
            Downstream::Reset(_) | Downstream::SizeControl(_) => {}
        }
        let text = String::from_utf8_lossy(&seen);
        if text.contains(needle) {
            return text.into_owned();
        }
    }
}

pub async fn next_event(subscription: &mut Subscription) -> Event {
    let next = timeout(WAIT, poll_fn(|cx| subscription.poll_next(cx, |_| true)))
        .await
        .expect("no event");
    match next {
        Next::Event(json) => decode(&json),
        Next::Lagged => panic!("the subscription lagged"),
    }
}

/// The next `previews` event's previews, skipping the events before it.
pub async fn next_previews(subscription: &mut Subscription) -> Vec<Preview> {
    loop {
        if let Event::Previews(previews) = next_event(subscription).await {
            return previews.previews;
        }
    }
}

pub fn decode(json: &[u8]) -> Event {
    let event: ServerEvent = serde_json::from_slice(json).expect("an event");
    Event::try_from(event).expect("a known event")
}
