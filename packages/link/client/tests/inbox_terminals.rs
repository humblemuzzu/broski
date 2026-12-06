//! The inbox follows each machine's terminals with no Terminals screen open: a terminal whose
//! agent reports a status is a row of its own, in the section its status means, until the bridge
//! recognises the conversation its program runs; from then on that conversation's row names the
//! live terminal. The whole chain is real: a scripted provider in the real daemon's hub, the
//! daemon's link task asking the real bridge, whose backend recognises the program by its process
//! group.

mod common;

use std::sync::Arc;

use broski_client::{InboxState, InboxUpdate, Phone};
use broski_contract::SessionRef;
use broski_link_testkit::daemon::Home;
use broski_link_testkit::WAIT;
use broski_mux::testing::{Job, Scripted};
use broski_mux_proto::{Foreground, Status, StatusState, Terminal};
use common::{paired, phone, Mac};
use tokio::time::{timeout_at, Instant};

const ID: &str = "script/t1";

/// The test's terminal, with the process group `group` in front.
fn terminal(group: u32, state: Option<StatusState>, at_ms: u64) -> Terminal {
    Terminal {
        id: "t1".into(),
        provider: String::new(),
        group: None,
        title: "release notes".into(),
        cwd: None,
        cols: 80,
        rows: 24,
        agent: Some("claude".into()),
        foreground: Some(Foreground {
            pid: Some(group),
            name: "claude".into(),
            argv: None,
        }),
        status: state.map(|state| Status {
            state,
            kind: None,
            progress: None,
            app: Some("claude".into()),
            title: None,
            msg: Some("Allow Bash?".into()),
            at_ms,
        }),
        owner: None,
        exited: None,
        undo_until_ms: None,
        linked: None,
    }
}

async fn until(phone: &Phone, what: &str, done: impl Fn(&InboxUpdate) -> bool) -> InboxUpdate {
    let inbox = phone.inbox();
    let deadline = Instant::now() + WAIT;
    loop {
        let update = timeout_at(deadline, inbox.next_change())
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for {what}"));
        if done(&update) {
            return update;
        }
    }
}

fn live_terminal(update: &InboxUpdate, session: &SessionRef) -> Option<String> {
    let row = update.rows.iter().find(|row| &row.session == session)?;
    row.live_terminal.clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_terminals_status_is_a_row_until_its_conversation_is_known_then_that_rows_live_terminal()
{
    let scripted = Scripted::reporting_status("script");
    let job = Job::start();
    let mut mac = Mac::on_lan_in(Home::with_scripted(Arc::clone(&scripted))).await;
    let session = mac.bridge.seed(&mac.root(), "Release notes").await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;

    scripted
        .snapshot(vec![terminal(job.group(), Some(StatusState::Blocked), 2)])
        .await;
    let asked = until(&phone, "the terminal's row", |update| {
        !update.terminals.is_empty()
    })
    .await;
    let row = &asked.terminals[0];
    assert_eq!(
        (
            row.terminal.as_str(),
            row.provider.as_str(),
            row.title.as_str()
        ),
        (ID, "script", "release notes")
    );
    assert_eq!((row.state, row.at), (InboxState::NeedsYou, 2));
    assert_eq!(row.status.msg.as_deref(), Some("Allow Bash?"));
    assert_eq!(
        (row.machine_id.as_str(), row.agent.as_deref()),
        (machine.id().as_str(), Some("claude"))
    );

    scripted
        .snapshot(vec![terminal(job.group(), Some(StatusState::Working), 3)])
        .await;
    until(&phone, "the row working", |update| {
        update
            .terminals
            .first()
            .is_some_and(|row| row.state == InboxState::Working)
    })
    .await;

    mac.bridge.terminal(job.group(), &session).await;
    scripted
        .snapshot(vec![terminal(job.group(), Some(StatusState::Done), 4)])
        .await;
    let linked = until(&phone, "the conversation's live terminal", |update| {
        live_terminal(update, &session).is_some()
    })
    .await;
    assert_eq!(live_terminal(&linked, &session).as_deref(), Some(ID));
    assert!(
        linked.terminals.is_empty(),
        "a linked terminal is its conversation's row"
    );
    assert_eq!(machine.live_terminal(&session).as_deref(), Some(ID));
    assert_eq!(machine.linked_session(ID), Some(session.clone()));

    scripted.snapshot(Vec::new()).await;
    until(&phone, "the terminal gone", |update| {
        update.terminals.is_empty() && live_terminal(update, &session).is_none()
    })
    .await;
    assert_eq!(machine.live_terminal(&session), None);
}
