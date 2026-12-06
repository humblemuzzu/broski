//! The check before the hub dials a provider's socket: what the phone types goes only to a socket
//! of this user, in a folder no other user could swap it in.

use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub(crate) fn check_owned(path: &Path) -> io::Result<()> {
    // SAFETY: geteuid takes no arguments and cannot fail.
    let uid = unsafe { libc::geteuid() };
    if std::fs::metadata(path)?.uid() != uid {
        return Err(refused(path, "belongs to another user"));
    }
    let folder = match path.parent() {
        Some(folder) if !folder.as_os_str().is_empty() => folder,
        _ => Path::new("."),
    };
    if std::fs::metadata(folder)?.mode() & 0o022 != 0 {
        return Err(refused(path, "is in a folder other users can write to"));
    }
    Ok(())
}

fn refused(path: &Path, why: &str) -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        format!("{} {why}", path.display()),
    )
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
