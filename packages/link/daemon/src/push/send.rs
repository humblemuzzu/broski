//! Sealing a push for each device that wants it and handing it to the relay: what the bridge's
//! alerts, the terminals' alerts and the dialog watcher share.

use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::Instant;
use tracing::warn;

use super::{keys, policy, seal, Event, Resolved};
use crate::device::{short, DeviceRecord};
use crate::relay::{PushRequest, RelayCommand};
use crate::store::Store;

/// The machine's side of a push: who it is, who is registered, and the relay that carries it.
pub struct Pusher<'a> {
    pub machine_id: &'a str,
    pub store: &'a Store,
    pub relay: &'a mpsc::Sender<RelayCommand>,
}

/// How a push is labelled for the relay.
pub struct Alert {
    pub kind: &'static str,
    pub collapse: String,
    pub priority: &'static str,
}

impl Pusher<'_> {
    /// Pushes `event` to every device that wants it, unless `debounce` already let it through; a
    /// finished run is remembered for `finished`. True when it went to at least one device.
    pub async fn alert(
        &self,
        event: &Event<'_>,
        debounce: &mut policy::Debounce,
        finished: Duration,
    ) -> bool {
        let targets = policy::targets(self.store.devices().await, event);
        let (key, window) = event.debounce(finished);
        if targets.is_empty() || !debounce.allow(key, window, Instant::now()) {
            return false;
        }
        let machine = self.store.name().to_owned();
        let Some(plaintext) = seal::encode(&event.notification(&machine)) else {
            warn!(kind = event.kind.as_str(), "push payload does not fit");
            return false;
        };
        let alert = Alert {
            kind: event.kind.relay_kind(),
            collapse: event.collapse(),
            priority: event.kind.priority(),
        };
        self.sealed(targets, &plaintext, &alert);
        true
    }

    /// A request that is over: the phones that can drop its notification quietly are told to.
    pub async fn resolved(&self, resolved: &Resolved<'_>) {
        let targets = policy::resolved_targets(self.store.devices().await);
        if targets.is_empty() {
            return;
        }
        let machine = self.store.name().to_owned();
        let Some(plaintext) = seal::encode(&resolved.notification(&machine)) else {
            return;
        };
        let alert = Alert {
            kind: "done",
            collapse: resolved.collapse(),
            priority: "high",
        };
        self.sealed(targets, &plaintext, &alert);
    }

    /// Seals `plaintext` for each device under its own key and queues it for the relay.
    pub fn sealed(&self, targets: Vec<DeviceRecord>, plaintext: &[u8], alert: &Alert) {
        for device in targets {
            let Some(registration) = device.push.as_ref() else {
                continue;
            };
            let Some(secret) = keys::decode(&registration.key) else {
                warn!(device = short(&device.id), "push key is malformed");
                continue;
            };
            let notify = keys::notify(&secret);
            let Some(data) = seal::seal(&notify, self.machine_id.as_bytes(), plaintext) else {
                continue;
            };
            let request = RelayCommand::Push(PushRequest {
                platform: registration.platform.clone(),
                token: registration.token.clone(),
                kind: alert.kind,
                data: crate::codec::b64url(&data),
                collapse: Some(alert.collapse.clone()),
                priority: alert.priority,
            });
            if self.relay.try_send(request).is_err() {
                warn!(
                    device = short(&device.id),
                    kind = alert.kind,
                    "push not queued"
                );
            }
        }
    }
}
