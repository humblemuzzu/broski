//! Files and copies between the phone and the machine's terminals through the client, against the
//! real daemon and a real Broski terminal running `/bin/sh` in a temp HOME: a file uploaded in
//! paced frames, its progress counted as it goes, lands in the daemon's folder and its quoted path
//! works in the shell; an upload cancelled mid-way leaves nothing in that folder and the next one
//! lands; a file past the bound or empty text for the pasteboard is refused before it is sent; a
//! program's OSC 52 reaches the attached view as a copy to offer, never as bytes for its emulator.

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use broski_client::broski_mux_proto::limits::MAX_UPLOAD_BYTES;
use broski_client::broski_mux_proto::{AttachMode, Uploaded, FEATURE_HANDOFF, FEATURE_UPLOAD};
use broski_client::{quoted_path, ClientError, MuxTerminalUpdate, MuxUpload, MuxWorkspace};
use broski_link_testkit::WAIT;
use common::terminals::{attach, create, snapshot_until};
use common::{paired, phone, Mac};
use tokio::time::{sleep, timeout, Instant};

/// Uploads `bytes` whole, every count of its progress taken; where it landed.
async fn uploaded(
    workspace: &MuxWorkspace,
    terminal: &str,
    name: &str,
    bytes: Vec<u8>,
) -> Uploaded {
    let total = bytes.len() as u64;
    let upload = workspace
        .upload(terminal.to_owned(), name.to_owned(), bytes)
        .expect("begun");
    let mut last = 0;
    while let Some(progress) = timeout(WAIT, upload.next_progress())
        .await
        .expect("counted")
    {
        assert_eq!(progress.total, total);
        assert!(
            progress.sent >= last && progress.sent <= total,
            "{progress:?}"
        );
        last = progress.sent;
    }
    assert_eq!(last, total, "the count ends at the file's size");
    upload
        .finish()
        .await
        .expect("uploaded")
        .expect("not cancelled")
}

/// The files in the daemon's upload folder, a part being written included.
fn files_in(folder: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(folder)
        .map(|entries| entries.flatten().map(|entry| entry.path()).collect())
        .unwrap_or_default()
}

/// Waits until the folder's files satisfy `done`.
async fn folder_until(folder: &Path, what: &str, done: impl Fn(&[PathBuf]) -> bool) {
    let deadline = Instant::now() + WAIT;
    while !done(&files_in(folder)) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {what}: {:?}",
            files_in(folder)
        );
        sleep(Duration::from_millis(20)).await;
    }
}

/// Pulls the upload's progress until at least `sent` bytes went to the link, short of the end.
async fn sent_at_least(upload: &MuxUpload, sent: u64) {
    loop {
        let progress = timeout(WAIT, upload.next_progress())
            .await
            .expect("counted")
            .expect("still going");
        assert!(
            progress.sent < progress.total,
            "it ended before the cancel: {progress:?}"
        );
        if progress.sent >= sent {
            return;
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_uploads_in_paced_frames_and_its_quoted_path_works_in_the_shell() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;
    snapshot_until(&workspace, "live", |snapshot| snapshot.live).await;
    let features = workspace.features();
    assert!([FEATURE_UPLOAD, FEATURE_HANDOFF]
        .iter()
        .all(|f| features.contains(&f.to_string())));

    let bytes: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    let landed = uploaded(&workspace, &terminal, "big file.bin", bytes.clone()).await;
    assert!(!landed.pasted);
    assert_eq!(
        Path::new(&landed.path).parent(),
        Some(mac.home.path.join("uploads").as_path())
    );
    assert_eq!(std::fs::read(&landed.path).expect("kept"), bytes);

    let note = uploaded(
        &workspace,
        &terminal,
        "it's here.txt",
        b"uploaded-and-read".to_vec(),
    )
    .await;
    let mut term = attach(&machine, &terminal, AttachMode::Active);
    term.until_mark("the repaint", |update| {
        matches!(update, MuxTerminalUpdate::Reset { .. })
    })
    .await;
    let line = format!("cat {}; echo\n", quoted_path(&note.path));
    term.view.send_input(line.into_bytes()).expect("typed");
    term.until("the file's text", "uploaded-and-read").await;

    let huge = vec![0; MAX_UPLOAD_BYTES as usize + 1];
    let refused = workspace.upload(terminal, "huge".to_owned(), huge).err();
    assert!(
        matches!(refused, Some(ClientError::InvalidRequest { .. })),
        "{refused:?}"
    );
    let cleared = workspace.clipboard_set(String::new()).await;
    assert!(
        matches!(cleared, Err(ClientError::InvalidRequest { .. })),
        "refused before it is sent to a machine with no pasteboard: {cleared:?}"
    );
}

/// The link gets a round trip, so the largest file the Mac takes is still on its way when the
/// person cancels: the part the daemon was writing goes, and the machine takes the next file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_upload_cancelled_mid_way_leaves_nothing_on_the_mac() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
    let terminal = create(&workspace, &mac.root()).await;
    let folder = mac.home.path.join("uploads");
    let lan = mac.lan.as_ref().expect("a LAN path");
    lan.latency(Duration::from_millis(40));

    let bytes = vec![7; MAX_UPLOAD_BYTES as usize];
    let upload = workspace
        .upload(terminal.clone(), "big.bin".to_owned(), bytes)
        .expect("begun");
    sent_at_least(&upload, 1 << 20).await;
    folder_until(&folder, "the part being written", |files| {
        files
            .iter()
            .any(|file| file.to_string_lossy().ends_with(".part"))
    })
    .await;
    upload.cancel();
    assert_eq!(upload.finish().await, Ok(None));
    folder_until(&folder, "the part to go", <[PathBuf]>::is_empty).await;

    lan.latency(Duration::ZERO);
    let after = uploaded(&workspace, &terminal, "after.txt", b"after".to_vec()).await;
    assert_eq!(std::fs::read(&after.path).expect("kept"), b"after");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_programs_copy_reaches_the_attached_view_as_a_copy_and_never_as_bytes() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let workspace = Arc::clone(&machine).watch_terminals().expect("a workspace");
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
