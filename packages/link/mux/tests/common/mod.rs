#![allow(dead_code)]

pub mod fake_rex;
pub mod rex_client;
pub mod scripted;

use std::collections::BTreeSet;
use std::future::poll_fn;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use broski_mux::{Downstream, Feed, Next, Settings, Subscription};
use broski_mux_proto::{Event, ServerEvent};
use tokio::time::{timeout, Instant};

pub const WAIT: Duration = Duration::from_secs(10);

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

pub async fn next_item(feed: &mut Box<dyn Feed>) -> Downstream {
    timeout(WAIT, poll_fn(|cx| feed.poll_next(cx)))
        .await
        .expect("the feed went quiet")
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
    let next = timeout(WAIT, poll_fn(|cx| subscription.poll_next(cx)))
        .await
        .expect("no event");
    match next {
        Next::Event(json) => decode(&json),
        Next::Lagged => panic!("the subscription lagged"),
    }
}

pub fn decode(json: &[u8]) -> Event {
    let event: ServerEvent = serde_json::from_slice(json).expect("an event");
    Event::try_from(event).expect("a known event")
}
