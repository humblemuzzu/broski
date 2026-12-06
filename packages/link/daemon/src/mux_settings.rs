//! `mux.json`: the terminal providers switched off on this machine. Written by the daemon when a
//! phone switches one, unlike the hand-edited `config.json`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::fsx;

const FILE: &str = "mux.json";

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    disabled: BTreeSet<String>,
}

pub struct MuxSettings {
    path: PathBuf,
}

impl MuxSettings {
    pub fn new(home: &Path) -> MuxSettings {
        MuxSettings {
            path: home.join(FILE),
        }
    }
}

impl broski_mux::Settings for MuxSettings {
    fn load(&self) -> BTreeSet<String> {
        match fsx::read_json::<Stored>(&self.path, "the terminal providers") {
            Ok(stored) => stored.unwrap_or_default().disabled,
            Err(error) => {
                warn!(%error, "the terminal providers could not be read; every one is on");
                BTreeSet::new()
            }
        }
    }

    fn save(&self, disabled: &BTreeSet<String>) {
        let stored = Stored {
            disabled: disabled.clone(),
        };
        let written = serde_json::to_vec(&stored)
            .map_err(std::io::Error::from)
            .and_then(|bytes| fsx::write_atomic(&self.path, &bytes));
        if let Err(error) = written {
            warn!(%error, "the terminal providers were not saved; the switch holds until restart");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;

    use broski_mux::Settings;

    use super::*;

    #[test]
    fn a_switch_survives_and_a_corrupt_file_turns_every_provider_on() {
        let dir = tempfile::tempdir().expect("temp dir");
        let settings = MuxSettings::new(dir.path());
        assert!(settings.load().is_empty());
        settings.save(&BTreeSet::from(["tmux:default".to_owned()]));
        assert_eq!(
            MuxSettings::new(dir.path()).load(),
            BTreeSet::from(["tmux:default".to_owned()])
        );
        let path = dir.path().join(FILE);
        assert_eq!(
            std::fs::metadata(&path)
                .expect("written")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        std::fs::write(&path, b"{oops").expect("corrupt");
        assert!(settings.load().is_empty());
        assert!(!path.exists(), "the corrupt file is moved aside");
    }
}
