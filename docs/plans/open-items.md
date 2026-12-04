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
finish on the next, with an ask pending across it, and with the holder killed too.

What is left: the same live check under launchd as §2 asks for Pi (`__cc-holder` and its `claude` alive after
`launchctl kickstart -k`, the phone showing the run going on).

## 2. Bridge restarts under the installed services are not verified live

Hosted Pi sessions survive a bridge restart when the daemon runs in tmux (verified on this Mac). Under the
installed services it is reasoned, not run:

- **macOS launchd** (`src/platform/service/launchd.ts`, unchanged): launchd kills by process group and the
  holder leaves the bridge's group with `setsid`, so it should survive. Verify: `broski install`, start a
  hosted run from the phone, `launchctl kickstart -k gui/$UID/com.broski.link`, check the
  `__pi-holder` process and its `pi` are still alive and the phone shows the run going on.
