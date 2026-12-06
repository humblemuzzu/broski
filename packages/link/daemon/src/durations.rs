use std::time::Duration;

/// Every window the push, letter, feed, session and keep-awake paths run on. Tests shrink these
/// instead of waiting them out.
#[derive(Clone, Copy, Debug)]
pub struct Durations {
    pub push_debounce: Duration,
    pub keep_awake_check: Duration,
    pub keep_awake_max: Duration,
    pub letter_ttl: Duration,
    pub letter_future_skew: Duration,
    pub letter_wait: Duration,
    pub feed_ping: Duration,
    pub feed_pong: Duration,
    pub feed_retry_min: Duration,
    pub feed_retry_max: Duration,
    pub bridge_letter_hold: Duration,
    pub session_idle: Duration,
    pub sleep_grace: Duration,
    /// How long a new connection may take to finish the Noise handshake before it is closed, on
    /// the LAN and on a relay channel alike.
    pub handshake_timeout: Duration,
    /// The unix connect plus the websocket upgrade, for the session socket and the feed.
    pub dial_timeout: Duration,
    /// How long a terminal's alert waits before it goes, so the bridge's report of the same moment
    /// (its `link_runs`) is in first.
    pub terminal_alert_grace: Duration,
    /// How long after the bridge stopped reporting a session a terminal still keeps quiet about
    /// it: past the bridge's own `done`, which follows 5 s after the run ends.
    pub reported_memory: Duration,
}

impl Default for Durations {
    fn default() -> Self {
        Durations {
            push_debounce: Duration::from_secs(60),
            keep_awake_check: Duration::from_secs(60),
            keep_awake_max: Duration::from_secs(8 * 3600),
            letter_ttl: Duration::from_secs(24 * 3600),
            letter_future_skew: Duration::from_secs(5 * 60),
            letter_wait: Duration::from_secs(10),
            feed_ping: Duration::from_secs(30),
            feed_pong: Duration::from_secs(5),
            feed_retry_min: Duration::from_millis(250),
            feed_retry_max: Duration::from_secs(5),
            bridge_letter_hold: Duration::from_secs(30),
            session_idle: Duration::from_secs(600),
            sleep_grace: Duration::from_secs(2),
            handshake_timeout: Duration::from_secs(10),
            dial_timeout: Duration::from_secs(5),
            terminal_alert_grace: Duration::from_secs(2),
            reported_memory: Duration::from_secs(15),
        }
    }
}
