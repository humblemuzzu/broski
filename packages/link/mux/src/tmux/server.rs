//! Running tmux against one server: the binary, the socket and the environment it is found by,
//! and a command written either as a control-mode line or as a one-shot client's arguments.

use std::ffi::OsString;
use std::io::Write as _;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use broski_mux_proto::{ErrorKind, ReplyError};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};

/// Output a one-shot command may print: a listing of every pane fits many times over.
const MAX_OUTPUT: u64 = 4 * 1024 * 1024;
const MAX_ERROR: u64 = 4 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);
/// How far a control client may fall behind before tmux pauses a pane for it. Without it, while
/// another client keeps the pane read, tmux keeps everything the pane prints for a client that
/// stopped reading.
const PAUSE_AFTER_SECS: u32 = 1;

/// One tmux command and its arguments, taken literally.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Cmd(Vec<String>);

impl Cmd {
    pub(super) fn new<S: Into<String>>(args: impl IntoIterator<Item = S>) -> Cmd {
        Cmd(args.into_iter().map(Into::into).collect())
    }

    /// For tmux's command parser: each argument double-quoted, every byte that could mean
    /// something to it (`$`, `~`, `\`, `"`, control and non-ASCII bytes) written as `\ooo`.
    fn write_line(&self, line: &mut Vec<u8>) {
        for (index, arg) in self.0.iter().enumerate() {
            if index > 0 {
                line.push(b' ');
            }
            line.push(b'"');
            for &byte in arg.as_bytes() {
                if byte.is_ascii_alphanumeric() || b" -_./:@%+=,#{}".contains(&byte) {
                    line.push(byte);
                } else {
                    write!(line, "\\{byte:03o}").expect("writing to a Vec cannot fail");
                }
            }
            line.push(b'"');
        }
    }
}

/// Commands as one control-mode line: tmux runs them back to back, with no pane read between
/// them, and answers each with its own block.
pub(super) fn line(cmds: &[Cmd]) -> Vec<u8> {
    let mut line = Vec::new();
    for (index, cmd) in cmds.iter().enumerate() {
        if index > 0 {
            line.extend_from_slice(b" ; ");
        }
        cmd.write_line(&mut line);
    }
    line.push(b'\n');
    line
}

/// Commands as a one-shot client's arguments. tmux takes an argument ending in `;` as the end of
/// a command, and `\;` as a literal `;`.
fn argv(cmds: &[Cmd]) -> Vec<String> {
    let mut argv = Vec::new();
    for (index, cmd) in cmds.iter().enumerate() {
        if index > 0 {
            argv.push(";".to_owned());
        }
        argv.extend(cmd.0.iter().map(|arg| match arg.strip_suffix(';') {
            Some(head) => format!("{head}\\;"),
            None => arg.clone(),
        }));
    }
    argv
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Server {
    pub(super) binary: PathBuf,
    /// `-S`; `None` lets the binary find its default server itself.
    pub(super) socket: Option<PathBuf>,
    /// Where the default server lives when the person's login shell moves it.
    pub(super) tmpdir: Option<OsString>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RunError {
    NoServer,
    Failed(String),
}

impl From<RunError> for ReplyError {
    fn from(error: RunError) -> ReplyError {
        match error {
            RunError::NoServer => {
                ReplyError::new(ErrorKind::ProviderOffline, "tmux is not running")
            }
            RunError::Failed(message) if message.starts_with("can't find") => {
                ReplyError::new(ErrorKind::NotFound, message)
            }
            RunError::Failed(message) => ReplyError::new(ErrorKind::ProviderOffline, message),
        }
    }
}

impl Server {
    /// `-u`: tmux sends UTF-8 whatever locale the daemon runs in. `TMUX` would point a client
    /// started from inside tmux at that server, whatever `-S` says not.
    fn command(&self) -> Command {
        let mut command = Command::new(&self.binary);
        command.arg("-u");
        if let Some(socket) = &self.socket {
            command.arg("-S").arg(socket);
        }
        command.env_remove("TMUX");
        if let Some(tmpdir) = &self.tmpdir {
            command.env("TMUX_TMPDIR", tmpdir);
        }
        command.kill_on_drop(true);
        command
    }

    /// A one-shot client: the lines it printed, bounded, within 5 s.
    pub(super) async fn run(&self, cmds: &[Cmd]) -> Result<Vec<Vec<u8>>, RunError> {
        let mut child = self
            .command()
            .args(argv(cmds))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| RunError::Failed(format!("tmux did not start: {error}")))?;
        match tokio::time::timeout(TIMEOUT, finish(&mut child)).await {
            Ok(finished) => finished,
            Err(_) => Err(RunError::Failed("tmux did not answer in time".to_owned())),
        }
    }

    /// A control client attached to `session`. `-N` never starts a server; `-E` leaves the
    /// session's environment as it is, where an attach would copy the daemon's into it.
    pub(super) fn control(&self, session: u32) -> std::io::Result<Child> {
        self.command()
            .args(["-N", "-C", "attach-session", "-E", "-f"])
            .arg(format!("pause-after={PAUSE_AFTER_SECS}"))
            .arg("-t")
            .arg(format!("${session}"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
    }
}

async fn finish(child: &mut Child) -> Result<Vec<Vec<u8>>, RunError> {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let mut stdout = child
        .stdout
        .take()
        .expect("stdout is piped")
        .take(MAX_OUTPUT);
    let mut stderr = child
        .stderr
        .take()
        .expect("stderr is piped")
        .take(MAX_ERROR);
    let (read_out, read_err) =
        tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err),);
    let status = child.wait().await;
    let failed = |what: std::io::Error| RunError::Failed(format!("tmux: {what}"));
    read_out.map_err(failed)?;
    read_err.map_err(failed)?;
    if status.map_err(failed)?.success() {
        let mut lines: Vec<Vec<u8>> = out.split(|&b| b == b'\n').map(<[u8]>::to_vec).collect();
        if lines.last().is_some_and(Vec::is_empty) {
            lines.pop();
        }
        return Ok(lines);
    }
    let message = String::from_utf8_lossy(&err).trim().to_owned();
    if message.starts_with("no server running") || message.starts_with("error connecting to") {
        return Err(RunError::NoServer);
    }
    Err(RunError::Failed(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_quotes_whatever_tmux_would_read_as_syntax() {
        let paste = Cmd::new(["set-buffer", "-b", "b1", "--", "a \"$HOME\" ~x;\n\\é"]);
        let probe = Cmd::new(["display-message", "-p", "#{pane_id}"]);
        assert_eq!(
            String::from_utf8(line(&[paste, probe])).expect("ascii"),
            "\"set-buffer\" \"-b\" \"b1\" \"--\" \"a \\042\\044HOME\\042 \\176x\\073\\012\\134\\303\\251\" ; \
             \"display-message\" \"-p\" \"#{pane_id}\"\n"
        );
    }

    #[test]
    fn a_trailing_semicolon_stays_an_argument() {
        let cmds = [
            Cmd::new(["set-buffer", "--", "ls;"]),
            Cmd::new(["send-keys", "Enter"]),
        ];
        assert_eq!(
            argv(&cmds),
            ["set-buffer", "--", "ls\\;", ";", "send-keys", "Enter"]
        );
    }
}
