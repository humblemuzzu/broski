use broski_mux_proto::limits::{MAX_CONTROL_BYTES, MAX_DATA_BYTES, MAX_MACHINE_CONTROL_BYTES};
use broski_mux_proto::{
    Closed, Focus, Frame, FrameError, Kind, Reset, Resize, SizeControl, HEADER_LEN,
};

fn frame(channel: u32, kind: Kind, payload: &[u8]) -> Vec<u8> {
    Frame {
        channel,
        kind,
        payload,
    }
    .encode()
}

#[test]
fn every_kind_round_trips() {
    let kinds = [
        (0, Kind::Data, b"{}".as_slice()),
        (7, Kind::Data, b"ls -la\r".as_slice()),
        (7, Kind::Close, b"".as_slice()),
        (7, Kind::Resize, &[0; 8]),
        (7, Kind::Focus, &[1]),
        (7, Kind::Facts, br#"{"fg":"ffffff"}"#),
        (7, Kind::AutomaticInput, b"\x1b[?62c"),
        (7, Kind::SizeControl, &[0; 5]),
        (7, Kind::Reset, &[0; 4]),
        (7, Kind::UploadData, b"%PDF-1.7".as_slice()),
    ];
    for (channel, kind, payload) in kinds {
        let bytes = frame(channel, kind, payload);
        assert_eq!(
            Frame::decode(&bytes),
            Ok(Frame {
                channel,
                kind,
                payload
            })
        );
    }
}

#[test]
fn the_header_is_little_endian_unlike_the_link_header() {
    let bytes = frame(0x0102_0304, Kind::Resize, &[0; 8]);
    assert_eq!(&bytes[..HEADER_LEN], [0x04, 0x03, 0x02, 0x01, 3]);
    let resize = Resize {
        cols: 0x0050,
        rows: 0x0018,
        cell_w_px: 0x0102,
        cell_h_px: 0x0304,
    };
    assert_eq!(resize.encode(), [0x50, 0, 0x18, 0, 0x02, 0x01, 0x04, 0x03]);
    let size = SizeControl {
        cols: 0x0100,
        rows: 40,
        phone_leads: true,
        repaint_follows: true,
    };
    assert_eq!(size.encode(), [0x00, 0x01, 40, 0, 0b11]);
    let reset = Reset {
        history_bytes: 0x0008_0000,
    };
    assert_eq!(reset.encode(), [0, 0, 0x08, 0]);
}

#[test]
fn a_frame_shorter_than_its_header_is_refused() {
    for len in 0..HEADER_LEN {
        assert_eq!(Frame::decode(&vec![0; len]), Err(FrameError::Short(len)));
    }
}

#[test]
fn reserved_and_unknown_kinds_are_refused() {
    for kind in [1, 10, 0xff] {
        let bytes = [7, 0, 0, 0, kind];
        assert_eq!(Frame::decode(&bytes), Err(FrameError::Kind(kind)));
    }
}

#[test]
fn the_control_channel_carries_data_only() {
    let bytes = frame(0, Kind::Resize, &[0; 8]);
    assert_eq!(
        Frame::decode(&bytes),
        Err(FrameError::ControlChannel(Kind::Resize))
    );
}

#[test]
fn payloads_past_their_bound_are_refused() {
    let cases = [
        (3, Kind::Data, MAX_DATA_BYTES),
        (3, Kind::Close, MAX_CONTROL_BYTES),
        (3, Kind::Facts, MAX_CONTROL_BYTES),
        (3, Kind::AutomaticInput, MAX_DATA_BYTES),
        (3, Kind::UploadData, MAX_DATA_BYTES),
    ];
    for (channel, kind, max) in cases {
        assert!(Frame::decode(&frame(channel, kind, &vec![0; max])).is_ok());
        assert_eq!(
            Frame::decode(&frame(channel, kind, &vec![0; max + 1])),
            Err(FrameError::Oversize {
                kind,
                len: max + 1,
                max
            })
        );
    }
}

/// A control message is bounded when it is read, so a request past its bound still has its id read.
#[test]
fn the_control_channel_is_bounded_by_the_link_alone() {
    let payload = vec![b' '; 4 * MAX_MACHINE_CONTROL_BYTES];
    let bytes = frame(0, Kind::Data, &payload);
    assert_eq!(
        Frame::decode(&bytes).map(|frame| frame.payload.len()),
        Ok(payload.len())
    );
}

#[test]
fn a_fixed_kind_of_any_other_length_is_refused() {
    let cases = [
        (Kind::Resize, 8),
        (Kind::Focus, 1),
        (Kind::SizeControl, 5),
        (Kind::Reset, 4),
    ];
    for (kind, expected) in cases {
        assert!(Frame::decode(&frame(3, kind, &vec![0; expected])).is_ok());
        for len in (0..=expected + 1).filter(|len| *len != expected) {
            assert_eq!(
                Frame::decode(&frame(3, kind, &vec![0; len])),
                Err(FrameError::Length {
                    kind,
                    len,
                    expected
                }),
                "{kind:?} of {len} bytes"
            );
        }
    }
}

#[test]
fn fixed_payloads_decode_only_at_their_exact_length() {
    let resize = Resize {
        cols: 120,
        rows: 40,
        cell_w_px: 9,
        cell_h_px: 18,
    };
    assert_eq!(Resize::decode(&resize.encode()), Ok(resize));
    assert!(matches!(
        Resize::decode(&[0; 7]),
        Err(FrameError::Length { expected: 8, .. })
    ));

    for focused in [false, true] {
        let focus = Focus { focused };
        assert_eq!(Focus::decode(&focus.encode()), Ok(focus));
    }
    assert_eq!(Focus::decode(&[2]), Err(FrameError::Focus(2)));

    let size = SizeControl {
        cols: 80,
        rows: 24,
        phone_leads: false,
        repaint_follows: true,
    };
    assert_eq!(SizeControl::decode(&size.encode()), Ok(size));
    assert_eq!(
        SizeControl::decode(&[80, 0, 24, 0, 0b100]),
        Err(FrameError::Flags(0b100))
    );

    for history_bytes in [0, 512 * 1024, u32::MAX] {
        let reset = Reset { history_bytes };
        assert_eq!(Reset::decode(&reset.encode()), Ok(reset));
    }
    assert!(matches!(
        Reset::decode(&[]),
        Err(FrameError::Length { expected: 4, .. })
    ));
}

#[test]
fn a_close_from_the_machine_says_why() {
    let closed = Closed {
        reason: "exited".into(),
        exit_code: Some(0),
        signal: None,
    };
    assert_eq!(closed.encode(), br#"{"reason":"exited","exit_code":0}"#);
    assert_eq!(Closed::decode(&closed.encode()), Ok(closed));
    assert!(matches!(Closed::decode(b""), Err(FrameError::Close(_))));
    assert!(matches!(
        Closed::decode(br#"{"reason":"exited","extra":1}"#),
        Err(FrameError::Close(_))
    ));
}
