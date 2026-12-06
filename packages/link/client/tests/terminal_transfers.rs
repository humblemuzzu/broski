//! Files and copies between the phone and the machine's terminals through the client, against the
//! real daemon and a real Broski terminal running `/bin/sh` in a temp HOME: a file uploaded in
//! paced frames lands in the daemon's folder and its quoted path works in the shell, and a file past
//! the bound or empty text for the pasteboard is refused before it is sent; a program's OSC 52
//! reaches the attached view as a copy to offer, never as bytes for its emulator.

mod common;

use std::path::Path;

use broski_client::broski_mux_proto::limits::MAX_UPLOAD_BYTES;
use broski_client::broski_mux_proto::{AttachMode, FEATURE_HANDOFF, FEATURE_UPLOAD};
use broski_client::{quoted_path, ClientError, MuxTerminalUpdate};
use common::terminals::{attach, create, snapshot_until};
use common::{paired, phone, Mac};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_uploads_in_paced_frames_and_its_quoted_path_works_in_the_shell() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = std::sync::Arc::clone(&machine)
        .watch_terminals()
        .expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;
    snapshot_until(&workspace, "live", |snapshot| snapshot.live).await;
    let features = workspace.features();
    assert!([FEATURE_UPLOAD, FEATURE_HANDOFF]
        .iter()
        .all(|f| features.contains(&f.to_string())));

    let bytes: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    let landed = workspace
        .upload(terminal.clone(), "big file.bin".to_owned(), bytes.clone())
        .await
        .expect("uploaded");
    assert!(!landed.pasted);
    assert_eq!(
        Path::new(&landed.path).parent(),
        Some(mac.home.path.join("uploads").as_path())
    );
    assert_eq!(std::fs::read(&landed.path).expect("kept"), bytes);

    let note = workspace
        .upload(
            terminal.clone(),
            "it's here.txt".to_owned(),
            b"uploaded-and-read".to_vec(),
        )
        .await
        .expect("uploaded");
    let mut term = attach(&machine, &terminal, AttachMode::Active);
    term.until_mark("the repaint", |update| {
        matches!(update, MuxTerminalUpdate::Reset { .. })
    })
    .await;
    let line = format!("cat {}; echo\n", quoted_path(&note.path));
    term.view.send_input(line.into_bytes()).expect("typed");
    term.until("the file's text", "uploaded-and-read").await;

    let huge = vec![0; MAX_UPLOAD_BYTES as usize + 1];
    let refused = workspace.upload(terminal, "huge".to_owned(), huge).await;
    assert!(
        matches!(refused, Err(ClientError::InvalidRequest { .. })),
        "{refused:?}"
    );
    let cleared = workspace.clipboard_set(String::new()).await;
    assert!(
        matches!(cleared, Err(ClientError::InvalidRequest { .. })),
        "refused before it is sent to a machine with no pasteboard: {cleared:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_programs_copy_reaches_the_attached_view_as_a_copy_and_never_as_bytes() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = std::sync::Arc::clone(&machine)
        .watch_terminals()
        .expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;
    let mut term = attach(&machine, &terminal, AttachMode::Active);
    term.until_mark("the repaint", |update| {
        matches!(update, MuxTerminalUpdate::Reset { .. })
    })
    .await;
    let line = "printf 'one\\033]52;c;Y29weSBvbiB0aGUgcGhvbmU=\\007two\\033]52;c;?\\007three\\n'\n";
    term.view
        .send_input(line.as_bytes().to_vec())
        .expect("typed");
    term.until_mark("the copy", |update| {
        matches!(update, MuxTerminalUpdate::Clipboard { text } if text == "copy on the phone")
    })
    .await;
    term.until("the output around it", "onetwothree").await;
    assert!(
        !term.text().contains("\x1b]52"),
        "OSC 52 reached the emulator"
    );
}
