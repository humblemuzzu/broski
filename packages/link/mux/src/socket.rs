//! The check before the hub dials a local socket: no auth runs on these sockets, so the boundary is
//! that only this user could have put one there.

use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

const ROOT: u32 = 0;

/// Refuses a socket that another user owns, or one in a directory someone else could replace it
/// in: one another user owns, or one that is group- or world-writable. Symlinks are resolved
/// first: what is checked is what a dial would reach.
pub(crate) fn check_owned(path: &Path) -> io::Result<()> {
    let real = path.canonicalize()?;
    // SAFETY: geteuid takes no arguments and cannot fail.
    let uid = unsafe { libc::geteuid() };
    let owner = real.metadata()?.uid();
    if owner != uid {
        return Err(refused(format!("it belongs to uid {owner}, not {uid}")));
    }
    let directory = real
        .parent()
        .ok_or_else(|| refused("it has no directory".to_owned()))?
        .metadata()?;
    if directory.uid() != uid && directory.uid() != ROOT {
        return Err(refused(format!(
            "its directory belongs to uid {}",
            directory.uid()
        )));
    }
    if directory.mode() & 0o022 != 0 {
        return Err(refused(format!(
            "its directory is writable by others (mode {:o})",
            directory.mode() & 0o777
        )));
    }
    Ok(())
}

fn refused(why: String) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, why)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;

    use super::*;

    #[test]
    fn a_socket_in_a_folder_others_can_write_is_refused() {
        let home = tempfile::tempdir().expect("temp dir");
        let folder = home.path().join("run");
        std::fs::create_dir(&folder).expect("folder");
        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o700)).expect("0700");
        let path = folder.join("server.sock");
        let _listener = UnixListener::bind(&path).expect("socket");
        check_owned(&path).expect("this user's socket in a private folder");

        std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o777)).expect("0777");
        let refused = check_owned(&path).expect_err("a folder anyone can write to");
        assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied);
        assert!(check_owned(&folder.join("missing.sock")).is_err());
    }
}
