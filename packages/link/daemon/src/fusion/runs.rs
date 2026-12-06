//! The sessions the bridge alerts about itself, now or a moment ago: the `link_runs` entries it
//! marks `observed` (sessions its core has open, whose asks and ends it pushes), and those that left
//! the list within `memory`. A terminal's alert about such a session would be its second. A session
//! the list names only from its catalog is no reason to keep quiet: the bridge pushes nothing for it.

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use tokio::time::Instant;

/// Sessions remembered as ended at once, past which the oldest go first.
const MAX_ENDED: usize = 512;

type Key = (String, String);

pub struct RecentRuns {
    memory: Duration,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    live: HashSet<Key>,
    ended: HashMap<Key, Instant>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    backend: String,
    session_id: String,
    #[serde(default)]
    observed: bool,
}

#[derive(Deserialize)]
struct Frame {
    runs: Vec<Entry>,
}

impl RecentRuns {
    pub fn new(memory: Duration) -> RecentRuns {
        RecentRuns {
            memory,
            state: Mutex::default(),
        }
    }

    /// One `link_runs` snapshot from the bridge.
    pub fn observe(&self, value: &Value, now: Instant) {
        let Ok(frame) = Frame::deserialize(value) else {
            return;
        };
        let live: HashSet<Key> = frame
            .runs
            .into_iter()
            .filter(|entry| entry.observed)
            .map(|entry| (entry.backend, entry.session_id))
            .collect();
        let mut state = self.lock();
        let gone: Vec<Key> = state.live.difference(&live).cloned().collect();
        state.end(gone, now);
        for key in &live {
            state.ended.remove(key);
        }
        state.live = live;
        state.prune(now, self.memory);
    }

    /// The feed closed: what the bridge reported is not current any more, only recent.
    pub fn forget(&self, now: Instant) {
        let mut state = self.lock();
        let gone: Vec<Key> = state.live.drain().collect();
        state.end(gone, now);
        state.prune(now, self.memory);
    }

    pub fn reported(&self, backend: &str, session: &str, now: Instant) -> bool {
        let key = (backend.to_owned(), session.to_owned());
        let state = self.lock();
        state.live.contains(&key)
            || state
                .ended
                .get(&key)
                .is_some_and(|ended| now.saturating_duration_since(*ended) < self.memory)
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl State {
    fn end(&mut self, keys: Vec<Key>, now: Instant) {
        for key in keys {
            self.ended.insert(key, now);
        }
    }

    fn prune(&mut self, now: Instant, memory: Duration) {
        self.ended
            .retain(|_, ended| now.saturating_duration_since(*ended) < memory);
        while self.ended.len() > MAX_ENDED {
            let Some(oldest) = self
                .ended
                .iter()
                .min_by_key(|(_, ended)| **ended)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.ended.remove(&oldest);
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const MEMORY: Duration = Duration::from_secs(15);

    fn runs(entries: &[(&str, bool)]) -> Value {
        let runs: Vec<Value> = entries
            .iter()
            .map(|(session, observed)| {
                json!({"backend": "pi", "sessionId": session, "phase": "working", "observed": observed})
            })
            .collect();
        json!({"type": "link_runs", "runs": runs, "at": 0})
    }

    #[test]
    fn a_session_is_reported_while_observed_and_for_its_memory_after_it_leaves() {
        let recent = RecentRuns::new(MEMORY);
        let start = Instant::now();
        recent.observe(&runs(&[("s-1", true), ("s-2", false)]), start);
        assert!(recent.reported("pi", "s-1", start));
        assert!(
            !recent.reported("pi", "s-2", start),
            "a run the bridge knows only from its catalog gets no alert of the bridge's"
        );

        let left = start + Duration::from_secs(1);
        recent.observe(&runs(&[]), left);
        assert!(recent.reported("pi", "s-1", left + MEMORY - Duration::from_millis(1)));
        assert!(!recent.reported("pi", "s-1", left + MEMORY));
    }

    #[test]
    fn a_closed_feed_leaves_what_it_reported_recent_and_no_longer_live() {
        let recent = RecentRuns::new(MEMORY);
        let start = Instant::now();
        recent.observe(&runs(&[("s-1", true)]), start);
        recent.forget(start);
        assert!(recent.reported("pi", "s-1", start + Duration::from_secs(1)));
        assert!(!recent.reported("pi", "s-1", start + MEMORY));
    }
}
