//! The exported terminals over the link, driven as an app drives them against the real daemon and
//! its Broski terminals: the capability bit, a workspace that creates, a view that types, and both
//! ending their pulls when stopped.

use std::sync::Arc;

use broski_client::{MuxTerminalUpdate, PhoneConfig};
use broski_core::{cap_mux, new_identity_secret, Machine, MuxWorkspace, Phone};
use broski_link_session::Platform;
use broski_link_testkit::mac::Mac;
use broski_link_testkit::WAIT;
use broski_mux_proto::AttachMode;
use tokio::time::{timeout_at, Instant};

fn config() -> PhoneConfig {
    PhoneConfig {
        device_name: "Test Phone".into(),
        platform: Platform::Ios,
        client_name: "broski-mobile tests".into(),
        client_version: "0.0.0".into(),
    }
}

/// Pulls the workspace until it lists `terminal`.
async fn listed(workspace: &MuxWorkspace, terminal: &str, deadline: Instant) {
    while !(workspace.snapshot().terminals.iter()).any(|known| known.id == terminal) {
        timeout_at(deadline, workspace.next_change())
            .await
            .expect("listed in time")
            .expect("the workspace goes on");
    }
}

/// Pulls the machine's events until the link has agreed on its capabilities.
async fn connected(machine: &Machine, deadline: Instant) {
    while machine.caps() == 0 {
        timeout_at(deadline, machine.next_event())
            .await
            .expect("connected in time")
            .expect("the machine goes on");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_app_opens_a_terminal_in_the_mac_home_types_into_it_and_lets_it_go() {
    let mac = Mac::on_lan().await;
    let phone = Phone::new(new_identity_secret().expect("a secret"), config()).expect("a phone");
    let machine: Arc<Machine> = phone.pair(mac.offer().await).await.expect("paired");
    let deadline = Instant::now() + WAIT;
    connected(&machine, deadline).await;
    assert_ne!(
        machine.caps() & cap_mux(),
        0,
        "the Mac serves its terminals"
    );

    let workspace = machine.watch_terminals().expect("a workspace");
    let terminal = (workspace.create(None, None, None).await).expect("a terminal");
    listed(&workspace, &terminal, deadline).await;
    let view =
        (machine.attach_terminal(terminal, AttachMode::Active, 80, 24, 8, 16)).expect("a view");
    let mut screen = Vec::new();
    while !String::from_utf8_lossy(&screen).contains("mux-42") {
        match timeout_at(deadline, view.next_update())
            .await
            .expect("in time")
        {
            Some(MuxTerminalUpdate::Output { data }) => screen.extend(data),
            Some(MuxTerminalUpdate::Reset { .. }) => {
                view.send_input(b"pwd -P; echo mux-$((6*7))\n".to_vec())
                    .expect("typed");
            }
            Some(_) => {}
            None => panic!("the view ended"),
        }
    }
    let home = mac.root();
    assert!(
        String::from_utf8_lossy(&screen).contains(&*home.to_string_lossy()),
        "a terminal made with no folder runs in the person's home"
    );

    view.detach();
    assert_eq!(
        view.next_update().await,
        None,
        "a detached view ends its pull"
    );
    workspace.stop();
    assert_eq!(
        workspace.next_change().await,
        None,
        "a stopped workspace ends its pull"
    );
}
