//! The Rex connector's control connection against a fake Rex server: dropped and resumed with its
//! client, a new client ending the channels, a server it cannot read dialed ever less often, and
//! one whose terminal methods are unknown offering none of what needs them.

mod common;

use std::time::Duration;

use broski_mux::{AttachRequest, Attachment, Downstream, MuxHub, RexDiscovery};
use broski_mux_proto::{AttachMode, Resize, CLOSE_PROVIDER_GONE};
use common::fake_rex::FakeRex;
use common::{next_item, unused_uploads, MemorySettings};

const T1: &str = "rex:default/block:b1";

/// A passive channel on `block:b1`, past its first item.
async fn watching(hub: &MuxHub) -> Attachment {
    let size = Resize {
        cols: 80,
        rows: 24,
        cell_w_px: 0,
        cell_h_px: 0,
    };
    let request = AttachRequest {
        mode: AttachMode::Passive,
        size,
        facts: None,
    };
    let mut watching = hub.attach(T1, request).await.expect("attached");
    assert!(matches!(
        next_item(&mut watching.attached.feed).await,
        Downstream::Reset(_)
    ));
    watching
}

#[tokio::test]
async fn a_dropped_control_connection_resumes_its_client_and_keeps_the_channels() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut watching = watching(&hub).await;
    fake.drop_control();
    fake.until("the client resumed and read the picture again", |world| {
        let boots = world
            .calls
            .iter()
            .filter(|(m, _)| m == "session.bootstrap")
            .count();
        world.resumed == 1 && boots == 2
    })
    .await;
    fake.output("block:b1", b"still here");
    loop {
        match next_item(&mut watching.attached.feed).await {
            Downstream::Output(bytes) if bytes.ends_with(b"still here") => break,
            Downstream::Closed(closed) => panic!("a resumed client kept its channels: {closed:?}"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn a_new_client_ends_the_channels() {
    let fake = FakeRex::start().await;
    let (hub, _) = fake.hub().await;
    let mut watching = watching(&hub).await;
    fake.world().token.clear();
    fake.drop_control();
    let closed = loop {
        if let Downstream::Closed(closed) = next_item(&mut watching.attached.feed).await {
            break closed;
        }
    };
    assert_eq!(
        closed.reason, CLOSE_PROVIDER_GONE,
        "a new client's streams are not the old one's"
    );
}

/// Rex answers the hello but cannot be read: each connection ends at once, and the next waits
/// twice as long (250 ms, 500 ms, 1 s…) instead of dialing again every 250 ms.
#[tokio::test]
async fn a_server_that_cannot_be_read_is_dialed_ever_less_often() {
    let fake = FakeRex::start().await;
    fake.world().refused.push("session.bootstrap");
    let rex = RexDiscovery::at(Some(fake.socket.clone()));
    let _hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        unused_uploads(),
        vec![Box::new(rex)],
        common::home(),
    )
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let boots = fake.calls("session.bootstrap").len();
    assert!(
        (3..=4).contains(&boots),
        "{boots} connections in 2 s: at 0, 0.25, 0.75 and 1.75 s"
    );
}

#[tokio::test]
async fn a_server_whose_terminal_methods_are_unknown_offers_none_of_them() {
    let fake = FakeRex::start().await;
    fake.world().refused.push("block_creator.list");
    let (hub, _) = fake.hub().await;
    let caps = hub.providers()[0].caps;
    assert!(caps.passive_attach && caps.groups && caps.create);
    assert!(
        !(caps.size_control || caps.atomic_send || caps.native_upload)
            && !(caps.status || caps.read_screen),
        "nothing is offered that rests on a method Rex did not list: {caps:?}"
    );
}
