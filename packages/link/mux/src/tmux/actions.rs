//! What the phone asks of a pane. A command goes through the pane's session's control client
//! when one is attached, so it lands in order with the channels' typing; otherwise through a
//! one-shot tmux client.

use std::sync::{Arc, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use broski_mux_proto::{ErrorKind, ReplyError, SendGate, CLOSE_EXITED};

use super::client::Client;
use super::protocol::id;
use super::server::Cmd;
use super::structure::Pane;
use super::Inner;
use crate::broski::command_line;
use crate::connector::{
    AttachRequest, Attached, CreateRequest, SendOutcome, SendRequest, HUMAN_QUIET, PASTE_GAP,
};

/// Where a new terminal opens when the phone names no group.
const BROSKI_SESSION: &str = "broski";
const MAX_READ_LINES: u32 = 10_000;
/// Text a screen read answers with: escaped as JSON it stays well inside one answer.
const MAX_READ_BYTES: usize = 256 * 1024;

enum Route {
    Control(Arc<Client>),
    OneShot,
}

impl Inner {
    pub(super) async fn attach(
        &self,
        terminal: &str,
        request: AttachRequest,
    ) -> Result<Attached, ReplyError> {
        let pane = self.pane(terminal).await?;
        let client = self.client(pane.session)?;
        let attached = Arc::clone(&client).attach(&pane, &request).await;
        let state = self.lock();
        client
            .viewers
            .sync(&state.panes, &state.closing, CLOSE_EXITED);
        Ok(attached)
    }

    /// Pasted the way tmux pastes (`paste-buffer -p` brackets it when the program asked for
    /// that), then Enter after `PASTE_GAP`, as one command line on either route: tmux runs it in
    /// order and drops what follows a command that fails, so Enter is pressed only once the paste
    /// went in, and `run-shell -d` holds this client's commands meanwhile, so nothing typed
    /// through it lands in between.
    pub(super) async fn send(
        &self,
        terminal: &str,
        request: SendRequest,
    ) -> Result<SendOutcome, ReplyError> {
        let pane = self.pane(terminal).await?;
        if request.gate == SendGate::RequireIdle {
            return Ok(SendOutcome::Unsupported);
        }
        let route = self.route(pane.session);
        if self.typing(&route, pane.session).await? {
            return Ok(SendOutcome::HumanTyping);
        }
        let buffer = {
            let mut state = self.lock();
            state.buffers += 1;
            format!("broski-{}", state.buffers)
        };
        let target = format!("%{}", pane.id);
        let text = request.text.replace("\r\n", "\n");
        let mut cmds = vec![
            Cmd::new(["set-buffer", "-b", &buffer, "--", &text]),
            Cmd::new(["paste-buffer", "-d", "-p", "-b", &buffer, "-t", &target]),
        ];
        if request.submit {
            let gap = PASTE_GAP.as_secs_f64().to_string();
            cmds.push(Cmd::new(["run-shell", "-d", &gap]));
            cmds.push(Cmd::new(["send-keys", "-t", &target, "Enter"]));
        }
        self.run(&route, &cmds).await?;
        Ok(SendOutcome::Sent)
    }

    /// The last `lines` lines of the pane's scrollback and screen, its blank bottom left out; with
    /// `lines` 0 the screen alone.
    pub(super) async fn read_screen(
        &self,
        terminal: &str,
        lines: u32,
    ) -> Result<String, ReplyError> {
        let pane = self.pane(terminal).await?;
        let target = format!("%{}", pane.id);
        let start = format!("-{}", lines.min(MAX_READ_LINES));
        let mut capture = vec!["capture-pane", "-p", "-J", "-t", &target];
        if lines > 0 {
            capture.extend(["-S", &start]);
        }
        let captured = self
            .run(&self.route(pane.session), &[Cmd::new(capture)])
            .await?;
        Ok(screen_text(&captured, lines))
    }

    pub(super) async fn interrupt(&self, terminal: &str) -> Result<(), ReplyError> {
        let pane = self.pane(terminal).await?;
        let keys = Cmd::new(["send-keys", "-t", &format!("%{}", pane.id), "C-c"]);
        self.run(&self.route(pane.session), &[keys]).await.map(drop)
    }

    /// A window in the group's session (right after a window group), or in a session of its own
    /// named `broski` when the phone names none.
    pub(super) async fn create(&self, request: CreateRequest) -> Result<String, ReplyError> {
        let _one = self.creating.lock().await;
        let mut args: Vec<String> = match request.group.as_deref() {
            None => match self.session_named(BROSKI_SESSION) {
                Some(session) => words(&["new-window", "-t", &format!("${session}:")]),
                None => words(&["new-session", "-d", "-E", "-s", BROSKI_SESSION]),
            },
            Some(group) if id(group.as_bytes(), b'$').is_some() => {
                words(&["new-window", "-t", &format!("{group}:")])
            }
            Some(group) if id(group.as_bytes(), b'@').is_some() => {
                words(&["new-window", "-a", "-t", group])
            }
            Some(group) => {
                return Err(ReplyError::new(
                    ErrorKind::Invalid,
                    format!("no tmux group {group}"),
                ))
            }
        };
        args.extend(words(&["-P", "-F", "#{pane_id}", "-c"]));
        args.push(request.cwd.replace('#', "##"));
        if let Some(argv) = &request.argv {
            args.push("--".to_owned());
            args.extend(window_command(argv));
        }
        let printed = self.server.run(&[Cmd::new(args)]).await?;
        let pane = printed
            .first()
            .and_then(|line| id(line, b'%'))
            .ok_or_else(|| ReplyError::new(ErrorKind::ProviderOffline, "tmux named no pane"))?;
        self.refresh().await;
        Ok(format!("%{pane}"))
    }

    pub(super) async fn close(&self, terminal: &str) -> Result<(), ReplyError> {
        let pane = self.pane(terminal).await?;
        self.lock().closing.insert(pane.id);
        let kill = Cmd::new(["kill-pane", "-t", &format!("%{}", pane.id)]);
        if let Err(error) = self.run(&self.route(pane.session), &[kill]).await {
            self.lock().closing.remove(&pane.id);
            return Err(error);
        }
        self.refresh().await;
        Ok(())
    }

    /// The pane as last listed, listed again when it is not known yet: a terminal just created.
    async fn pane(&self, terminal: &str) -> Result<Pane, ReplyError> {
        let missing = || ReplyError::new(ErrorKind::NotFound, format!("no tmux pane {terminal}"));
        let pane = id(terminal.as_bytes(), b'%').ok_or_else(missing)?;
        if let Some(found) = self.lock().panes.get(&pane).cloned() {
            return Ok(found);
        }
        self.refresh().await;
        self.lock().panes.get(&pane).cloned().ok_or_else(missing)
    }

    /// The session's control client, attached now if it has none.
    fn client(&self, session: u32) -> Result<Arc<Client>, ReplyError> {
        let mut state = self.lock();
        if let Some(client) = live(state.clients.get(&session)) {
            return Ok(client);
        }
        let client = Client::start(
            &self.server,
            session,
            Arc::clone(&self.nudge),
            self.report.clone(),
        )
        .map_err(|error| {
            ReplyError::new(
                ErrorKind::ProviderOffline,
                format!("tmux did not start: {error}"),
            )
        })?;
        let client = Arc::new(client);
        state.clients.insert(session, Arc::downgrade(&client));
        Ok(client)
    }

    fn route(&self, session: u32) -> Route {
        live(self.lock().clients.get(&session)).map_or(Route::OneShot, Route::Control)
    }

    async fn run(&self, route: &Route, cmds: &[Cmd]) -> Result<Vec<Vec<u8>>, ReplyError> {
        match route {
            Route::Control(client) => client.commands.run(cmds).await,
            Route::OneShot => Ok(self.server.run(cmds).await?),
        }
    }

    /// Someone typed into the session within `HUMAN_QUIET`: through a channel here, or at a
    /// terminal attached to it. tmux keeps a client's last key press in whole seconds.
    async fn typing(&self, route: &Route, session: u32) -> Result<bool, ReplyError> {
        if let Route::Control(client) = route {
            if client.viewers.typed_recently() {
                return Ok(true);
            }
        }
        let format = "#{client_control_mode} #{client_activity}";
        let clients = Cmd::new(["list-clients", "-t", &format!("${session}"), "-F", format]);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let quiet = HUMAN_QUIET.as_secs() + 1;
        let listed = self.run(route, &[clients]).await?;
        Ok(listed.iter().any(|line| {
            let line = String::from_utf8_lossy(line);
            let activity = line
                .strip_prefix("0 ")
                .and_then(|at| at.parse::<u64>().ok());
            activity.is_some_and(|at| at + quiet > now)
        }))
    }

    fn session_named(&self, name: &str) -> Option<u32> {
        let state = self.lock();
        let pane = state
            .panes
            .values()
            .find(|pane| pane.session_name == name)?;
        Some(pane.session)
    }
}

fn live(client: Option<&Weak<Client>>) -> Option<Arc<Client>> {
    client
        .and_then(Weak::upgrade)
        .filter(|client| !client.viewers.ended())
}

fn words(words: &[&str]) -> Vec<String> {
    words.iter().map(|word| (*word).to_owned()).collect()
}

/// tmux runs a lone word through the shell and execs several directly, so a single word is
/// quoted for the shell to split back into exactly that word.
fn window_command(argv: &[String]) -> Vec<String> {
    match argv {
        [_] => vec![command_line(argv)],
        _ => argv.to_vec(),
    }
}

/// The last `lines` rows of what was captured, or all of them for `lines` 0 (the screen alone).
fn screen_text(captured: &[Vec<u8>], lines: u32) -> String {
    let mut rows: Vec<String> = captured
        .iter()
        .map(|row| String::from_utf8_lossy(row).into_owned())
        .collect();
    while rows.last().is_some_and(|row| row.trim_end().is_empty()) {
        rows.pop();
    }
    let keep = match lines {
        0 => rows.len(),
        lines => usize::try_from(lines).unwrap_or(usize::MAX),
    };
    let text = rows[rows.len().saturating_sub(keep)..].join("\n");
    if text.len() <= MAX_READ_BYTES {
        return text;
    }
    let mut start = text.len() - MAX_READ_BYTES;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_owned()
}
