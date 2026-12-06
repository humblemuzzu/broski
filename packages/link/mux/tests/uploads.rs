//! Files uploaded into terminals whose provider takes none itself, kept in the daemon's folder:
//! a Broski terminal's (real PTYs) and a tmux pane's (a private tmux server). And a tmux pane's
//! OSC 52, which tmux hands its control client as the program wrote it.

mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use broski_mux::{MuxHub, UploadRequest, Upstream};
use broski_mux_proto::limits::MAX_UPLOAD_BYTES;
use broski_mux_proto::{AttachMode, ErrorKind, Event};
use common::broski::machine;
use common::tmux::{read_bytes_until, terminal, until_state, Tmux};
use common::{grid, next_event, upload, WAIT};
use tokio::time::Instant;

/// Uploads each name and returns what landed, checking the folder and each file are this user's
/// alone.
async fn upload_each(hub: &MuxHub, terminal: &str, folder: &Path, names: &[&str]) -> Vec<String> {
    let mut kept = Vec::new();
    for (n, name) in names.iter().enumerate() {
        let bytes = format!("file {n}").into_bytes();
        let uploaded = upload(hub, terminal, name, &bytes).await.expect("uploaded");
        assert!(!uploaded.pasted, "nothing is typed for the phone");
        let path = Path::new(&uploaded.path);
        assert_eq!(path.parent(), Some(folder));
        assert_eq!(std::fs::read(path).expect("kept"), bytes);
        let mode = std::fs::metadata(path).expect("kept").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let file = path
            .file_name()
            .expect("a name")
            .to_string_lossy()
            .into_owned();
        let (id, rest) = file.split_at(36);
        assert!(
            id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
            "{file}"
        );
        kept.push(rest.to_owned());
    }
    let mode = std::fs::metadata(folder)
        .expect("the folder")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o700);
    kept
}

fn files_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .expect("the folder")
        .map(|entry| {
            entry
                .expect("an entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_broski_terminal_takes_files_safely_named_into_the_daemons_folder() {
    let machine = machine().await;
    let id = machine.create(None).await;
    let folder = machine.home.path().join("uploads");
    let kept = upload_each(
        &machine.hub,
        &id,
        &folder,
        &["../x", "a;b", "résumé 🙂.pdf"],
    )
    .await;
    assert_eq!(kept, ["-x", "-a_b", "-r_sum___.pdf"]);

    let request = |size| UploadRequest {
        name: "big.bin".to_owned(),
        size,
    };
    let refused = machine.hub.upload(&id, request(MAX_UPLOAD_BYTES + 1)).await;
    assert_eq!(
        refused.err().map(|error| error.kind),
        Some(ErrorKind::Invalid)
    );
    let unknown = machine.hub.upload("broski/nope", request(1)).await;
    assert_eq!(
        unknown.err().map(|error| error.kind),
        Some(ErrorKind::NotFound)
    );

    let before = files_in(&folder);
    let mut given_up = machine.hub.upload(&id, request(10)).await.expect("begun");
    given_up.write(b"12345").await.expect("written");
    assert_eq!(
        files_in(&folder).len(),
        before.len() + 1,
        "a part is written as it comes"
    );
    drop(given_up);
    assert_eq!(files_in(&folder), before, "a dropped upload leaves nothing");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_tmux_pane_takes_files_into_the_daemons_folder_and_tells_of_its_copies() {
    let tmux = Tmux::start();
    let hub = tmux.hub().await;
    let caps = hub.providers()[0].caps;
    assert!(caps.clipboard && !caps.native_upload);
    let pane = tmux.show("test", "#{pane_id}");
    let id = terminal(&pane);
    until_state(&hub, |state| {
        state.terminals.iter().any(|known| known.id == id)
    })
    .await;
    let folder = tmux.path().join("uploads");
    assert_eq!(
        upload_each(&hub, &id, &folder, &["notes.txt"]).await,
        ["-notes.txt"]
    );

    let (_, mut events) = hub.subscribe();
    let request = broski_mux::AttachRequest {
        mode: AttachMode::Passive,
        size: grid(80, 24),
        facts: None,
    };
    let mut attached = hub.attach(&id, request).await.expect("attached").attached;
    let line = "printf 'A\\033]52;c;Y29waWVkIGluIHRtdXg=\\033\\\\B\\033]52;c;?\\007C\\n'";
    tmux.type_line(&pane, line);
    let shown = read_bytes_until(&mut attached, b"ABC").await;
    assert!(
        !shown.windows(4).any(|w| w == b"\x1b]52"),
        "OSC 52 reached the stream"
    );
    let deadline = Instant::now() + WAIT;
    loop {
        assert!(Instant::now() < deadline, "no copy came");
        if let Event::Clipboard(copy) = next_event(&mut events).await {
            assert_eq!(
                (copy.terminal.as_str(), copy.text.as_str()),
                (id.as_str(), "copied in tmux")
            );
            break;
        }
    }
    attached
        .input
        .send(Upstream::Input(b"\x03".to_vec()))
        .expect("typed");
}
