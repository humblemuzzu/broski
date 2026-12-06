//! A phone's connection joining the session: a resume or a fresh session, the attach, and what a
//! connection is owed once its handshake completes.

use broski_link_core::{Accepted, Link, CONFIG};
use tracing::debug;
use zeroize::Zeroizing;

use crate::clock;
use crate::conn::ConnSender;
use crate::control::ToDevice;
use crate::device::short;

use super::{machine_info, wire, Actor};

impl Actor {
    pub(super) fn connected(&mut self) {
        if let Some(token) = self.paired.take() {
            let adverts = self.routes_rx.borrow().clone();
            let message = ToDevice::Paired {
                device_id: &self.device.id,
                relay_token: &token,
                machine: machine_info(&self.deps, &adverts),
            };
            if let Some(bytes) = wire::encode(&message) {
                self.push_control(bytes);
            }
            self.pending_revoke = self.pairing_revoke.take();
        }
        self.send_routes();
        self.send_dialogs();
        // A connection that has just attached knows nothing about this session's bridge socket, so
        // it is told where that socket stands even when nothing changed.
        self.send_bridge_status(true);
        self.bridge.ensure();
    }

    /// msg2 for a resume the link accepts, or `None` when the caller must start a fresh session.
    fn resume(&mut self, accepted: &mut Accepted, now: u64) -> Option<Vec<u8>> {
        let matches = accepted
            .resume
            .is_some_and(|resume| self.link.session_id() == Some(resume.session_id));
        if !matches {
            return None;
        }
        match accepted.resume(&mut self.link, now) {
            Ok(msg2) => Some(msg2),
            Err(error) => {
                debug!(error = %error, device = short(&self.device.id), "resume refused, starting fresh");
                None
            }
        }
    }

    pub(super) fn accept(
        &mut self,
        mut accepted: Accepted,
        sender: ConnSender,
        paired: Option<Zeroizing<String>>,
        pairing_revoke: Option<String>,
    ) {
        let now = clock::now_ms();
        let mut fresh = None;
        let msg2 = match self.resume(&mut accepted, now) {
            Some(msg2) => msg2,
            None => match self.fresh_session(accepted, now) {
                Some((link, msg2)) => {
                    fresh = Some(link);
                    msg2
                }
                None => return,
            },
        };
        self.attach(sender, msg2, fresh, paired, pairing_revoke);
    }

    fn attach(
        &mut self,
        sender: ConnSender,
        msg2: Vec<u8>,
        fresh: Option<Link>,
        paired: Option<Zeroizing<String>>,
        pairing_revoke: Option<String>,
    ) {
        let route = sender.route();
        match sender.try_wire(msg2) {
            Ok(()) => {
                if let Some(link) = fresh {
                    let replaced = self.link.session_id().is_some();
                    self.link = link;
                    if replaced {
                        self.bridge.start_over();
                    }
                    self.screen.close();
                    self.mux.reset();
                    // A new session has seen none of this phone's session: nothing queued for the
                    // old one may reach it, and the new one owes the phone a fresh bridge status.
                    self.drop_pending();
                    self.last_bridge = None;
                }
                self.sender = Some(sender);
                self.paired = paired;
                self.pairing_revoke = pairing_revoke;
                self.detached_at = None;
                self.state.attached(route);
            }
            Err(_) => {
                if fresh.is_none() {
                    self.link.disconnect();
                }
                self.lose_connection();
            }
        }
    }

    fn fresh_session(&mut self, accepted: Accepted, now: u64) -> Option<(Link, Vec<u8>)> {
        let Ok(session_id) = clock::bytes::<16>() else {
            return None;
        };
        let (link, msg2) = match accepted.fresh(CONFIG, session_id, now) {
            Ok(pair) => pair,
            Err(error) => {
                debug!(error = %error, device = short(&self.device.id), "fresh session not started");
                return None;
            }
        };
        Some((link, msg2))
    }
}
