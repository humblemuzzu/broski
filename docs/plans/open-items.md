# Open items

Work left over on purpose, with what is already known, so the next session starts from facts.

## 1. Claude Code runs started from the phone outlive a bridge restart (done)

A Claude Code session the bridge hosts used to stop mid-run whenever the bridge process died: the SDK spawned
`claude` with stdio pipes the bridge owned. It is done the way Pi's was (Claude Code README D32, Pi README §1.1):

- **A holder per hosted CLI**, on a holder kit both backends share (`packages/bridge/src/adapter-kit/holder/`):
  `<bridge> __cc-holder <dir>` owns `claude`'s stdio through the SDK's `Options.spawnClaudeCodeProcess`, keeps a
  replay since the session was last at rest, and a new bridge takes it over at start with a fresh `query()` that joins
  the running CLI (a repeated `initialize`; the CLI sends again the requests it is blocked on). The run reopens under a
  new RunId with its prompt, abortable; an ask pending across the restart is answered once.
- **The daemon stops a bridge gracefully** (`packages/link/daemon/src/supervisor.rs`): SIGTERM, then SIGKILL after
  10 s, so its teardown lets the holders go instead of the CLIs dying with it.
- **A holder that died too** (a reboot): the next bridge has the CLI re-run the interrupted turn
  (`CLAUDE_CODE_RESUME_INTERRUPTED_TURN`, for that one launch).

The conformance driver declares `runsSurviveRestart: true` and passes `sessionsSurviveARestart` on the real CLI;
`integration/bridge_restart.test.ts` SIGKILLs a bridge running in a process of its own mid-tool and sees the run
finish on the next, with an ask pending across it, with the holder killed too, and with the holder killed alone (its
`claude` is ended before another re-runs the turn). A holder lives in a directory of its own, so `/clear` and reopening
the session it left never share one; a session taken over at rest opens in the mode, model and effort its CLI runs.

Under launchd: a LaunchAgent with the installed service's keys (no `AbandonProcessGroup`) started a real
`__cc-holder`; `launchctl bootout` ended the job's process group, and the holder (a group of its own, re-parented to
launchd) and the process it held stayed alive; `stopHolders` (what `broski stop` runs) then ended both. What is left
is §2's run of the installed service itself with a phone attached.

## 2. Bridge restarts under the installed services are not verified live

Hosted Pi and Claude Code sessions survive a bridge restart when the daemon runs in tmux (verified on this Mac).
Both start their holders through the shared kit (`adapter-kit/holder/link.ts`, a detached spawn: a process group of
its own), and a holder started from a LaunchAgent survived the job's stop (§1). Not run: the installed service.

- **macOS launchd** (`src/platform/service/launchd.ts`): verify with `broski install`, a hosted run from the phone,
  `launchctl kickstart -k gui/$UID/com.broski.link`, then the `__pi-holder` / `__cc-holder` process and its agent still
  alive and the phone showing the run going on. This Mac runs the daemon in tmux (`scripts/dev-daemon.sh`), so the
  check means stopping that daemon for the length of it.

## 3. A background agent's progress on its row

Claude Code reports what a background agent does (`task_progress`: the tool it runs, then a summary about every 30 s)
on its Agent call, which ended when the agent went to the background, so the phone's background row shows the agent's
title alone (Claude Code README §10). The contract's `BackgroundTask` has no field for it; the child session streams the
agent's work meanwhile. Showing it on the row is a contract change (a `BackgroundTask.progress`, through the reducer,
`broski-contract` and both apps' rows), to make only if people ask what a background agent is doing without opening it.
