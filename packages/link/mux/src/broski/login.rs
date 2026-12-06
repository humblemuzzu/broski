//! The shell a Broski terminal runs: the person's login shell, started the way a terminal app
//! starts it, from the few variables a login session has. A service start has little more than
//! PATH and HOME; the shell's own profile builds the rest.

use std::ffi::{CStr, OsStr, OsString};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use tokio::process::Command;

const FALLBACK_SHELL: &str = "/bin/zsh";
const FALLBACK_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
const TERM: &str = "xterm-256color";
/// What a login session starts with (the bridge's `SESSION_NAMES` in `platform/shell-env-parse.ts`),
/// HOME and SHELL aside: those are the shell's own.
const SESSION_NAMES: [&str; 10] = [
    "USER",
    "LOGNAME",
    "PATH",
    "TMPDIR",
    "LANG",
    "LANGUAGE",
    "TZ",
    "SSH_AUTH_SOCK",
    "__CF_USER_TEXT_ENCODING",
    "COMMAND_MODE",
];
const SESSION_PREFIX: &str = "LC_";
const PASSWD_BUFFER: usize = 4096;
const PASSWD_BUFFER_MAX: usize = 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LoginShell {
    pub program: PathBuf,
    /// The terminal's HOME, and where it starts when it is given no folder that exists.
    pub home: PathBuf,
}

impl LoginShell {
    /// The passwd entry's shell and home, else `$SHELL` and `$HOME`, else `/bin/zsh` and `/`.
    pub fn of_this_user() -> LoginShell {
        let (shell, home) = passwd_entry().unwrap_or_default();
        LoginShell {
            program: shell
                .or_else(|| env_path("SHELL"))
                .unwrap_or_else(|| PathBuf::from(FALLBACK_SHELL)),
            home: home
                .or_else(|| env_path("HOME"))
                .unwrap_or_else(|| PathBuf::from("/")),
        }
    }

    /// `cwd` when it is an absolute path to a folder, else HOME.
    pub(super) fn folder(&self, cwd: &str) -> PathBuf {
        let path = Path::new(cwd);
        if path.is_absolute() && path.is_dir() {
            path.to_path_buf()
        } else {
            self.home.clone()
        }
    }

    /// An interactive login shell (`-zsh`), or with `argv` that command run by a login shell.
    pub(super) fn command(&self, cwd: &Path, argv: Option<&[String]>) -> Command {
        let name = self.name();
        let mut command = Command::new(&self.program);
        match argv {
            Some(argv) => command.arg0(&name).args(["-l", "-c", &command_line(argv)]),
            None => command.arg0(format!("-{name}")),
        };
        command
            .env_clear()
            .envs(self.env())
            .current_dir(cwd)
            .kill_on_drop(true);
        command
    }

    pub(super) fn title(&self, argv: Option<&[String]>) -> String {
        argv.map_or_else(|| self.name(), command_line)
    }

    fn name(&self) -> String {
        self.program
            .file_name()
            .unwrap_or(self.program.as_os_str())
            .to_string_lossy()
            .into_owned()
    }

    pub(super) fn env(&self) -> Vec<(OsString, OsString)> {
        let mut env: Vec<(OsString, OsString)> = std::env::vars_os()
            .filter(|(name, _)| is_session_name(name))
            .collect();
        if !env.iter().any(|(name, _)| name == "PATH") {
            env.push(("PATH".into(), FALLBACK_PATH.into()));
        }
        env.push(("HOME".into(), self.home.clone().into()));
        env.push(("SHELL".into(), self.program.clone().into()));
        env.push(("TERM".into(), TERM.into()));
        env
    }
}

fn is_session_name(name: &OsStr) -> bool {
    let name = name.as_bytes();
    SESSION_NAMES
        .iter()
        .any(|session| session.as_bytes() == name)
        || name.starts_with(SESSION_PREFIX.as_bytes())
}

/// `argv` as one line a POSIX shell splits back into the same words.
pub(crate) fn command_line(argv: &[String]) -> String {
    argv.iter()
        .map(|word| escape(word))
        .collect::<Vec<_>>()
        .join(" ")
}

fn escape(word: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "_./:@%+=,-".contains(c);
    if !word.is_empty() && word.chars().all(plain) {
        return word.to_owned();
    }
    format!("'{}'", word.replace('\'', r#"'"'"'"#))
}

fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// This user's shell and home from the passwd entry, each `None` when it is empty.
fn passwd_entry() -> Option<(Option<PathBuf>, Option<PathBuf>)> {
    let mut buffer = vec![0 as libc::c_char; PASSWD_BUFFER];
    loop {
        // SAFETY: `passwd` is plain C data, for which all zeroes (null pointers) is a valid value.
        let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
        let mut found: *mut libc::passwd = std::ptr::null_mut();
        // SAFETY: every pointer is valid for the call; on success `entry`'s strings point into
        // `buffer`, which outlives every read of them below.
        let code = unsafe {
            libc::getpwuid_r(
                libc::getuid(),
                &mut entry,
                buffer.as_mut_ptr(),
                buffer.len(),
                &mut found,
            )
        };
        if code == libc::ERANGE && buffer.len() < PASSWD_BUFFER_MAX {
            buffer.resize(buffer.len() * 2, 0);
            continue;
        }
        if code != 0 || found.is_null() {
            return None;
        }
        return Some((field(entry.pw_shell), field(entry.pw_dir)));
    }
}

fn field(pointer: *const libc::c_char) -> Option<PathBuf> {
    if pointer.is_null() {
        return None;
    }
    // SAFETY: a non-null field of a passwd entry getpwuid_r filled is a NUL-terminated string in
    // the buffer the caller still holds.
    let bytes = unsafe { CStr::from_ptr(pointer) }.to_bytes();
    (!bytes.is_empty()).then(|| PathBuf::from(OsStr::from_bytes(bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_line_splits_back_into_its_words() {
        let argv = [
            "printf".to_owned(),
            "%s\n".to_owned(),
            "it's".to_owned(),
            String::new(),
        ];
        assert_eq!(
            command_line(&argv),
            r#"printf '%s
' 'it'"'"'s' ''"#
        );
    }

    #[test]
    fn only_the_session_names_pass() {
        for name in ["HOME", "SHELL", "LC_ALL", "PATH", "SSH_AUTH_SOCK"] {
            assert_eq!(
                is_session_name(OsStr::new(name)),
                !matches!(name, "HOME" | "SHELL"),
                "{name}"
            );
        }
        assert!(!is_session_name(OsStr::new("PI_SUBAGENT_TOOLS")));
        assert!(!is_session_name(OsStr::new("BROSKI_LINK_HOME")));
    }
}
