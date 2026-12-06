//! A session's control client and the channels attached through it. Channels hold it; the
//! connector only knows it weakly, so it ends with its last channel and tmux sizes its windows as
//! if it had never been there.

use std::io;
use std::sync::Arc;
use std::task::{Context, Poll};

use broski_mux_proto::ReplyError;
use tokio::sync::Notify;

use super::control::{self, Commands};
use super::server::Server;
use super::structure::Pane;
use super::viewers::Viewers;
use crate::connector::{AttachRequest, Attached, Downstream, Feed, Upstream, UpstreamHandle};
use crate::report::Reporter;

pub(super) struct Client {
    pub(super) viewers: Arc<Viewers>,
    pub(super) commands: Arc<Commands>,
}

impl Client {
    pub(super) fn start(
        server: &Server,
        session: u32,
        nudge: Arc<Notify>,
        report: Reporter,
    ) -> io::Result<Client> {
        let (commands, wiring) = Commands::new();
        let viewers = Viewers::new(session, Arc::clone(&commands), nudge, report);
        let events = Arc::clone(&viewers);
        control::start(server, session, Arc::clone(&commands), wiring, events)?;
        Ok(Client { viewers, commands })
    }

    /// Passive and observing channels answer with the pane's size; an active one waits for its
    /// claim to settle. A channel dropped before it answers detaches.
    pub(super) async fn attach(
        self: Arc<Client>,
        pane: &Pane,
        request: &AttachRequest,
    ) -> Attached {
        let (id, settled) = self.viewers.add(pane, request.mode, request.size);
        let feed = Box::new(ClientFeed {
            client: Arc::clone(&self),
            id,
        });
        let size = match settled {
            Some(settled) => settled.await.ok(),
            None => None,
        };
        Attached {
            cols: size.map_or(pane.cols, |size| size.cols),
            rows: size.map_or(pane.rows, |size| size.rows),
            leads: size.is_some_and(|size| size.phone_leads),
            feed,
            input: Box::new(ClientInput { client: self, id }),
        }
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.commands.close();
    }
}

struct ClientFeed {
    client: Arc<Client>,
    id: u64,
}

impl Feed for ClientFeed {
    fn poll_next(&mut self, cx: &mut Context<'_>) -> Poll<Downstream> {
        self.client.viewers.poll(self.id, cx)
    }
}

impl Drop for ClientFeed {
    fn drop(&mut self) {
        self.client.viewers.detach(self.id);
    }
}

struct ClientInput {
    client: Arc<Client>,
    id: u64,
}

impl UpstreamHandle for ClientInput {
    fn send(&self, upstream: Upstream) -> Result<(), ReplyError> {
        self.client.viewers.upstream(self.id, upstream)
    }
}
