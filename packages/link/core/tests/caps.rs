mod common;

use broski_link_core::crypto::{HandshakeMode, Initiator};
use broski_link_core::proto::{Hello, Resume, Welcome};
use broski_link_core::{Link, CAP_MUX, CONFIG, STREAM_BRIDGE, STREAM_SCREEN};
use common::Harness;

const NO_CAPS: broski_link_core::proto::Config = CONFIG.with_caps(0);

fn old_phone(seed: u64) -> Harness {
    let mut h = Harness::new(seed);
    h.phone.link = Link::client(NO_CAPS);
    h
}

#[test]
fn a_peer_without_cap_mux_negotiates_none_on_either_side() {
    let mut h = old_phone(1);
    h.pair().expect("pair");
    assert_eq!(h.negotiated_caps(), 0);

    let mut h = Harness::new(2);
    h.machine.config = NO_CAPS;
    h.pair().expect("pair");
    assert_eq!(h.negotiated_caps(), 0);
}

#[test]
fn an_old_phone_and_a_new_machine_still_carry_bridge_and_screen() {
    let mut h = old_phone(3);
    h.pair().expect("pair");
    for stream in [STREAM_BRIDGE, STREAM_SCREEN] {
        h.phone_send(stream, b"up").expect("phone send");
        h.machine_send(stream, b"down").expect("machine send");
    }
    h.pump().expect("pump");
    let up = [
        (STREAM_BRIDGE, b"up".to_vec()),
        (STREAM_SCREEN, b"up".to_vec()),
    ];
    let down = [
        (STREAM_BRIDGE, b"down".to_vec()),
        (STREAM_SCREEN, b"down".to_vec()),
    ];
    assert_eq!(h.machine.inbox, up);
    assert_eq!(h.phone.inbox, down);
}

/// The machine's side keeps one link per session across resumes; what that link negotiated
/// before must not decide what a resume from an upgraded phone gets.
#[test]
fn a_resume_from_an_upgraded_phone_gains_cap_mux() {
    let mut h = old_phone(4);
    h.pair().expect("pair");
    assert_eq!(h.negotiated_caps(), 0);
    let session_id = h.machine.session_id().expect("session");

    let hello = Hello {
        resume: Some(Resume {
            session_id,
            next_expected: 0,
        }),
        caps: CAP_MUX,
    };
    let (initiator, msg1) = Initiator::start(
        &h.phone.identity,
        &h.machine.public(),
        HandshakeMode::Connect,
        &hello.encode(),
    )
    .expect("msg1");
    let msg2 = h
        .machine
        .accept_hello(&msg1, h.now)
        .expect("accept")
        .expect("msg2");
    let (_, payload) = initiator.finish(&msg2).expect("msg2 opens");
    let welcome = Welcome::decode(&payload).expect("welcome");

    assert!(welcome.resumed);
    assert_eq!(welcome.session_id, session_id);
    assert_eq!(
        welcome.caps & hello.caps,
        CAP_MUX,
        "what the phone computes"
    );
    assert_eq!(h.machine.negotiated_caps(), CAP_MUX);
    assert_eq!(h.machine.resumed, [false, true]);
}

#[test]
fn a_machine_that_restarts_without_cap_mux_takes_it_away_and_back() {
    let mut h = Harness::new(5);
    h.pair().expect("pair");
    assert_eq!(h.negotiated_caps(), CAP_MUX);

    for (caps, expected) in [(0, 0), (CAP_MUX, CAP_MUX)] {
        h.drop_route();
        h.machine.forget_sessions();
        h.machine.config = CONFIG.with_caps(caps);
        h.reconnect().expect("fresh");
        assert_eq!(h.phone.resumed.last(), Some(&false));
        assert_eq!(h.negotiated_caps(), expected);
    }
}

#[test]
fn a_resume_keeps_the_caps() {
    let mut h = Harness::new(6);
    h.pair().expect("pair");
    h.drop_route();
    h.reconnect().expect("resume");
    assert_eq!(h.phone.resumed, [false, true]);
    assert_eq!(h.negotiated_caps(), CAP_MUX);
}
