//! A machine whose one provider is Broski terminals: real PTYs running `/bin/sh` with a private
//! HOME, and its own folder for uploads.

use std::path::PathBuf;
use std::sync::Arc;

use broski_mux::{
    Always, AttachRequest, Attached, BroskiTerminals, CreateRequest, LoginShell, MuxHub, UploadDir,
};
use broski_mux_proto::AttachMode;
use tempfile::TempDir;

use super::{grid, MemorySettings};

pub struct Machine {
    pub hub: MuxHub,
    pub folder: TempDir,
    pub home: TempDir,
}

pub async fn machine() -> Machine {
    let home = tempfile::tempdir().expect("home");
    let shell = LoginShell {
        program: PathBuf::from("/bin/sh"),
        home: home.path().to_path_buf(),
    };
    let broski = Box::new(Always(Arc::new(BroskiTerminals::new(shell))));
    let hub = MuxHub::start(
        Box::new(MemorySettings::default()),
        UploadDir::new(home.path().join("uploads")),
        vec![broski],
        home.path().to_path_buf(),
    )
    .await;
    Machine {
        hub,
        folder: tempfile::tempdir().expect("folder"),
        home,
    }
}

impl Machine {
    pub async fn create(&self, argv: Option<&[&str]>) -> String {
        let request = CreateRequest {
            cwd: self.folder.path().to_string_lossy().into_owned(),
            argv: argv.map(|argv| argv.iter().map(|arg| (*arg).to_owned()).collect()),
            group: None,
        };
        self.hub
            .create(None, request)
            .await
            .expect("the terminal opens")
    }

    pub async fn attach(&self, terminal: &str, mode: AttachMode, cols: u16, rows: u16) -> Attached {
        let request = AttachRequest {
            mode,
            size: grid(cols, rows),
            facts: None,
        };
        self.hub
            .attach(terminal, request)
            .await
            .expect("attached")
            .attached
    }
}
