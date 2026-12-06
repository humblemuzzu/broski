//! The machine's files and git through the real bridge.

mod common;

use std::path::{Path, PathBuf};
use std::process::Command;

use broski_client::Machine;
use broski_contract::{
    ClientMessage, FileEncoding, FileRead, FsListRequest, FsListResult, FsReadRequest,
    FsReadResult, GitChange, GitStatusRequest, GitStatusResult, ServerMessage, WorkspaceInfo,
    WorkspaceInfoRequest, WorkspaceInfoResult,
};
use common::{answer, paired, phone, Mac};

/// git as the test runs it: no global or system configuration of the machine running the tests.
fn git(repo: &Path, args: &[&str]) {
    let status = Command::new("git")
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(args)
        .current_dir(repo)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .status()
        .expect("git runs");
    assert!(status.success(), "git {args:?}");
}

/// A repository in the bridge's home with one commit, and its README changed since.
fn repository(mac: &Mac) -> PathBuf {
    let repo = mac.root().join("repo");
    std::fs::create_dir(&repo).expect("the repository");
    git(&repo, &["init", "-q"]);
    std::fs::write(repo.join("README.md"), "hello\n").expect("a file");
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "first"]);
    std::fs::write(repo.join("README.md"), "hello again\n").expect("a change");
    repo
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

async fn workspace_info(machine: &Machine) -> WorkspaceInfo {
    let info = ClientMessage::WorkspaceInfo(WorkspaceInfoRequest {
        request_id: String::new(),
    });
    answer(machine, info, |answer| match answer {
        ServerMessage::WorkspaceInfoResult(answer) => match answer.result {
            WorkspaceInfoResult::Accepted(info) => Some(info),
            WorkspaceInfoResult::Rejected(_) => None,
        },
        _ => None,
    })
    .await
}

async fn names_in(machine: &Machine, directory: &Path) -> Vec<String> {
    let list = ClientMessage::FsList(FsListRequest {
        request_id: String::new(),
        path: text(directory),
        cursor: None,
        limit: None,
        hidden: None,
    });
    let listed = answer(machine, list, |answer| match answer {
        ServerMessage::FsListResult(answer) => match answer.result {
            FsListResult::Accepted(listed) => Some(listed),
            FsListResult::Rejected(_) => None,
        },
        _ => None,
    })
    .await;
    listed.entries.into_iter().map(|entry| entry.name).collect()
}

async fn read_file(machine: &Machine, file: &Path) -> FileRead {
    let read = ClientMessage::FsRead(FsReadRequest {
        request_id: String::new(),
        path: text(file),
        offset: None,
        length: None,
    });
    answer(machine, read, |answer| match answer {
        ServerMessage::FsReadResult(answer) => match answer.result {
            FsReadResult::Accepted(read) => Some(read),
            FsReadResult::Rejected(_) => None,
        },
        _ => None,
    })
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_are_listed_and_read_through_the_bridge() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let repo = repository(&mac);
    let info = workspace_info(&machine).await;
    assert!(info.git);
    assert!(info.roots.contains(&mac.root_text()));
    let names = names_in(&machine, &repo).await;
    assert_eq!(names, ["README.md"], "the .git directory is hidden");
    let read = read_file(&machine, &repo.join("README.md")).await;
    assert_eq!(read.encoding, FileEncoding::Utf8);
    assert_eq!(read.content, "hello again\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn git_status_reports_the_changed_file() {
    let mac = Mac::on_lan().await;
    let phone = phone();
    let machine = paired(&phone, &mac).await;
    let repo = repository(&mac);
    let status = ClientMessage::GitStatus(GitStatusRequest {
        request_id: String::new(),
        cwd: text(&repo),
    });
    let status = answer(&machine, status, |answer| match answer {
        ServerMessage::GitStatusResult(answer) => match answer.result {
            GitStatusResult::Accepted(status) => Some(status),
            GitStatusResult::Rejected(_) => None,
        },
        _ => None,
    })
    .await;
    let unstaged: Vec<(&str, GitChange)> = status
        .unstaged
        .iter()
        .map(|change| (change.path.as_str(), change.change))
        .collect();
    assert_eq!(unstaged, [("README.md", GitChange::Modified)]);
    assert!(status.staged.is_empty() && status.untracked.is_empty());
}
