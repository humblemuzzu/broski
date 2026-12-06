//! tmux end to end: a test phone over the real link drives the real daemon, its hub and a real
//! tmux server on a private socket, never the person's own.

mod common;

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use broski_link_daemon::{Discovery, LoginShell};
use broski_mux::testing::login_shell;
use broski_mux::{TmuxDiscovery, TmuxServer};
use broski_mux_proto::{AttachAnswer, FullState, HelloAnswer, SizeControl, CLOSE_CLOSED};
use common::daemon::{Options, TestDaemon};
use common::mux::{ask, history, next_out, result, type_keys, until_output, Out, WAIT};
use common::phone::Phone;
use common::scenario::pair_lan_phone;
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::time::Instant;

/// A tmux server on a private socket with one session `test`, 120x40, killed with the test; its
/// shells have the dir as their HOME.
struct PrivateTmux {
    dir: TempDir,
    shell: LoginShell,
}

impl PrivateTmux {
    fn start() -> PrivateTmux {
        let dir = tempfile::tempdir().expect("a temp dir");
        let shell = login_shell(dir.path());
        let tmux = PrivateTmux { dir, shell };
        tmux.run(&[
            "-f",
            "/dev/null",
            "new-session",
            "-d",
            "-s",
            "test",
            "-x",
            "120",
            "-y",
            "40",
        ]);
        tmux.run(&["set-option", "-g", "default-shell", "/bin/sh"]);
        tmux
    }

    fn socket(&self) -> PathBuf {
        self.dir.path().join("sock")
    }

    /// The daemon's only provider: this server's panes.
    fn sources(&self) -> Vec<Box<dyn Discovery>> {
        vec![Box::new(TmuxDiscovery::new(
            self.shell.clone(),
            TmuxServer::Socket(self.socket()),
        ))]
    }

    fn run(&self, args: &[&str]) -> String {
        let output = Command::new("tmux")
            .arg("-S")
            .arg(self.socket())
            .args(args)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &self.shell.home)
            .env("SHELL", "/bin/sh")
            .output()
            .expect("tmux runs");
        assert!(output.status.success(), "tmux {args:?}");
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn show(&self, target: &str, format: &str) -> String {
        self.run(&["display-message", "-p", "-t", target, format])
    }
}

impl Drop for PrivateTmux {
    fn drop(&mut self) {
        let _ = Command::new("tmux")
            .arg("-S")
            .arg(self.socket())
            .arg("kill-server")
            .output();
    }
}

async fn attach(phone: &mut Phone, id: u64, terminal: &str, mode: &str) -> AttachAnswer {
    let params = json!({
        "terminal": terminal, "mode": mode, "cols": 80, "rows": 24, "cell_w": 8, "cell_h": 16,
    });
    result(ask(phone, id, "mux.attach", params).await)
}

/// Rescans until the daemon lists `terminal`: tmux is looked for once the login shell answered.
async fn until_listed(phone: &mut Phone, terminal: &str) {
    let deadline = Instant::now() + WAIT;
    for id in (100..).step_by(2) {
        let state: FullState = result(ask(phone, id, "mux.subscribe", json!({})).await);
        if state.terminals.iter().any(|listed| listed.id == terminal) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "the daemon never listed {terminal}"
        );
        result::<Value>(ask(phone, id + 1, "mux.rescan", json!({})).await);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_phone_watches_sends_to_types_into_sizes_and_closes_a_tmux_pane() {
    let tmux = PrivateTmux::start();
    tmux.run(&["new-window", "-d", "-t", "test"]);
    let options = Options {
        mux_sources: Some(tmux.sources()),
        ..Options::default()
    };
    let daemon = TestDaemon::start(options).await;
    let mut phone = pair_lan_phone(&daemon).await;
    let _: HelloAnswer =
        result(ask(&mut phone, 1, "mux.hello", json!({"client": "test phone"})).await);
    let pane = tmux.show("test", "#{pane_id}");
    let terminal = format!("tmux:default/{pane}");
    until_listed(&mut phone, &terminal).await;

    let watching = attach(&mut phone, 2, &terminal, "passive").await;
    assert_eq!(
        (watching.cols, watching.rows, watching.leads),
        (120, 40, false)
    );
    let Out::Reset(reset) = next_out(&mut phone, watching.channel).await else {
        panic!("a channel starts with a repaint");
    };
    let painted = history(&mut phone, watching.channel, reset).await;
    assert!(String::from_utf8_lossy(&painted).contains("$ "));
    assert_eq!(
        tmux.show("test", "#{window_width}x#{window_height}"),
        "120x40"
    );

    let send = json!({
        "terminal": terminal, "text": "echo sent-$((2+3))", "submit": true, "gate": "respect_human",
    });
    result::<Value>(ask(&mut phone, 3, "mux.send", send).await);
    until_output(&mut phone, watching.channel, "sent-5").await;
    let read: Value = result(
        ask(
            &mut phone,
            4,
            "mux.read",
            json!({"terminal": terminal, "lines": 5}),
        )
        .await,
    );
    assert!(
        read["text"]
            .as_str()
            .is_some_and(|text| text.contains("sent-5")),
        "{read}"
    );

    type_keys(&mut phone, watching.channel, "echo \"<$(stty size)>\"\r").await;
    let (_, seen) = until_output(&mut phone, watching.channel, "<24 80>").await;
    let taken = SizeControl {
        cols: 80,
        rows: 24,
        phone_leads: true,
        repaint_follows: false,
    };
    assert!(
        seen.contains(&Out::Size(taken)),
        "typing took the size: {seen:?}"
    );
    assert_eq!(
        tmux.show("test", "#{window_width}x#{window_height}"),
        "80x24"
    );

    let status = daemon.ask(json!({"cmd": "status"})).await;
    let providers = status["mux"]["providers"].as_array().expect("providers");
    assert!(providers
        .iter()
        .any(|p| p["id"] == "tmux:default" && p["state"] == "connected"));

    let other = tmux.run(&["list-panes", "-t", "test:1", "-F", "#{pane_id}"]);
    let other_terminal = format!("tmux:default/{other}");
    until_listed(&mut phone, &other_terminal).await;
    let closing = attach(&mut phone, 5, &other_terminal, "passive").await;
    result::<Value>(
        ask(
            &mut phone,
            6,
            "mux.close",
            json!({"terminal": other_terminal}),
        )
        .await,
    );
    let closed = loop {
        if let Out::Close(closed) = next_out(&mut phone, closing.channel).await {
            break closed;
        }
    };
    assert_eq!(closed.reason, CLOSE_CLOSED);

    daemon.stop().await;
}
