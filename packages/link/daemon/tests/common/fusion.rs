//! What the fusion tests share: the test's terminal, a phone watching it, and a scenario whose
//! terminal statuses push through the real relay to a local APNs.

use std::sync::Arc;
use std::time::Duration;

use broski_link_daemon::durations::Durations;
use broski_mux::testing::{Job, Scripted};
use broski_mux::ProviderEvent;
use broski_mux_proto::{
    Event, FullState, HelloAnswer, LinkedSession, ProviderCaps, ProviderState, StatusState,
    Terminal,
};
use broski_relay::limits::Limits;
use serde_json::{json, Value};

use super::apns::{ApnsMock, Sent};
use super::mux::{ask, event, result};
use super::phone::Phone;
use super::provider::{scripted, terminal, PROVIDER};
use super::relay::TestRelay;
use super::scenario::{quick_durations, Scenario};
use super::sealed::open_notification;

pub const SILENCE: Duration = Duration::from_millis(600);
pub const ID: &str = "script/t1";

pub fn durations() -> Durations {
    Durations {
        terminal_alert_grace: Duration::from_millis(100),
        reported_memory: Duration::from_millis(1_500),
        ..quick_durations()
    }
}

pub async fn subscribe(phone: &mut Phone) -> FullState {
    let _: HelloAnswer = result(ask(phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    result(ask(phone, 2, "mux.subscribe", json!({"previews": false})).await)
}

/// The next report of the test's terminal that `wanted` accepts.
pub async fn reported(phone: &mut Phone, wanted: impl Fn(&Terminal) -> bool) -> Terminal {
    let Event::TerminalUpserted(upserted) = event(phone, |event| {
        matches!(event, Event::TerminalUpserted(upserted) if upserted.terminal.id == ID && wanted(&upserted.terminal))
    })
    .await
    else {
        unreachable!("only an upsert is taken");
    };
    upserted.terminal
}

pub fn s1() -> LinkedSession {
    LinkedSession {
        backend: "claude-code".into(),
        session_id: "s-1".into(),
    }
}

pub fn in_status(state: StatusState, at_ms: u64) -> impl Fn(&Terminal) -> bool {
    move |terminal| {
        terminal
            .status
            .as_ref()
            .is_some_and(|status| (status.state, status.at_ms) == (state, at_ms))
    }
}

pub struct Pushing {
    pub scenario: Scenario,
    pub apns: ApnsMock,
    pub provider: Arc<Scripted>,
    pub job: Job,
}

impl Pushing {
    pub async fn start(linked: bool) -> Pushing {
        let apns = ApnsMock::start().await;
        let relay = TestRelay::start_with(apns.push_config().await, Limits::default()).await;
        let (provider, sources) = scripted();
        let scenario = Scenario::start_with(relay, durations(), Some(sources)).await;
        let job = Job::start();
        if linked {
            scenario.feed.locate(job.group(), "claude-code", "s-1");
        }
        Pushing {
            scenario,
            apns,
            provider,
            job,
        }
    }

    pub fn terminal(&self, native: &str, state: StatusState, at_ms: u64) -> Terminal {
        terminal(native, Some(self.job.group()), Some((state, at_ms)))
    }

    pub async fn status(&self, state: StatusState, at_ms: u64) {
        let record = self.terminal("t1", state, at_ms);
        self.provider.snapshot(vec![record]).await;
    }

    pub fn opened(&self, sent: &Sent) -> Value {
        open_notification(&sent.data(), &self.scenario.machine)
    }

    /// The provider stops listing anything while it is not connected, as herdr-core does while
    /// its core restarts.
    pub async fn lose_sight(&self) {
        self.provider
            .report(ProviderEvent::State {
                state: ProviderState::NotRunning,
                detail: Some("reconnecting".into()),
                caps: ProviderCaps::default(),
            })
            .await;
        self.provider.snapshot(Vec::new()).await;
    }

    pub async fn regain_sight(&self, terminals: Vec<Terminal>) {
        let caps = ProviderCaps {
            status: true,
            ..ProviderCaps::default()
        };
        self.provider
            .report(ProviderEvent::State {
                state: ProviderState::Connected,
                detail: None,
                caps,
            })
            .await;
        self.provider.snapshot(terminals).await;
    }

    pub async fn switch(&mut self, id: u64, enabled: bool) {
        let params = json!({"provider": PROVIDER, "enabled": enabled});
        let _: Value = result(ask(&mut self.scenario.phone, id, "mux.provider_set", params).await);
    }

    pub async fn stop(self) {
        self.scenario.stop().await;
    }
}
