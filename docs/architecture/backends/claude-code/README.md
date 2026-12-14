# The Claude Code adapter

The contract backend for Claude Code (`packages/bridge/src/backends/claude-code/`). It implements `AgentBackend`
(`src/contract/backend.ts`, [contract README](../../contract/README.md) §5) on `@anthropic-ai/claude-agent-sdk`
**0.3.346** (exact pin), whose package names the CLI it was released with: `claudeCodeVersion` **2.1.346**. It drives
the `claude` the user installed; the bridge carries no Claude Code binary. It is registered in every bridge
(`server/contract-backends.ts`) and passes all 30 conformance rules against the real CLI
(`src/__tests__/claude-code/conformance/`).

It serves no ops, custom tools, hook activities or prompt suggestions: the phone is not where those are managed.

Evidence below cites the installed SDK (`sdk.d.ts`, `sdk.mjs` of 0.3.346 unless a fact names an older version), the
hooks reference (<https://code.claude.com/docs/en/hooks>), and the tests that hold each fact to the real CLI. Decisions
are numbered D1–D33; the code cites them by these numbers. A fact marked "measured on" or "read in" an older CLI was
seen there and has not been measured again since.

**Contents.** [1 Layout](#1-layout) · [2 Process and hosting](#2-process-and-hosting) ·
[3 Runs and input](#3-runs-and-input) · [4 Asks](#4-asks) · [5 Mapping](#5-mapping-sdk-frames-to-contract-events) ·
[6 Store](#6-store) · [7 Terminal sessions](#7-terminal-sessions-and-the-hook) · [8 Capabilities](#8-capabilities) ·
[9 Tests](#9-tests) · [10 Limits](#10-limits-and-known-gaps)

## 1. Layout

```
backends/claude-code/
  factory.ts        claudeCodeBackendFactory(options) → BackendFactory
  backend.ts        the AgentBackend over the parts; dispose order
  services.ts       the factory's options and the services every part shares
  traits.ts         CLAUDE_CODE_TRAITS (D30)
  ports.ts, ports/  the seams between the parts
  ids.ts cursor.ts bounds.ts json.ts catalog-feed.ts phone-text.ts trash.ts
  permission-modes.ts modes.ts commands.ts status.ts open-session.ts owned.ts
  handoff.ts        a hosted session let go to a terminal (D33)
  sdk/              the ClaudeSdk port over the SDK (D6), command_lifecycle, interrupt and control-refusal typing
  process/          the CLI's env, a host's options, the open inbox, the probe, the wait on initialize, the version
                    check, the bypass rule
  models/           the catalogue: models, startup refusals, the cache, the config watch, broski_notify's issues
  holder/           the process that keeps a hosted session's claude across bridge restarts, its replay log and
                    what it keeps of the CLI's settings (D32)
  live/             one host per hosted session: the CLI process and its holder, runs, queue, Stop and stopping
                    one background task, settings, children, taking over what an earlier bridge's holders kept (D32)
  mapping/          SDK frames → contract events
  ui/               the ask desk: permissions, questions, forms, plan approval
  store/            sessions, history, forks and titles read from the CLI's files
  terminal/         a terminal claude's session: tail, watch-only sessions, the hook installer and its asks
  files/            strict, atomic edits of a user's JSON file

src/server/
  claude-cli-path.ts       which claude the bridge runs (D3)
  claude-code-backend.ts   the factory options production passes; EXPECTED_CLAUDE_CLI_VERSION
  claude-code-wiring.ts    the hook receiver and the factory, from claudeCode.terminalAsks
  claude-code-hooks.ts     the hook installed into, or removed from, the user's settings after listen
  holder-command.ts        the bridge binary started again as a holder (D32)
  cc-terminal-hook.ts      the hook's receiver behind the loopback listener
src/tls-loopback.ts        the loopback certificate a terminal claude trusts (D29)
src/doctor/checks/claude-cli.ts   the doctor's check of the same binary
```

## 2. Process and hosting

### D1. One host per open session, outliving `OpenSession`

A host (`live/host.ts`) owns one `query()` whose prompt is an `AsyncIterable` inbox that stays open between runs
(`process/inbox.ts`; a string prompt would close stdin at the end of the first run), and one consumer loop over its
frames (`live/consumer.ts`). `OpenSession.close()` detaches the sink only: contract rule 25 (close aborts nothing, an
ask pending at close is in the next open's snapshot). The process ends when the host is idle (no run, ask,
compaction, retry or queued input) **and** detached, after a 30 s grace (`live/shutdown.ts` `IDLE_GRACE_MS`), and at
`dispose()`, where a host with work under way lets its CLI go on under its holder instead (D32). A process that ended
while the host lives is started again on the next need, resuming the session.

A start is done once the CLI answered `initialize` (`live/process-slot.ts`), bounded like a probe by 20 s
(`process/startup-wait.ts`), so `open` waits for that answer (normally a few hundred ms) and so does the prompt or
setting that restarts an ended process. A CLI that refuses to start rejects that `open` or prompt in the phone's words
(`models/startup-failures.ts`, D8): until the answer, a `result` carrying `startup_failure_reason` is the start's answer
and the process ending is the start failing, so neither reaches the session as a turn or a crash
(`live/startup_refusal.test.ts`: a broken `.claude.json` rejects the open; a session whose transcript went missing
under its host rejects the next prompt `not_found`, CLI 2.1.336's `resume_target_not_found`). The one refusal a start
gets past is `sideload_flags_disabled` for the bridge's own MCP server: the slot makes the same start once more without
it (D5). A start that failed wrote nothing, so a restart after it is not taken for a resume, and a new session whose
start failed is not recorded as the bridge's (D25). After `/clear` the conversation goes on under the session the
CLI's next `init` names, which it writes at once: CLI 2.1.336's `conversation_reset` names no session (its
`new_conversation_id` is the frame's own `uuid`, and neither the transcript, the register nor the frames that follow
use it), so the host waits for the first frame naming another session (`live/frame-handler.ts`), and the session
counts as not written until that `init` (`live/clear.test.ts`: the new id has the CLI's transcript and register entry).

### D2. The session id is ours from the start

A new session passes a fresh UUID as `Options.sessionId`, so its `SessionRef` exists when `open` resolves, before
any `system/init`; a stored one passes `resume`. A restarted process resumes once the CLI wrote the file.

### D3. The user's `claude`, found once, as a value

`server/claude-cli-path.ts` is the only place that finds it: the bridge config key `claudeCode.cliPath` when it
names a file, else `claude` on `PATH`. By then `PATH` is the user's login shell's: `serve.ts` applies the login-shell
environment (`platform/shell-env.ts`) before it builds the Claude Code wiring, and the factory resolves the path when
the backend starts. The answer is a value (`CliLocation`): no binary is an `error` issue in `status()` with
`usable: false` and a fix text, and every read that needs the CLI is rejected `backend_error`; nothing throws. The
doctor runs the same resolver and `claude --version` in a scratch home. The SDK spawns `pathToClaudeCodeExecutable`
directly unless it ends in `.js`/`.mjs`/`.ts`/`.tsx`/`.jsx` (which it runs with a JavaScript runtime), so a native
binary, a symlink to one (the native installer's `~/.local/bin/claude`) and an npm shim all run as the terminal runs
them.

`EXPECTED_CLAUDE_CLI_VERSION` is the SDK package's `claudeCodeVersion`. The CLI's `initialize` answer names its own
version, and a different one is a `warning` issue in `status()` that names both (`process/version-check.ts`); the
session stays usable, since the user's CLI updates on its own schedule. The warning adds that sessions from the phone
get broski_notify only from `MIN_CLI_INITIALIZE_MCP` (2.1.326, D5) on, and only when the CLI is older than that.

### D4. The CLI's environment

`Options.env` replaces the whole environment, so every CLI gets the bridge's login-shell environment plus
`CLAUDE_AGENT_SDK_CLIENT_APP=broski/<version>`, `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` (without it no
`session_state_changed` arrives, and runs could not end, D8) and `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1` (a known
startup refusal arrives as a `result` carrying `startup_failure_reason`, not stderr alone; `sdk.d.ts`
`SDKResultError.startup_failure_reason`). `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_AGENT_SDK_VERSION` are dropped when
inherited from a terminal `claude`, so the SDK stamps its own (`process/env.ts`).

### D5. The options of every host

`process/options.ts`: `cwd`, `env` (D4), `pathToClaudeCodeExecutable` (D3), `permissionMode` always explicit (omitted is
not `default`), `includePartialMessages` (text and thinking deltas), `forwardSubagentText` (a subagent's text, D20),
`agentProgressSummaries`, `systemPrompt: {type: "preset", preset: "claude_code"}` (the CLI's own prompt, as the terminal
has it), `canUseTool` and `onElicitation` (D15), `sessionId` or `resume` (D2), and `model` / `effort` when the person
chose them, `perTaskStopAffordance: true` (Stop spares background tasks, each stopped from its row, D9), and
`askWhenAutoModeCannotCheck: true` (a call auto mode's safety check cannot run for is asked, not refused, D15: every
`canUseTool` ask waits for a person, D16, which is the condition `sdk.d.ts` sets for it).
`allowDangerouslySkipPermissions` is passed only where neither the uid nor the settings turn bypass off
(D13). When `bridgeTools.notify` is enabled and the installed CLI is at least `MIN_CLI_INITIALIZE_MCP` (2.1.326,
`process/version-check.ts`: 0.3.336 `sdk.d.ts` `Options.mcpServersDelivery`, "Requires Claude Code 2.1.326 or newer"; an
older one started with servers fails at startup), each host also attaches Broski's loopback HTTP MCP server
(`server/claude-code-mcp.ts`, `live/mcp-hold.ts`) via `mcpServers` + `mcpServersDelivery: "initialize"`, exposing
only `broski_notify` (never duplicating native `AskUserQuestion` or `ExitPlanMode`) and rebinding its lease across
`conversation_reset`. The tool runs unasked by a flag-settings rule, `settings: {permissions: {allow:
["mcp__broski__broski_notify"]}}` with `settingsDelivery: "argv"` (no secrets sit in that rule; explicit `"argv"`
silences 0.3.345's unset-delivery deprecation warning while keeping CLI 2.1.326 support and letting a restarted bridge
adopt holders launched without `--initialize-fields=settings`): a bare `allowedTools` entry does the same, but then the
SDK warns at every launch
that it shadows `canUseTool` (`CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`, which it raises for bare `allowedTools` names and
for `bypassPermissions`, and not for settings rules; `integration/mcp_notify.test.ts` runs the tool unasked).
`spawnClaudeCodeProcess` hands the spawn to the session's holder (D32). Never set: `settingSources` (the user's settings load as in the terminal), `persistSession:
false`, `sessionStore`, `permissionPrompts`, `hooks`.

The bridge's own server never breaks a session. Managed settings that set `disableSideloadFlags` (honoured from managed
settings only, `Settings.disableSideloadFlags`) refuse a launch that brings MCP servers of its own, the stdin form
included (`sideload_flags_disabled`, `spike/sideload.test.ts`), and start one without: the catalogue reads it through
`resolveSettings` as an effective value whose provenance is `managed`, and a host then launches without the server while
`status()` says broski_notify is off and why (`integration/mcp_notify.test.ts`). `status()` reads the settings afresh
every time and keeps that read; a launch takes the last read, which a config-watch invalidation drops. A policy that
arrives after that read (an MDM profile installed later; the managed files are not watched), or one `resolveSettings`
does not show at all, lets one launch carry the server: the CLI refuses it, the host's process slot
(`live/process-slot.ts`) tells the catalogue and makes the same start once more without the server, which the CLI does
not refuse, so the open or prompt goes on. The catalogue remembers the refusal until the next invalidation: every later
launch goes without the server and `status()` says broski_notify is off, so no launch is spawned twice for it
(`catalogue/settings_reads.test.ts`). After a launch that carried the server, `initializationResult().mcp_servers_applied`
must be `true` (absent counts as not applied, `sdk.d.ts`); otherwise one line goes to stderr and `status()` warns that
broski_notify is not active, until a later launch has it applied (`models/notify-issues.ts`).

`agentProgressSummaries` costs a little: the CLI forks a running subagent's conversation about every 30 s for a
summary, a small billed call on the subagent's model and prompt cache, made only while the conversation changes
(`sdk.d.ts` `Options.agentProgressSummaries`); the summary is the progress shown on the Agent call (D22).

### D6. The SDK's session functions run in process, under the bridge's config dir

`listSessions`, `getSessionInfo`, `getSessionMessages`, `getSubagentMessages`, `listSubagents`, `forkSession`,
`renameSession` and `resolveSettings` read `CLAUDE_CONFIG_DIR` from the environment of the thread they run in; their
options have none. The bridge's `process.env` is the login shell's (D3) and the CLI gets the same variable through
D4, so both read one config dir, and `ClaudeSdk.configRoot()` resolves it as the SDK does (`sdk/claude-sdk.ts`).
Tests, which run many homes in one process, inject an SDK whose session functions run in a worker thread started
with the home's environment (`__tests__/claude-code/helpers/isolated-sdk.ts`): some functions read the variable only
after their first `await`, so swapping `process.env` around a call would leak between tests.

### D7. The catalogue: a probe, a cache, the status

Models, commands and the account come from the CLI's `initialize` answer. With no host for the cwd, a probe
(`process/probe.ts`) starts a `query()` with an empty inbox, `settings: {disableAllHooks: true}` with
`settingsDelivery: "argv"` (a project's `SessionStart` hook would otherwise run, and a probe runs before the CLI's
version is known) and `persistSession: false`, awaits `initializationResult()` and the skill
names `reloadSkills()` lists, and closes it once (answered or failed, after its frames drained, so a refusal's
`result` is read); it is bounded by 20 s (`process/startup-wait.ts`), since no control request has a timeout of its
own, and the catalogue's `dispose()` (first after the config watch in `backend.ts`) aborts a probe in flight, its CLI
closed before dispose resolves, and starts none after. A probe without a project runs in the bridge's state dir, never
the user's home, whose `.claude` the CLI would read as a project's. Answers are cached per cwd in memory and in
`<stateDir>/catalog.json` for 24 h, keyed by the binary's realpath (the native installer's `~/.local/bin/claude` link
points at each new version), size and mtime (an npm update replaces the file at the same path), so a bridge started
after an update reads none of the old answers back; one is also dropped once the catalogue knows the CLI reports
another `claude_code_version` than its own, which covers an update while the bridge runs and a `claude` that is a
wrapper script; a host's own `initialize`, `commands_changed`, and a change the config watch sees refresh them
(`models/catalog.ts`, `catalog-cache.ts`, `config-watch.ts`). The watch covers the user's config dir and each tracked
project's `.claude`: the commands, skills, agents and output-styles folders, `settings.json` and
`settings.local.json`, and the project's `.mcp.json`, each also when it appears later. `.claude.json` (the user's MCP
servers) is not watched: Claude Code rewrites it for its own bookkeeping, probes and hosted sessions included. Claude
Code also writes `settings.local.json` itself, once for every "always allow" a person answers (the rule goes into
`permissions.allow`; measured: each such answer invalidated the project once, three `catalog_invalidated` and a probe
on the next read). An allow rule lists no model, command or mode, so a settings file counts only when, once its writes
settled, what is left of it without `permissions.allow` changed (`models/settings-view.ts`), and a project's `.claude`
appearing with none of the watched folders in it counts only through its settings files
(`integration/always_allow_catalogue.test.ts`).

`status()` reuses an answer younger than a minute, else probes: not installed, refused at startup (in words for the
reason, `models/startup-failures.ts`), signed out (`firstParty` with no key, token or sign-in, `models/account-state.ts`),
or answered; the version warning (D3), a hook that a URL list blocks (D29) and broski_notify left off or not applied
(D5) are added, all from one read of the user's and managed settings. It never fails.

Commands (`commands.ts`): what a user, project, plugin or MCP server defined first, then the CLI's own, each group in
the CLI's order; skills are marked from `reloadSkills()`; the built-ins the CLI tags terminal-oriented (`color`,
`doctor`, `exit`, `focus`, `reload-plugins`, `send-to-project`, `statusline`; `init.terminal_slash_commands`, held to
the real CLI by `catalogue/real_catalogue.test.ts`) are not listed.

### D32. A run outlives the bridge: the holder

A hosted `claude` is never the bridge's child. Before, the SDK spawned it with stdio pipes the bridge owned, so a bridge
that died (a crash, an upgrade, a restart) took the CLI and its run with it: a backend killed mid-tool reopened the
session with no run. Every hosted CLI now runs under a holder, as Pi's does (Pi README §1.1), on the same kit
(`adapter-kit/holder/`: the protocol, the holder process, the bridge's link, the backlog watch, the orphan policy, the
replay buffer, discovery); Claude Code adds its spec, its replay log and its takeover.

- **The holder** is the bridge binary again with `__cc-holder <dir>` (`src/index.ts`; from source
  `bun <entry> __cc-holder`, `server/holder-command.ts`), detached into a session of its own with `PATH`, `HOME`,
  `TMPDIR` and `LANG` alone. The bridge writes its spec once on its stdin (`holder/records.ts`): the command,
  arguments, folder and environment the SDK would have spawned `claude` with, the session id, and the MCP token the
  CLI is given (D5), and the mode, model and effort the CLI is launched with; never argv, never a file. Its directory
  is one no holder had before, `~/.broski/cc-hosts/<6 random characters>/` (`mkdtemp`, `0700`), so a launch only ever
  reaches the holder it started, and a holder never takes a socket another left: `/clear` moves the session a CLI
  holds while its holder stays where it is, and the session it left is then launched in a holder of its own
  (`live/clear.test.ts`). In it: `sock` and `holder.json` (`holderVersion`, `pid`, `sessionId`, `cliPid`,
  `agentStart` (how `ps` reads the CLI's start), `cwd`, `running`), rewritten when the session the CLI holds changes
  (`/clear`, the `init` that follows) or a turn starts or ends. A session's holder is found by the `sessionId` its
  `holder.json` names.
- **The seam** is `Options.spawnClaudeCodeProcess` (`sdk.d.ts` "Custom function to spawn the Claude Code process"):
  it returns `live/held-process.ts`, a `SpawnedProcess` whose stdin goes over the holder's socket and whose stdout is
  what the CLI writes. The SDK's own close (`sdk.mjs` `ProcessTransport.close`: stdin's end, 2 s, SIGTERM, 5 s,
  SIGKILL) is asked of the holder step by step (`eof`, then `signal`), so an intentional close (idle, delete,
  `dispose` of an idle host) ends the CLI as before. A kill that comes without that close is the SDK reaping its
  processes as the bridge exits (`process.on("exit")`): the CLI outlives it. The holder's own stop (`broski stop`, the
  orphan deadline: idle 10 min, running 4 h, asking 24 h, Pi's) runs the kit's ladder, whose first step Pi's holder
  widens to 16 s for a stop nobody asked for (Pi's README §1) and Claude Code's keeps.
- **The replay** (`holder/replay-log.ts`) is the session since it was last at rest (`session_state_changed` `idle`):
  the CLI's frames, and the bridge's own sends in their place (the CLI never echoes a prompt). Not kept: the answers to
  the dead bridge's control requests, which only it could match, and `keep_alive`. An ask (`control_request`) stays
  until a bridge answers it or the CLI withdraws it (`control_cancel_request`); at rest only a send the CLI has not
  finished (`command_lifecycle`) stays. Past 64 MiB the stream deltas of a message whose `assistant` frame is in go
  first, then all but the asks, and the replay says it is truncated: the host taken over then shows a warning that what
  the run did before shows once it has ended (Pi's words, `adapter-kit/holder/protocol.ts`). The hello also says when
  the run under way began (`runStartedAt`), which the run taken over keeps as its `startedAt`, and what the CLI is set
  to (`holder/cli-settings.ts`): the mode, model and effort it was launched with, then each one it reports
  (`system/init`, `system/status`) or accepts (the answer to a bridge's `set_permission_mode`, `set_model`,
  `apply_flag_settings`). A session at rest replays nothing that says them, so the host's snapshot starts from them
  (`live/stored-start.ts`).
- **Taking over** (`live/registry.ts`): at start the backend takes over every holder under its root, each under its
  session's lock; every open waits for that, and an open of a session whose holder runs takes the holder over rather
  than start a second CLI. The host's first `query()` joins the CLI the holder runs (`live/holder-starts.ts`): the SDK
  sends `initialize`, which the CLI answers again ("a repeated initialize from the process that owns the CLI's stdin",
  `sdk.d.ts` `hooks_applied`), and the CLI sends again every request it is still blocked on
  (`pending_permission_requests`, "Receivers must tolerate the same request_id also arriving as a live or replayed
  control_request frame and render it once"): the desk raises each request id once (D15). The replay goes through the
  same SDK, frame handler and mapper as live frames. The send it begins with starts the run (trigger `system`, a new
  RunId), and its `user_message` carries its `clientRequestId` from the owner journal (D10, D25); the run is cut where
  that send began (`store.lastChainUuid(session, before)`), so history and run do not overlap (D26). The CLI's MCP
  token comes back in the hello and is admitted again (`mcp/session-tokens.ts`), so `broski_notify` goes on working.
  A takeover that fails lets the holder go and never stops its CLI.
- **Shutdown**: `dispose` lets a host with work under way go (its socket closed, no stdin EOF; the SDK's query ends as
  if its process had exited cleanly) and ends the idle ones as before (43 ms for one of each, measured). The daemon
  ends a bridge with SIGTERM, so its teardown runs ([daemon](../../connectivity-v2/daemon.md#bridge-supervision)).
- **A socket lost** while both run on (a backlog dropped by the holder, `backlog.ts`): the host ends what it shows (its
  run `backend_unavailable`, its asks expired for the phone; nothing reaches the CLI) and the registry takes the holder
  over again in a new host, which replays the session's state. `replaced` (another bridge took it): the host ends its
  run saying so and lets the session be (`live/process-end.ts` `endText`). A holder stopping its CLI answers a bridge
  that connects `stopping` instead of greeting it (`adapter-kit/holder/holder.ts`). An open waits until the holder is
  gone, at most the kit's ladder and the 5 s a holder gives an attached bridge to take the CLI's exit (7.5 s), then
  starts the session anew; past that it is refused `busy` ("still shutting down"), so the session is never started
  beside the CLI that still runs on it. A bridge's start and a lost socket's takeover do not wait: they leave such a
  session be, and a turn the holder left interrupted is not re-run while its CLI stops
  (`integration/holder_stopping.test.ts`).
- **The register** (D28): the CLI's pid comes in the hello, so its entry is the bridge's own whatever session it names.
- **A holder that is gone** (a reboot, a kill): a holder killed on its own leaves its CLI running with no stdin and
  nobody reading it, and a CLI in the middle of a turn goes on running tools. So before anything else starts on the
  session, the next bridge ends that CLI, the process `holder.json` names by `cliPid` and `agentStart` and no other, as
  the SDK's close would (SIGTERM to its group, 5 s, SIGKILL; `adapter-kit/holder/left-agent.ts`); no pipe of it can be
  reached again, so it cannot be taken over. Then, when `holder.json` says a turn was under way, the next bridge
  resumes the session at start with `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`, `CLAUDE_CODE_RESUME_REASON=bridge_restart`
  and `CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS` of 4 h, the time a holder itself keeps an unattended run
  (`process/env.ts`; read in the 2.1.336 binary: unset, no age limit). The CLI re-runs the interrupted turn (its frames
  carry `resume_reason: "bridge_restart"`); the phone sees a `system` run after history, which holds the prompt and
  the interrupted attempt. Only that one launch carries the variables: a turn the person stopped is not re-run by the
  CLI, but one a Stop ended by closing the process (`INTERRUPT_DEADLINE_MS`) would be.
- `broski stop` and `broski uninstall` stop every holder (`commands/daemon-service.ts`); `broski restart` and
  `scripts/dev-daemon.sh` spare them (`--all` stops them).

`integration/bridge_restart.test.ts` runs a bridge's backend in a process of its own and SIGKILLs it: at rest, the
next backend takes the CLI over and ends it after the idle grace (D1), as it does any host nobody views, and shows the
session in the mode its CLI runs in, the one it was launched in or one set since; mid-tool, the next backend shows the
run under a new RunId with its prompt and its start, and it finishes there, one model request per turn (the same test
on the code before this decision reopened the session with no run); with an ask pending, it is raised again and its
answer is the only one; with the holder and its CLI killed too, the CLI re-runs the turn; with only the holder killed,
its CLI is ended before a new one re-runs the turn, one CLI at a time. The conformance driver declares
`runsSurviveRestart: true` and passes `sessionsSurviveARestart` on the real CLI (`conformance/driver.ts`).
`holder/replay_log.test.ts` holds the replay's rules and what the holder keeps of the CLI's settings; the kit's
launch, one holder per launch, is `pi/holder_process.test.ts`'s.

The production roots (`~/.broski/cc-hosts`, `~/.broski/claude-code`) are passed by `serve.ts` alone; a test's backend,
which takes over every holder under its root when it starts, is always given a temp one.

## 3. Runs and input

### D8. Run boundaries and outcomes

A run starts when the adapter dispatches a prompt, or when a turn begins with no run active (trigger `system`: a
background agent's wake-up turn): at its `session_state_changed: running`, or at its `system/init`, which opens every
turn. A wake-up turn brings `init` alone when nothing stopped the CLI since its last `running`
(`fixtures/frames/subagent-background.jsonl`), and then the run that launched the agent is still active and carries that
turn; a Stop's interrupt resets the CLI's state without an `idle`, so after one the wake-up says `running` again
(measured on CLI 2.1.336 from the frames `integration/children_real.test.ts` and `background_stop_real.test.ts` read). A
subagent's frames begin no turn of the session's. It ends on `session_state_changed: idle` and, for a run being stopped,
at its interrupted turn's `result`, or at the interrupt's receipt when no turn of it was under way (D9): `idle` comes
after the last `result`, not between turns the CLI chains without a send, and it waits for background agents
(`spike/subagent.test.ts`) but not for background shells (measured on CLI 2.1.336: `idle` right after the `result`
while a `run_in_background` shell runs), so a Stop that spares an agent would otherwise leave its run open until the
agent ends. It also ends when the process ends (aborted after a Stop, else an `error` outcome `backend_unavailable`),
and when a Stop cancelled the only send before the CLI began it.

A turn's outcome (`mapping/outcome.ts`, exhaustive over `TerminalReason`) reads `terminal_reason` first:
`aborted_streaming`/`aborted_tools` are `aborted` although the subtype is `error_during_execution` and `is_error` is
true; `max_turns`, `budget_exhausted` and `five_hour_line_reached` (0.3.346) are `limit`; `tool_deferred` is `deferred`;
a `refusal` stop reason is an error (`content_filter`), never
`completed`; a `startup_failure_reason` is an error in the phone's words, naming the file for `config_file_invalid`
(`invalid_config_file.path`, proven with a broken `.claude.json`, `real_catalogue.test.ts`) and, for
`consumer_terms_accept_on_web`, the page to accept the terms on: the first https URL of the result's `errors` (0.3.336
types none), sanitised, and nothing else of them. Each reason has one kind in `models/startup-failures.ts`, from which
both codes come: `auth` (signing in again, or answering the Consumer Terms, is the fix: `org_pin_api_key_conflict`,
where removing the API key comes first, `org_pin_mismatch`, `gateway_signin_required`, `org_config_refused`,
`org_signin_ended`, both `consumer_terms_*`) is `auth` on a run and on a rejection; `missing`
(`resume_target_not_found`) is `not_found` on a rejection and `backend_unavailable` on a run, whose `ErrorCode`s have no `not_found`; every other reason, `sideload_flags_disabled` included, is `backend_error` on a
rejection and `backend_unavailable` on a run. The remaining failure reasons map to their `ErrorCode`s, an API error by
its HTTP status. The text of an error is the CLI's `errors` where it gave any, a `success` result's too (a field its
public type leaves out), else a `success`'s `result`, as `sdk.mjs` reads them, so a real error never shows the model's
reply as its message. A `success` with `is_error` whose `permission_denials` mark a call `auto_mode_unchecked` (auto
mode refused calls it could not check: `no_check_in_session`, `no_verdict` in an outage, or `nobody_to_ask` when nobody
could be asked) is `completed`: the turn
ended on the model's reply, in `result`, and only those calls did not run; the result maps to a `warning` notice in the
CLI's sentence from `errors`, which names their tools, without its `[auto_mode_unchecked]` tag
(`fixtures/frames/auto-mode-unchecked.jsonl`, recorded with auto mode against the scripted endpoint, which passes no
safety check through; there the CLI's own `informational` warning, a `notice` too, came before the refused call). The first
turn of a run that failed decides the run's outcome.

### D9. Steer goes to the CLI; queue stays in the adapter; Stop

`promptModes: start, steer, queue`. Steer pushes the message now with `priority: "next"`; the CLI folds it into the
running turn beside the next tool result, and it is shown as `queue_changed` until its `command_lifecycle: started`.
Queue holds the input in the adapter's own queue (`live/queue.ts`), shown and cancellable one item at a time, and
sends one item per run once the previous run settled: the CLI's own `later` queue batches sends into one turn and
cannot show or cancel them one by one (`spike/queue.test.ts`).

Stop (`live/abort.ts`) sends `interrupt` with `cancelQueued: true` (the runtime takes it; `sdk.d.ts` declares no
argument, so `sdk/interrupt.ts` types it); the CLI has 5 s to answer, then the process is ended. A Stop that reached
the CLI before the message it was meant for (the receipt lists nothing) is sent again once the turn begins. Everything
queued or steered and not yet delivered goes back to the person as one `input_returned`, steering first. "Deny and
stop" (`ui/desk.ts` `stopsRun`) is the same Stop, after a denial with `interrupt: true` that ends the turn inside the
CLI (`aborted_tools`).

Stop ends the turn and spares the background tasks. Every host declares `perTaskStopAffordance` (0.3.336 `sdk.d.ts`
`Options.perTaskStopAffordance`: "When declared, an interrupt on an open-input (interactive stream-json) session spares
running background agents/workflows — Stop only aborts the current turn, and tasks are stopped one at a time through
the consumer's own affordance … The CLI also fails closed on absence: without the declaration, an interrupt kills
background tasks"; the SDK sends it in `initialize`, where the first client's declaration holds for the process, so a
host that takes a holder's CLI over keeps it). Measured on CLI 2.1.336: without it an interrupt kills a background
agent (`task_updated` `killed`, `task_notification` `stopped`), with it the agent runs on; a background shell
(`run_in_background`) survives an interrupt either way. A denial with `interrupt: true` spares the agent as well
(measured, with and without the Stop that follows it). A spared agent keeps the CLI from `idle`, so the run being
stopped ends without it. A Stop that finds a turn under way ends the run at that turn's `result` (an `aborted`
outcome, `live/frame-handler.ts`). A Stop once the run's answer is over, the run open only because the agent runs,
has no turn to interrupt: the CLI answers with an empty receipt and nothing more (measured), so the run ends there,
`aborted` (`live/abort.ts`). The receipt comes after every frame the CLI wrote before it, so by then the host knows
whether a turn was under way (`RunTracker.turnsOver`: a turn of the run has ended at its `result` and none has opened
since; only `init`, `command_lifecycle: started` and the main thread's `user`, `assistant` and `stream_event` frames
open one). The agent's child session keeps its own run (D20), and the turn the CLI runs once the agent ends is a run
of its own (trigger `system`, D8).

`SessionControl.stopTask(id)` (`live/stop-task.ts`) is `Query.stopTask` (`sdk.d.ts`: "Stop a running task. A
task_notification with status 'stopped' will be emitted"; the `stop_task` control request) for a task the session's
`backgroundTasks` lists (`BackgroundTask.id` is the CLI's `task_id`), and `not_found` for any other. The CLI's frames
end it: `task_notification` `stopped` (an `activity`, D22) and `background_tasks_changed` without it
(`integration/background_stop_real.test.ts`: a Stop mid-answer ends the run and spares a background agent whose child
keeps its run, and the agent stops from its row; a Stop once the answer is over ends the run the agent held open, and
the agent's wake-up is a run of its own; "Deny and stop" spares the agent too. The conformance rule leaves a background
shell and a background agent running: the shell stops from its row, the run going on; a Stop mid-answer, and one once
a later run's answer is over, leave the agent listed until it stops from its row).

### D10. A prompt's send uuid is its `clientRequestId`

The `SDKUserMessage` of a prompt has `uuid = clientRequestId` (`ids.ts` `sendUuid`) and `origin: {kind: "human"}`.
The CLI keeps a send's uuid as its transcript entry's uuid and keys `command_lifecycle` and
`result.user_message_uuids` by it (`conformance/session_router.test.ts`), so one id names the prompt in the live
`user_message.messageId`, the transcript item and its image refs. Prompts are de-duplicated per open session by that
id (`live/prompt-desk.ts`). The owner journal (D25) records each prompt this bridge sent with its image names, which
the CLI does not keep; the store gives a user item its `clientRequestId` exactly when the journal has it, so a prompt
typed in a terminal never carries one, and a fork, which remaps every uuid, carries none.

### D11. Input shapes

Images go as base64 `image` blocks (`live/input.ts`). `PromptInput.command` becomes `/<name> <args>` in the text.
Files are not an attachment kind: the CLI takes a file as `@<path>` in the text, which the model request cannot tell
from the person typing it, so no conformance rule could hold a declared file attachment.

A prompt with no image blocks that names image files by path shows them as `file` attachments, by one rule live, in
history and in the terminal tail (`mapping/image-paths.ts`, `mapping/image_paths.test.ts`): an absolute path or
`file://` URL as it is, `./` and `../` from the session's folder, `~/` from the `HOME` of the environment the CLI runs
with (`services.cliEnv`, D4), never the bridge's own; a path that does not name an existing file is no attachment.

### D12. Models and thinking

`listModels` lists the CLI's `ModelInfo` rows, id = `value`, in the CLI's order with the Default row first; a row
whose `resolvedModel` equals the Default row's is left out, so no model shows twice (offline the CLI lists
`default, opus, fable, sonnet, haiku` with `default` and `opus` both `claude-opus-5-5`). Thinking is the effort
level: a model's `supportedEffortLevels`. `setModel` is `Query.setModel`; `setThinking` is
`applyFlagSettings({effortLevel})` (its rejection is caught and answered `backend_error`); both apply from the next
request. The model a turn runs on is read from `init.model` and shown by its listed id (`live/settings.ts`).

### D13. One mode axis: `permissions`

The SDK's `PermissionMode`s, in this order: `default`, `acceptEdits`, `plan`, `auto` (only when a listed model
`supportsAutoMode`), `dontAsk`, `bypassPermissions` (`modes.ts`, labels and descriptions there; the description of
bypass warns), less the modes the settings disable. The axis is the backend's (`listModes(cwd)` names no model), and
every model the CLI lists today supports `auto`. `setMode` is `setPermissionMode`, and what shows is the mode its answer
names (0.3.336 `sdk.d.ts`: "record `mode`, not the argument"; the argument when the answer names none). The CLI's
refusal is `invalid_input` in its own words: the SDK rejects with an `Error` carrying the control response's
`error_code` as `errorCode` (`sdk/control-error.ts`; the 2.1.346 binary's `set_permission_mode` codes `invalid_mode`,
`bypass_*`, `auto_mode_*`), and any other failure is `backend_error` (`live/settings.test.ts`). A mode the CLI reports
(`init`, `status.permissionMode`, a plan approval's `setMode`) is shown as `mode_changed`, so a session the CLI moves
out of `auto` with a model that lacks it (agent-sdk docs, permissions) shows `default` from the `status` frame
(`live/frames.test.ts`). `manual` is the CLI's name for `default`: `claude --help` lists `manual` among
`--permission-mode`'s choices and not `default`, yet 2.1.346 takes `--permission-mode default` and a
`set_permission_mode` of either, and reports `default` in `init`, `status` and the request's answer (run against the
2.1.346 binary); the SDK's `setPermissionMode` and `resolveSettings` map `manual` to `default` too. So the axis offers
`default`, the launch passes it, and a mode the CLI reports is read through `reportedPermissionMode`
(`permission-modes.ts`), which takes `manual` as `default`, live and from what a holder kept. When the phone does not
specify a mode, new and resumed sessions inherit the user's configured
`permissions.defaultMode`. A session taken over from its holder opens in the mode, model and effort its CLI runs with,
which the holder keeps (D32), not in the configured default.

One in-process settings read decides the default and the disabled modes (`permission-modes.ts` `permissionSettings`):
`sdk.resolveSettings` + `sdk.filterEscalatingDefaultMode` for the default (falling back to `default` when unset,
filtered out or disabled), and `disableAutoMode` (top-level or under `permissions`) and
`permissions.disableBypassPermissionsMode` read as the 2.1.336 binary reads them. Bypass is also off where the CLI
exits at startup: uid 0 without `IS_SANDBOX=1` or `CLAUDE_CODE_BUBBLEWRAP` (read in the 2.1.325 binary: `bypass_root`;
`process/bypass.ts`). A host's launch makes the same read, and passes `allowDangerouslySkipPermissions` only where
bypass is not off.

### D14. Usage, the context figure and the plan meter

`usage_updated` carries the process's running totals from `result.modelUsage` and `total_cost_usd` (subagents and
compaction included), replacing what was shown, never summed (`mapping/usage.ts`), together with `Usage.cache`
(`CacheWindow` derived from `cacheCreationEphemeral5mInputTokens` / `cacheCreationEphemeral1hInputTokens` with 5 m
taking precedence over 1 h on mixed writes, `confidence: "exact"` for explicit lifetime breakdowns and `"estimated"`
for inferred/read-only refreshes, and `lastTouchAt` stamped from the main loop's last `message_start`). The context figure comes after
each run: once `run_finished` is out, if the host's process is still live, one `getContextUsage({detail:
"summary"})`, sent as `usage_updated` over the snapshot's usage with `contextTokens = totalTokens` and
`contextWindow = maxTokens` (the window `/context` divides by; `live/context-after-run.ts`). It is never awaited by
the run's end. A failure is logged and sends nothing, except when the process asked has ended or been told to close
meanwhile: the SDK rejects every pending control request when its query closes (`sdk.mjs`: `Query closed before
response received`), which is how a session that ends right after a run answers. `integration/core_smoke.test.ts`
proves totals and the figure reach a phone through the core while the session stays open.

Claude's plan meter (the Usage tab's `claude` plan) is what the user's own CLI reports, nothing else: Broski reads no
Claude or Pi sign-in and asks no Anthropic endpoint. Every `rate_limit_event` of a hosted session
(`live/frame-handler.ts`) is a reading of the windows its API response named (`mapping/plan-windows.ts`): the five-hour and the weekly window
from `unifiedWindows`, which `sdk.d.ts` does not declare and the 2.1.336 runtime fills from the response's
`anthropic-ratelimit-unified-*` headers, and the one the declared fields name (`rateLimitType`, with `seven_day_opus` /
`seven_day_sonnet` as week windows scoped to the model). The declared fields alone are not enough: an `allowed`
event carries no `utilization` at all (`integration/plan_usage.test.ts`), so the meter would have no figure. The
factory's `planReadings` option takes each reading with the time it came; the server's wiring
(`server/claude-code-wiring.ts`) hands it to `usage/claude-plan.ts`, which keeps the last reading of each window in
`~/.broski/usage/claude.json` and answers it as the plan's meter: each window as of its own reading, so its history
(`usage/usage-history.ts`) gets a point at the time the CLI reported it, and the meter "as of" the newest; a window past its
reset is left out until a session reports it again, and with no reading there is no Claude meter. The CLI reports
these only for a plan's sign-in (claude.ai, or a Cloud gateway), as its `/usage` does; the `get_usage` control request
is no substitute: on a fresh process it answers no windows, and after a turn only what that turn's response named.

## 4. Asks

### D15. One interaction per CLI ask

The ask desk (`ui/desk.ts`) is each host's `canUseTool` and `onElicitation`. Each CLI request id is one interaction
with a minted id; a redelivered request keeps its interaction, and an answered one is replayed to it (`ui/book.ts`).

- **Tool permission** (`ui/permission.ts`, `permission-options.ts`): Allow, an allow for the session when the CLI
  suggested session updates, one Always-allow per settings file the CLI suggested a rule for (with the rule text,
  the updates echoed back; none when `suppressAlwaysAllowRule`), Deny (optional words), Deny and stop. Previews from
  the tool input (the command, the file changes, `blocked_path`). `requiresUserInteraction`, read with an `in`
  check, is `deliberate`. A call marked `autoModeUnchecked` (auto mode's safety check did not run for it, asked
  because of `askWhenAutoModeCannotCheck`, D5) offers Allow, Deny and Deny and stop only, whatever the CLI suggested,
  since "an allow covers this call only" (`sdk.d.ts`); its reason adds that the check did not run, and it is
  `deliberate` and defaults to Deny (`spike/permissions.test.ts`: 2.1.346 also sends `defaultToNo`,
  `requiresUserInteraction` and `suppressAlwaysAllowRule` with it).
- **AskUserQuestion** → `questions`: question id = index, answers keyed by question text, multi-select joined with
  a comma, free text always allowed, every question required.
- **ExitPlanMode** → `plan_approval` (D17).
- **MCP elicitation**: a flat form schema → `form`, fields in the schema's key order; an empty schema → `confirm`.

### D16. Nothing answers for a person

No timer answers an ask. The CLI's withdrawal (`control_cancel_request`, the signal) is `withdrawn`, the process
ending `expired`. A callback never throws: a throw is an automatic denial in the CLI, so a failure inside one leaves
the ask raised for a person, and an ask that cannot even be raised waits until the CLI withdraws it. A request the
contract cannot hold (a link that is not http(s), fields the app cannot show, a malformed AskUserQuestion) is raised as
a `confirm` whose body says so: confirm declines it, dismiss cancels it; it is never answered for the person
(`ui/elicitation.ts`, `questions.ts`). A URL elicitation is a `confirm` with its `url`: yes accepts, no declines, and
`elicitation_complete` withdraws it.

### D17. Plan approval chooses the next mode

`plan_approval` shows the plan the CLI read from its plan file (`input.plan`, `planFilePath`), editable when it
fits, with `modeOptions` = the permissions axis without `plan`, starting on `default`. Approve answers
`updatedInput` (the edited plan when edited) and `updatedPermissions: [{type: "setMode", mode, destination:
"session"}]` for `modeAfter`; reject is a denial carrying the feedback, and the session stays in plan
(`ui/plan.ts`, `asks/real_plan.test.ts`).

### D18. A person's "no" is sent in the CLI's own words

`ui/denial.ts` builds a denial from the 2.1.325 binary's own sentence ("The user doesn't want to proceed with this
tool use. …"), used by a permission's deny, a cancel, a plan rejection and the terminal hook's deny. The mapping
reads a failed tool result as `denied` when it starts with that sentence, or another of the CLI's refusals
(`Permission to use `, `Permission for this `), so a denial reads `denied` live and in history. The CLI's own record
of the refusal decides first, whatever the words: `tool_result_meta`, `@internal` and absent from `sdk.d.ts`, which a
live `user` frame carries and `getSessionMessages` adds to a history entry from the denial the transcript stored
(0.3.336 `sdk.mjs`, for an entry with one tool result): `[{id, non_execution_kind?, refused_by?, permission_decision?:
{decision, source}, …}]`. A permission `reject`, a `refused_by` (`hook`, `rule`, `dont_ask`, `auto_mode`), or a
`non_execution_kind` of `permission-rule` or `automode-*` makes the result `denied` (`mapping/result-meta.ts`), so a
call another client or a hook refused in words of its own reads `denied` in history as it does live
(`store/real_cli_denials.test.ts`). `user-rejected` alone is no refusal: the CLI writes it on a call stopped while it
ran too (`fixtures/frames/interrupt-mid-tool.jsonl`), and the wording decides it. The terminal tail reads the raw
file, which holds neither field, and decides by the wording alone.

### D19. One sanitiser for what the phone shows

`phone-text.ts` strips terminal escapes (CSI, OSC, two-character), C0 and C1 controls but tab, newline and carriage
return, and the invisible direction characters of UAX #9. Every ask title, body, option label and preview, every
tool title, tool output and notice goes through it, on the hosted and the terminal path alike. A person's prompt and
the model's text are content and are not touched.

## 5. Mapping SDK frames to contract events

`mapping/` turns each frame into events (`mapper.ts`); the host (`live/frame-handler.ts`) owns runs, the queue, the
model, the mode, asks and catalogues. The table below is `__tests__/claude-code/mapping/frame-kinds.ts`, typed over
the `SDKMessage` union, so an SDK that adds a variant fails the type check until someone decides what it shows; the
mapper's `system` switch is exhaustive the same way (`mapping/system-frames.ts`).

| Frame | Shows |
|---|---|
| `assistant` | `block_started`/`block_finished`, `tool_started` (whole input, title); a synthetic error frame as `notice(error)`; `supersedes` as `messages_retracted` |
| `user` | `tool_result` blocks as `tool_finished`; a prompt this host did not send as `user_message` |
| `stream_event` | text and thinking as `block_started`/`block_delta`/`block_finished` |
| `result/success`, `result/error_during_execution`, `result/error_max_turns`, `result/error_max_budget_usd`, `result/error_max_structured_output_retries` | `usage_updated`; a compaction still open ends; the outcome is the host's `run_finished` (D8) |
| `system/init` | the host's: model, mode, catalogues, a turn begun (with no run active it starts one, D8); the mapper only reads the model and that a turn began |
| `system/status` | `compacting` as `compaction_started`; `null` with `compact_result` as `compaction_finished`; the permission mode is the host's |
| `system/compact_boundary` | `compaction_finished` with the token counts |
| `system/api_retry` | `retry_scheduled`; `retry_finished` from the next frame of the main loop |
| `system/informational`, `system/notification` | `notice` |
| `system/local_command_output` | `activity(command)` with the output as text |
| `system/model_refusal_fallback` | `notice(warning)` and `messages_retracted` for `retracted_message_uuids` |
| `system/model_refusal_no_fallback` | `notice(warning)`; the error outcome comes from the result |
| `system/mirror_error` | `notice(error)` |
| `system/worker_shutting_down` | `notice(warning)` |
| `system/plugin_install` | `notice(warning)` when an install failed |
| `system/session_writes_lost` | `notice(error)` saying what was not saved (transcript lines, `~/.claude.json`) and why (disk full, quota) |
| `system/permission_denied` | marks the tool call, whose result is then `denied` |
| `system/task_started` | `tool_updated(child_session)` on the Agent call that started a subagent; the task's type, command and start are kept for the background list and its end |
| `system/task_updated` | a task moved to the background (`patch.is_backgrounded`) ends as an activity |
| `system/background_tasks_changed` | `background_tasks_changed`, ambient tasks left out |
| `system/task_progress` | `tool_updated(progress)` on the call that started the task |
| `tool_progress` | `tool_updated(progress)` while the call runs: its run time; a heartbeat (its own `<call>-heartbeat-<n>` id under the call's `parent_tool_use_id`, every 30 s) only when it carries the call's `description` (0.3.336: Bash, PowerShell, Agent, Monitor), and nothing else |
| `rate_limit_event` | `extension(rate_limit)`: `resetsAt` epoch seconds → milliseconds, `utilization` fraction → percent, `isUsingOverage` and `overageStatus` as `usingOverage` and `overageStatus`; its windows go to the plan meter (D14) |
| `conversation_reset` | `session_replaced` (`/clear`, a plan-exit context clear): the host goes on under the new id |
| `system/session_state_changed` | the host's: `idle` ends the run, `running` may start one (D8) |
| `system/commands_changed` | the host's: the command catalogue is invalidated |
| `system/task_notification` | the host ends the subagent's feed; a task in the background (not `skip_transcript`, not ambient) is an `activity` led by the CLI's `summary`, with its status, command, duration (a shell task's own `duration_ms`, 0.3.336, else `usage.duration_ms`) and child session; a foreground task ends with its call's `tool_result`. A task a resumed CLI closed with no `task_started` of its own (`reason: "unfinished_at_resume"`, 0.3.341 `sdk.d.ts`) takes its kind and child session from the frame's `task_type` |
| `system/elicitation_complete` | the host's: it withdraws a URL ask |
| `prompt_suggestion`, `auth_status`, `tool_use_summary`, `system/hook_started`, `system/hook_progress`, `system/hook_response`, `system/thinking_tokens`, `system/memory_recall`, `system/files_persisted`, `system/control_request_progress` | nothing: not asked for, or no contract home |

The text the CLI writes into user entries itself is read by one classifier for the live mapper, the transcript and
the terminal tail alike (`mapping/harness-text.ts`): context it attaches (`<system-reminder>`, `<ide_selection>`, a
hook's note) is left out of the person's words; a slash command's echo is `/name args`; its output, and a `!` escape's
(`<bash-stdout>`), is an `activity(command)`; a saved `<task-notification>` is the task's `activity` (live, the
`system/task_notification` frame shows it instead); an interrupt marker is where the run stopped.

`system/session_writes_lost` comes once, as the CLI exits after a full disk or quota cost it writes; a resume reads
only what was written, so a person is told, at `error` level, in plain words and with the fix (`mapping/notices.ts`).
`sdk.mjs` also passes through frames `SDKMessage` does not declare: `command_lifecycle` is the host's (D9); the rest
(`active_goal`, `session_title_changed`, `turn_preempted`, …) have no contract home.

### D20. Subagents are child sessions

A subagent is the child session `<sessionId>/<agentId>` with `parent{kind: "subagent"}`, listed from
`listSubagents` and its `.meta.json` sidecar, read by `getSubagentMessages`. Live, the parent's Agent call gets
`tool_updated{child_session}`; the subagent's frames (`forwardSubagentText`) go to the child's own stream when it is
open, as a run of its own, and are nested in the parent's run (`parentToolCallId`) only while the parent's call is
open. A background agent's call ends first, so its work reaches the child alone (`integration/children_real.test.ts`).
A child's run ends with its task (`task_notification`) or with its parent's run, unless the agent still runs in the
background then (a Stop spared it, D9): its run goes on until the task ends.

### D21. Ids

`ids.ts` is the one place for id formats. Run, interaction and queue item ids are minted (`crypto.randomUUID()`, never
reused across a session's processes). A tool call is its API `tool_use` id; a block `<message.id>:<index>`, the
index its position in the API message: live the stream's `index`; in history and in the terminal tail the transcript
entry's `apiBlockIndex`, which the 2.1.336 CLI writes on every entry of a model reply (`ids.ts` `apiBlockIndexOf`,
the history reading it in `store/raw-scan.ts`, since `getSessionMessages` drops it). An entry without one (one the CLI
wrote itself rather than from a reply, or a transcript of a CLI that wrote none) takes the next position after the
blocks of its message before it. The three agree (`integration/ids_three_ways.test.ts`, a reply of a text and two tool
calls included; `store/raw_scan.test.ts`, where an earlier block of the message is not in the chain); a tool result
item `<toolCallId>:result`; an image `<entryUuid>:<blockIndex>[:<innerIndex>]`; a command its name.

### D22. How the rest maps

A tool call starts at its `assistant` frame with its whole input; a block ends at the first of its assistant frame,
`content_block_stop` and `message_stop`. A tool's outcome reads `tool_result_meta` and the CLI's wording (D18); a
running call the CLI cut short is `aborted`. A compaction's trigger is inferred: one that starts before the turn's
`init` is the person's (`manual`), one inside a turn the context filling (`auto`). A retry has no finish frame, so
the next frame of the turn finishes it. At the end of a run (`settle.ts`) everything still open closes: blocks with
their text so far, tools as `aborted` or `failed`, a retry, a compaction. A mapping fault is one warning notice; the
mapper never throws.

## 6. Store

### D23. Listing reads only its own rows

`store/list.ts` finds the files from `readdir`/`stat` as the SDK's lister does and orders them by `updatedAt` (D24),
newest first, then the greater `sessionId` first (`foundation/session_order.test.ts`). A row's `updatedAt` is never
later than its file's mtime, so walking the files newest mtime first, a row is final once it is newer than the next
file's mtime: a page reads the tails of the files down to there (cached by size and mtime) and only that page's rows
with `getSessionInfo`: at most `limit + 32` lite reads however deep the page. A listing's ranking is kept for 30 s
after its last page (`store/ranked-listing.ts`, at most 16 listings), so the pages after the first read on from where
the last one stopped instead of listing every project directory and ranking every newer file again: with 20,000
sessions the slowest later page fell from 343 ms to 58 ms and a full pass from 21 s to 5 s (measured, warm cache). A first page always ranks afresh. A conversation
that moves while pages are read (its activity passes the mtime the listing saw) is left off the later pages, where it
would break their order; it ranks above the cursor now, and the phone has it from the catalog. A search
(`SessionQuery.search`) reads rows until its page is full or it has read 2,000. Cursors are versioned and bound to the
read they page and the search (`cursor.ts`, `list-cursor.ts`); a foreign one is `invalid_input`. A row's `cwd` is the asked cwd, so a session started
in a git worktree lists under the worktree, not under its repository as `listSessions({dir})` would include it
(`store/list.test.ts`). Archived sessions (`SDKSessionInfo.archived`, set by Claude's apps) are listed like any
other: the contract has no archive, and hiding them would lose sessions the phone cannot get back.

### D24. Rows and titles

`updatedAt` is when the conversation last moved: the newest `user` or `assistant` entry's `timestamp` in a window at
the end of the transcript (`store/activity.ts`; 64 KiB, grown to past the longest line), never later than the file's
mtime, which it falls back to when no message is within reach. It is not the mtime: a CLI that resumed a session
appends unstamped bookkeeping (`cost-state`, `session-owner`, `tools-used`, `file-history-snapshot`, `last-prompt`,
`ai-title`, …) when it ends, so every session the phone merely opened would read as new and come back as done in the
inbox (`store/activity.test.ts`). A rename does not move it either.

`status` is live for a hosted session, `unknown` otherwise; `origin` comes from the owner journal (D25). The title is
the SDK's `summary`, which prefers a custom title, then the AI title, then the last prompt. The SDK folds the AI
title into `customTitle`, so `store/title-source.ts` reads where the SDK read: the newest `custom-title` entry of
the last and first 64 KiB of the transcript and the `<session>/custom-title.json` sidecar; a non-empty one, or the
sidecar, is `user`; otherwise `first_prompt` when the shown text is the first prompt, else `generated`.

### D25. The owner journal

`<stateDir>/owned.jsonl` (`owned.ts`) records the sessions this bridge made (`origin: broski`) and each prompt it
sent with its image names (D10), which is how a send a holder replays carries its `clientRequestId` (D32). Bounded;
compacted past twice its capacity. A new session is recorded once its CLI
took it (answered `initialize`): a start the CLI refused made nothing to own (`live/startup_refusal.test.ts`). Which
writes to a file are the bridge's own is not recorded: the CLI's register says who writes a session (D28), so a file
the bridge just renamed, forked or wrote through a host that ended opens with control
(`integration/own_writes.test.ts`).

### D26. History

The transcript is what `getSessionMessages` returns, the chain of the session's live branch. The SDK's reader drops
`toolUseResult` and the details of `system` entries, so one streamed pass over the session's own file adds them
back, keyed by uuids the SDK already returned (`store/raw-scan.ts`): `turn_duration` → `run_boundary`; informational,
away and local-command entries → `notice`; a `compact_boundary`'s tokens → the next compaction item. Items are flat,
one per block, newest first; a per-session index (8 kept) from one full read turns a page into a window, with a
cursor `{entry uuid, items left}`. While a session this bridge hosts has a run, history ends before that run's first
entry (the cut the host tracks from the frames it saw), so the transcript never overlaps the snapshot (contract §8).
Images are `ImageRef`s read back from the entry.

### D27. Mutations

Rename is `renameSession`. Fork is `forkSession` (`upToMessageId` is inclusive): `through` an item forks at it, and
through a tool call at its result; `before` at the chain entry before it; a running session forks only what is
finished. The lineage is kept in `<stateDir>/forks.jsonl`, since the CLI keeps none. Delete moves the transcript and its directory to macOS `~/.Trash` by `rename` (`trash.ts`),
the trash found from the environment the CLI gets, so a test's temp `HOME` keeps it off the real one; a move never
copies or removes, and EPERM/EACCES on darwin (a service without Full Disk Access) is a `backend_error` that says so.
Each emits its catalog event; a child session refuses all three.

## 7. Terminal sessions and the hook

### D28. A session a terminal writes is watched, never written

A session this bridge does not host opens watch-only (no `control`) only while another process runs a turn on it:
the CLI's register of running processes names it with a `status` that is not idle (`busy`, `waiting`, or one it does
not say), or a terminal's hook ask is raised on it (D29). Every running CLI keeps an entry in its register,
`<configRoot>/sessions/<pid>.json` (`pid`, `sessionId`, `procStart`, `kind`, `entrypoint`, `status`: `busy | shell | idle | waiting` as observed on 2.1.336, `busy` verified on 2.1.346),
rewritten as its status changes and removed at exit (`terminal/cli-processes.ts`). Every kind of writer keeps one: a
terminal REPL (`entrypoint: "cli"`, driven in a terminal by `integration/register_writers.test.ts`), `claude -p`
(`sdk-cli`), an SDK app (`sdk-ts`), an IDE or the desktop app, each `busy` while it runs a turn; the 2.1.336 binary
writes none only for a process that keeps no transcript of its own (a remote, diskless session; a nested session with
persistence off) or a team's agent, whose work is a child session the phone never resumes (D20). An entry counts when
its session is not one this bridge hosts (its own hosts are `sdk-ts` too; a host that ended counts as hosted until
its process is gone, and a holder left by an earlier bridge until it is taken over), its process is not a CLI this
bridge's holders run (D32: after `/clear` the entry names the new session a moment before the host hears of it), its
pid lives (`kill(pid, 0)`) and, when it names a `procStart`, `ps -o lstart=` in UTC still
gives that start, so a killed CLI's entry on a reused pid does not count (checked once per process). The register is
the only truth: how long ago the transcript was written decides nothing, so a writer that thinks or runs a tool for
minutes is never resumed in a second `claude`, and a file the bridge itself just wrote is never taken for another
writer (D25). Whether a person sits at the process (`CliProcess.attended`: its `entrypoint` is not `sdk-*`) decides
only whether its permission asks reach the phone (D29). A run without a terminal cannot pass for a REPL: the 2.1.336
binary rewrites a `CLAUDE_CODE_ENTRYPOINT` of `cli` to `sdk-cli` in any non-interactive run.

Once the process is idle (`status` of `idle` or `shell`), whether already idle when opened or after its turn, the
promotable view (`adapter-kit/promotable-view.ts`, opened by `terminal/promotable-view.ts`) runs in controllable
dormant-hosted mode (without spawning a `claude` process until the phone acts), revives lazily on the phone's next
prompt or setting change, and switches back to watch-only if the process starts a new turn first. When the process
goes idle or exits, the tail reads its last lines (`terminal/watch-session.ts` waits 2.5 s for the CLI's flush after
the register's change) and ends the run the file left open, and the promotable view promotes (`resynced` +
`session_replaced`). A turn short enough to go busy and idle between two reads of the register shows no change
there, so a run the file begins reads the register again (`terminal/watch-only.ts`): a process no longer under way
ends it the same way (`terminal/missed_turn.test.ts`). A run otherwise ends where the file says so (`system/turn_duration`, which a REPL writes at the
end of each turn) or at an interruption; a watch opened while the process is not running a turn starts with no run,
whatever the file left open. Whether one is under way is read from the register afresh at the open, never from its last
watch or sweep, which a turn shorter than the sweep (5 s) can leave behind.

Each read of the register lists the live entries' processes with one `ps -o pid=,pgid=,lstart=` (`processIdentities`,
1 s timeout): an entry counts only while its pid is still the process that wrote it (the start it noted), so a pid a
killed CLI left behind and a later process took holds nothing, however long the entry stays; when `ps` fails, a pid that
lives counts as before. The same read answers `locate` (shared terminals plan §7.1): the session a live `claude` in the
terminal's foreground process group runs, the group's leader first, then a process a person sits at, so a `claude`
a launcher started (`npx claude`, a wrapper script, a shell function) is found as well as one the shell runs itself.
Of the processes the register last read (its watch, and its 5 s sweep), only those in that group are listed again, with
one `ps`, when the daemon asks, so a pid reused since the last read never matches; `"unknown"` when `ps` fails. A
session this bridge hosts counts (a terminal may write it beside the phone); a CLI its holders run does not, being no
terminal's (`CliProcesses.locate`, `terminal/locate.test.ts`, `terminal/cli_processes.test.ts`).

### D29. Terminal permission prompts through a `PermissionRequest` hook

With `claudeCode.terminalAsks` on (default), once the loopback listener is bound the bridge installs into the user's
`settings.json` (under `CLAUDE_CONFIG_DIR`, else `~/.claude`) one hook (`terminal/hook-settings.ts`):

```json
{ "hooks": { "PermissionRequest": [ { "hooks": [ {
  "type": "http", "url": "https://127.0.0.1:<port>/cc-terminal-hook", "timeout": 86400,
  "headers": { "Authorization": "Bearer <hook token>" },
  "statusMessage": "Waiting for the Broski app (or answer here)" } ] } ] },
  "env": { "NODE_EXTRA_CA_CERTS": "~/.broski/tls/server.cert.pem" } }
```

Per the hooks reference: an `http` hook POSTs the event's JSON; `url`, `headers`, `timeout` (seconds; default 600),
`statusMessage` are its fields; a PermissionRequest hook decides by
`hookSpecificOutput.decision {behavior: "allow" | "deny", message?, interrupt?}`; a 2xx response with an empty body,
a non-2xx status, a connection failure and a timeout are non-blocking (unless `onFailure: "block"`, never set
here), so the CLI goes on to its own prompt. For a call that reaches the SDK's `canUseTool`, the hook runs beside the
host and whichever decides first applies.

- **The token.** The hook quotes its own token (`server/claude-code-hooks.ts`), accepted only on hook routes and never
  on WebSocket upgrades, kept `0600` in `~/.broski/hook-token.json` across starts, so the user's `settings.json` (or the
  dotfiles file it links to) is written only when the port, the certificate or the token changed
  (`integration/terminal_route.test.ts`: a bridge started again leaves it byte for byte). Taking the hook out deletes
  the token; the next install makes a new one. With `terminalAsks` off nothing is kept: the hook routes take a token
  of that run alone, which no settings file names, and a token an earlier run kept is deleted.
- **The receiver** (`server/cc-terminal-hook.ts`, mounted at `/cc-terminal-hook` and `/hook/claude-code` via
  `server/hook-ingress.ts`) checks the body and hands the ask to the adapter, which decides whether to raise it
  (`terminal/hook-asks.ts`): only when the CLI's register names a live process a person sits at for the session
  (D28, `CliProcess.attended`). Otherwise it answers `{}` at once, and nothing is held. Hooks reference: "In a `-p` run
  outside dontAsk mode with neither a --permission-prompt-tool nor a canUseTool callback, nobody can answer a prompt.
  A call that would prompt you is denied there unless something approves it, such as a PermissionRequest hook"; so a
  `claude -p` (`sdk-cli`) in a script or a cron job is denied at once as it would be without the hook, instead of
  waiting up to the hook's day for a phone (`terminal/hook_print.test.ts`). For an ask it raises, the adapter has the
  receiver hold the session open in the core (`BridgeCore.hold`, core README §20) while a person decides, and the
  receiver releases it once the ask is decided. The ask is raised on the watch-only session as a `tool_permission`
  with Allow once, the grants the terminal's own dialog would offer (its `permission_suggestions`, each checked on its own by
  `server/cc-permission-updates.ts`, worded as the hosted ask words them: `ui/permission-options.ts` `grantChoices`;
  picking one is an allow with those `updatedPermissions`), Deny and Deny and stop (`terminal/hook-interaction.ts`), answerable through `OpenSession.answer` (contract §5 rule 14), the lock
  screen included. A decision is the response; no decision is `{}`, which leaves it to the terminal's own prompt.
  It never answers for the person: the ask ends only when someone answers, the terminal's user answers first (the
  tool's result reaches the tail, or the run ends), or the CLI drops the request. The listener never idles a request
  out (`idleTimeout: 0`; Bun's 10 s default reset the real CLI's held request, `terminal/hook_cli.test.ts`).
- **AskUserQuestion and ExitPlanMode** are the hosted desk's questions and plan cards (`terminal/hook-person-asks.ts`).
  A bare allow answers neither; an allow with `updatedInput` (the questions echoed with an `answers` map, or the plan)
  does, and the CLI takes it in place of its own card (`terminal/hook_cli.test.ts`). Questions the phone cannot show
  are left to the terminal before anything is held.
- **Not raised:** a session this bridge hosts (its own `canUseTool` asks; `integration/hosted_hook.test.ts`), one
  `claude -p` or an SDK app runs, and one no live process in the register holds.
- **TLS.** The loopback certificate names `IP:127.0.0.1,DNS:localhost` and is no CA (`platform.ts`,
  `tls-loopback.ts` regenerates one that is not); the CLI trusts it through `env.NODE_EXTRA_CA_CERTS`, which the
  installer refuses to overwrite when it names another file. Every `claude` the user runs then trusts this one
  certificate for the loopback names; being no CA it vouches for no other host, and its key is the user's `0600`
  file.
- **`allowedHttpHookUrls`**: when defined anywhere, only matching hook URLs run; the lists merge across sources; an
  empty list allows none (`sdk.d.ts` `Settings.allowedHttpHookUrls`). The installer never creates one (that would
  block the user's other HTTP hooks): it appends our URL to a non-empty list the user keeps, refuses an empty one,
  and on removal strips our URL only when other URLs remain (keeping a single-entry list intact so removal neither
  widens policy to all URLs nor leaves `[]` blocking future reinstalls). A project or managed list that leaves our
  URL out still blocks the hook;
  `status()` says so and names the sources (`terminal/allowed-urls.ts` matches a pattern as the binary does,
  `hook-blocked.ts`). Project and managed settings are never edited.
- **The edit** (`terminal/hook-install.ts`, `files/`) is strict JSON, key-preserving, atomic (temp then rename,
  compare-and-swap on the text read), idempotent (an unchanged file is not written), edits a symlinked file where it
  points, refuses a file that does not parse, one past 4 MiB, or one whose rewrite would change data. A file the hook
  is written into is `0600` afterwards, an existing one included, since it holds the hook's bearer token; a removal
  keeps the mode it finds.
- **Removal.** A bridge started with `terminalAsks` off removes the hook and its certificate setting at start;
  `broski uninstall` removes them whether or not a service was installed (`commands/daemon-service.ts`). A bridge that
  is not running leaves the URL dead, which the CLI treats as a non-blocking failure: the terminal prompts as usual.

### D33. A hosted session let go to a terminal

`handoff` (contract README §5 rule 16, core README §27; `handoff.ts`, `live/registry.ts`) is how the phone's "Continue
in a terminal" stops this bridge running a session so a terminal's `claude` can. The offer changes nothing and is
refused for a subagent's conversation (`unsupported`: it is no session a CLI resumes), a missing CLI (`backend_error`),
a session a terminal's process holds (`busy`: the register read afresh, a live entry for it whatever status it gives,
an unmapped or missing one included, or a hook ask raised on it; `TerminalWatch.holds`), a host with work under way (`busy`),
or a session with no transcript (`not_found`); else it is the session's folder, where the CLI keeps its transcript
under its project, and `[<the user's claude>, "--resume", <id>]`, the binary D3 resolves. Its release reads the
register afresh again, then, under the session's lock (after the takeover of holders an earlier bridge left, D32): a host with
work under way (a run, an ask, a compaction, a retry, queued input, a background task) is `busy`; an idle one ends at
once, with no idle grace (D1), its CLI ended by its holder's own ladder (stdin's end, SIGTERM after 1.5 s, SIGKILL
0.75 s later) rather than the SDK's slower one (SIGTERM after 2 s, SIGKILL 5 s later); and the release waits until the
CLI's own pid (the host's, and that of a host still ending) has exited, until `HANDOFF_RELEASE_MS` after it was called,
else `busy` ("still shutting down"), so the terminal's `claude` never starts beside it. A CLI that exits on its stdin's
end removes its register entry; a killed one leaves an entry D28 reads as gone, its pid dead
(`integration/handoff.test.ts`: refused while a run holds, offered with the CLI still running after the view closed,
released with it gone and its register entry with it; a CLI stopped with SIGSTOP, heeding neither stdin nor SIGTERM, is
killed and released in under 4 s; a terminal's entry for an unhosted session with a status the reader does not map, or none, refuses the offer,
and one written after the offer refuses the release).

## 8. Capabilities

### D30. The declared traits

`CLAUDE_CODE_TRAITS` (`traits.ts`): `streamText`, `streamThinking`, `promptModes` start, steer and queue,
`attachments: ["image"]` (D11), `commands`, `queue`, `interactions` tool_permission, questions, plan_approval, form
and confirm, `thinking`, `children`, `usage`, `extensions: ["rate_limit"]`; `planProposals` false (the todo tools are
off on the CLI's current models unless a launch opts in, and a plan reaches the phone as a `plan_approval`) and
`externalLive` false (D28). `fork`, `rename` and `delete` follow from the methods. Session capabilities: `compact` (a
`/compact` prompt), `cancelQueued` and `stopTask` (D9) for a hosted session; a terminal's session is watch-only and
takes answers when the hook is installed.

## 9. Tests

### D31. Tests run the real CLI against a scripted endpoint

`src/__tests__/claude-code/`: `helpers/claude-home.ts` makes a temp `CLAUDE_CONFIG_DIR` and `HOME` with every
off-switch and a proxy trap, `helpers/scripted-anthropic-server.ts` answers the Messages API from a script (side
requests for subagents, compaction and titles routed apart) and counts every escape, and each real-CLI test asserts
none. No test reads or writes the real `~/.claude`. The CLI is the SDK's own platform package binary, the one the
pin was released with; `BROSKI_TEST_CLAUDE_CLI` points the suite at another, such as the user's. Unit tests drive a
scripted `Query` (`helpers/fake-query.ts`).

- `conformance/`: the 30 rules on the real CLI, one script per session routed by its `X-Claude-Code-Session-Id`;
  the watched-ask rule runs a second real `claude`, a REPL in a terminal on Bun's PTY
  (`helpers/terminal-repl.ts`), whose Write asks through the installed hook over TLS (D29).
- `integration/core_smoke.test.ts`: a phone through the core end to end; `children_real.test.ts`,
  `hosted_hook.test.ts`, `own_writes.test.ts`, `ids_three_ways.test.ts`, `register_writers.test.ts` (a REPL in a
  terminal on Bun's PTY, `claude -p` and an SDK app, each held mid-turn), `plan_usage.test.ts` (the
  scripted endpoint's `anthropic-ratelimit-unified-*` headers to the plan meter), `background_stop_real.test.ts` (a
  Stop mid-answer, a Stop once the answer is over and a "Deny and stop", each sparing a background agent, D9),
  `mcp_notify.test.ts`.
- `integration/bridge_restart.test.ts`: a bridge's backend in its own process, SIGKILLed mid-run (D32); `holder/`:
  the holder's replay log and the CLI settings it keeps.
- `spike/`: the real CLI's behaviour the adapter relies on, the regression suite for every pin bump; the frame
  fixtures (`fixtures/frames/`) are re-recorded with `CC_SPIKE_RECORD=1` after a bump and the diff reviewed.
- One directory per part: `catalogue/`, `live/`, `mapping/`, `asks/`, `store/`, `terminal/`, `foundation/`.

## 10. Limits and known gaps

- A project or managed `allowedHttpHookUrls` that leaves our hook out still blocks it; it is told, not fixed (D29).
- A terminal session without the hook is watch-only with no answers; its asks stay in the terminal.
- `externalLive` is false, so a terminal's run shows only on a watch-only open (D28).
- Unverified offline: the `auto` compaction trigger against a real API, an `ORG_POLICY_LIMIT_PREFIXES` refusal, macOS
  Trash permissions for a service, a root-run bridge (D13, read in the binary, not run), and
  `system/session_writes_lost` from a real full disk (mapped from `sdk.d.ts`).
- A writer of a CLI that keeps no register (older than any this adapter was read against, 2.1.325) is not seen:
  its session would be resumed beside it (D28).
- The plan meter shows what hosted sessions reported: with no session run from the phone since a window reset, that
  window is not shown, and the plan's tier name is not known (D14). A terminal's own turns do not feed it.
- The terminal tail reads a refusal from its wording alone; history and live read the CLI's record of it (D18).
- History titles a slash command's printed result "Command output" (D26). CLI 2.1.336 also writes `commandRun`
  (`command`, `args`) on such a `system/local_command` entry, which `sdk.d.ts` does not declare; the result's text
  still comes from its `<local-command-stdout>` or `<local-command-stderr>` tags, so reading it would add an
  undeclared field and remove no parsing, and older transcripts lack it.
- `canUseTool` with `bypassPermissions` logs the SDK's `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning when such a session
  starts: in that mode the CLI asks nothing, which is what the person chose, and the callback stays for a mode set
  later, since a launch's options are fixed (D5).
- `disableSideloadFlags` is proven with the SDK's own policy tier (`managedSettings`, given to every CLI and settings
  read of a test home): the managed-settings file the CLI reads on macOS is in `/Library/Application
  Support/ClaudeCode/`, which no test writes, so that read path is the SDK's (`resolveSettings` "matches CLI startup"),
  not run. A CLI that answers `mcp_servers_applied: false` is covered by unit tests only: no offline launch was found
  that makes one.
- Across a bridge restart (D32), input queued in the bridge (not yet sent to the CLI) is lost with it; a run taken
  over is a `system` run; a run whose replay passed 64 MiB is taken over truncated (its asks kept, a warning shown),
  which is proven by `holder/replay_log.test.ts` and the code path, not by a 64 MiB run of the real CLI. A lost
  socket ends the run the phone sees and starts a new view of the same CLI. A CLI that re-runs a turn after its holder
  died is a run after history, its prompt not repeated in it.
- A session moved out of `auto` by a model without it is shown from the `status` frame (D13), proven on frames, not on
  the real CLI: every model CLI 2.1.336 lists supports `auto`.
- A background agent's progress (`task_progress`: what it runs, then a summary about every 30 s) maps to its Agent
  call, which ended when the agent went to the background, so the parent's background row shows the agent's title
  alone; what it does shows in its child session, which streams its tool calls (checked on CLI 2.1.336, a phone opening
  mid-run). The contract's `BackgroundTask` has no progress field. A long Bash call of the main thread shows its
  `description` from its first heartbeat, 30 s in; a subagent's tool gets no heartbeat.
- `prewarm()` (`@alpha`) is not used. Measured on CLI 2.1.336: from starting a session to its first text delta, against
  the scripted endpoint (ten runs each), a cold `query()` took a median of 178 ms and a claimed spare 80 ms; with the
  user's own signed-in configuration (five runs each), to the CLI's `initialize` answer, 187 ms cold and 40 ms from a
  spare. A gain of 100 to 150 ms does not pay for parked processes of 230 to 260 MB each
  (`sdk.d.ts`) and a spare per set of host options.
