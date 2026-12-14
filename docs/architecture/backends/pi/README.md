# The Pi adapter

`packages/bridge/src/backends/pi/` speaks the backend contract ([contract README](../../contract/README.md)) for Pi. It
runs the user's own installed `pi`: one `pi --mode rpc` per hosted session, kept by a holder process that outlives the
bridge (§1.1), plus short-lived `pi --mode rpc --no-session` probes for the catalogs. It bundles no Pi and imports no Pi package; the contract README
cites this file as `pi §n`, and the sections below keep that numbering.

Every Pi fact here was checked against Pi 1.10.0 (`@earendil-works/pi-coding-agent`, the devDependency the tests run),
by its docs and `dist/`, or by an experiment with `PI_CODING_AGENT_DIR` on a temp dir. Paths are relative to that
package, or name pi-ai's, pi-agent-core's and pi-mcp's of the same version. A fact that holds only from a release
later than 1.5.1, the oldest the adapter supports, names it.

## Run it

```bash
cd packages/bridge
bun test src/__tests__/pi        # every Pi test, against the real `pi` and a scripted model endpoint
bun test src/__tests__/pi/conformance.test.ts
```

The bridge finds `pi` from the config key `pi.cliPath`, else `pi` on the login shell's `PATH`
(`server/pi-cli-path.ts`). `broski-bridge doctor` reports it and its version.

## Layout

| Directory | What lives there |
|---|---|
| `rpc/` | The wire, on the adapter kit's `JsonlSplitter` (`adapter-kit/jsonl.ts`: LF-only records, CR stripped, 64 MiB cap) and `StdioChild` (`adapter-kit/stdio-child.ts`: its own process group, stderr tail, the stop ladder): `isRunDump` (`jsonl.ts`, Pi's `agent_end` among the oversized records), zod frames for responses, events and UI requests, `RpcClient` (request ids, deadlines, ordered delivery, backpressure), `PiProcess` (one `pi --mode rpc` on `StdioChild`). |
| `holder/` | The holder of a hosted session's `pi` (§1.1), on the holder kit Claude Code's holder shares (`adapter-kit/holder/`: the process, the socket protocol and the bridge's end of it, the backlog watch, how long an unattached agent is kept, the replay's bounded buffer, discovery): Pi's plug into the kit (`holder.ts`, `main.ts`), what it keeps for the next bridge (`replay-log.ts`), Pi's spec and `holder.json` (`protocol.ts`, `holders.ts`); the rest of Pi imports the kit's modules directly. The holder process loads only `node:` built-ins, the kit, `adapter-kit/jsonl.ts`, `adapter-kit/stdio-child.ts`, `rpc/child.ts`, `rpc/jsonl.ts` and `contract/clip.ts`. |
| `live/` | A hosted session: `SessionHost` driving the parts `host-parts.ts` wires (a `PiChild`, the run tracker, prompt desk, queue mirror, settings, usage feed, the event bridge, the entry cursor), and `SessionHosts` (the registry with its locks, revive, idle end and the bound on hosts). |
| `host/` | The bridge's own extension (`extension/{index,ask}.ts`), written into `~/.broski/pi/` and loaded with `-e`: the permission gate, the fallback `broski_ask` tool (registered `defaultActive: false`, additively enabled in new phone sessions unless a cooperating extension claims `broski:ask-tool`/`broski:probe-ask-tool`) and the `broski.*` records. `extension/` is agent code, read by the rest of the adapter only as text. |
| `ui/` | Extension dialogs as interactions (`dialogs.ts`, `interactions.ts`) and permission asks (`permission-asks.ts`, `permission-request.ts`). |
| `mapping/` | Pi's messages and events as contract events and transcript items. |
| `models/`, `catalog/` | The catalogs a probe reads (`get_state`, `get_available_models`, `get_commands`), cached per directory. |
| `store/` | Session files read and written by the bridge itself: listing, transcripts, rename, fork, delete, the watch. |
| `terminal/` | The terminal link: an extension Pi loads in the user's terminal `pi`, and the socket it reports to. |

`scripts/contract-gen/layers.ts` enforces that no file outside an `extension/` directory (`host/extension/`,
`terminal/extension/`) imports a Pi package, that such a directory imports only Pi's packages, `node:` built-ins and
itself, and that everything else reads it with `with { type: "text" }`.

## 1. Hosting

- **One process per hosted session**: `pi --mode rpc --session <file> -e <host extension>` in the session's cwd, with
  the bridge's login-shell environment and `PI_OFFLINE=1` unless the user set it (`pi-install.ts`, `childEnv`).
  Without it Pi runs `npm install` for a configured package that is missing, under a phone's request (proven by
  `host_hosting.test.ts`); with it Pi also downloads no fd or rg (§2).
- **Handshake**: `get_state`. Pi answers its first command only after every extension's `session_start` returned. A v1
  file has no entry ids and Pi mints random ones when it migrates the file, so the host starts with no last entry and
  asks `get_entries` once for Pi's (`host_hosting.test.ts`); the store's positional ids (§3) serve reads only.
- **A dialog asked in `session_start` fails the open.** Pi awaits every extension's `session_start` before it
  attaches its stdin reader (`dist/modes/rpc/rpc-mode.js:306` against `:661-670`), so that dialog can never be
  answered. Pi writes the request and, unless something else keeps its event loop alive, exits with code 0 a few ms
  later (4 ms on 1.8.0, 9 ms on 1.6.0, measured with an extension that asks a `select` there); when something does,
  it waits forever. The host refuses the open with the dialog's title as the request arrives, instead of waiting for
  the start deadline (20 s). Pi issue #12147 (open) reports the order.
- **Stop ladder** (`rpc/child.ts`): stdin EOF, 1.5 s; SIGTERM to the process group, 0.75 s; SIGKILL, 0.25 s. Pi runs
  `session_shutdown` on EOF; one SIGTERM during that shutdown does not interrupt it (`docs/rpc.md:93-97`, since 1.5.1:
  `CHANGELOG.md:409`). A healthy `pi` is gone in a few hundred ms. Session files cannot be cut by any timing, since Pi
  appends them synchronously (`dist/core/session-manager.js:842`). What a SIGKILL can cut is Pi's wait for an OAuth
  refresh in flight to be saved (`dist/core/agent-session-runtime.js:329-338`, since 1.5.1: `CHANGELOG.md:415`), which
  loses the rotated token; a refresh normally takes well under a second, and hosted children run with `PI_OFFLINE=1`,
  so none starts by itself. A stop the bridge asks for keeps this short ladder because a host's settle wait plus the
  ladder must fit the bridge's 5 s teardown (`host_hooks.test.ts`), after which a `pi` stuck in its shutdown would
  outlive the bridge with nobody to kill it; a refresh in flight when the ladder runs out can still lose its token, an
  accepted residual risk. A stop the holder makes unasked (§1.1: unattached past its limit, its directory gone, a
  signal to the holder) has nobody waiting on it, so there `pi` gets 16 s after stdin's end
  (`UNASKED_STOP_AFTER_EOF_MS`): Pi bounds a refresh at 15 s (pi-ai `dist/auth/resolve.js:47, 78`, pi-mcp
  `dist/oauth/client-settings.js:78`) and waits for it to be saved before it exits
  (`dist/core/agent-session-runtime.js:329-338`, `dist/extensions/mcp/runtime.js:435-445`). A stop a bridge asks for
  (`{"holder":"stop"}`) keeps the short ladder (`holder_shutdown.test.ts`): the bridge waits on it at most the ladder
  and 250 ms (`adapter-kit/holder/link.ts`). A holder stopping `pi`, asked or not, greets no bridge: it answers
  `stopping` and closes the connection, since `pi` takes no more input then. A bridge's start skips such a holder, so
  no read waits on it; an open, a revive or a lost socket's takeover waits until it is gone, at most that stop's whole
  length, then starts the session anew (or ends the lost run, Pi having stopped), and past it is refused `busy` ("still
  shutting down"): `pi` never runs twice on the file (`holder_shutdown.test.ts`). Claude Code's open waits the same
  way, for its own shorter stop ([Claude Code README](../claude-code/README.md), D32).
- **Measured** (5 starts, no extensions, M-series Mac): `get_state` answered 124–141 ms after spawn; RSS about 110 MB
  per `pi`.
- **New sessions** are written by the bridge before `pi` starts (header and `broski.origin`), because Pi writes no
  file until the first message. The model and thinking level a phone chose are set after the handshake with
  `set_model` / `set_thinking_level`, which do not change Pi's saved defaults (`dist/modes/rpc/rpc-mode.js:385-411`).
- **The phone's note never changes a session's system prompt**: a changed one makes the provider read the whole cached
  conversation again. A session the phone starts gets the note (`server/phone-writing.ts`) as the `broski_phone` section
  and keeps it as recorded, even after the config drops it; the phone's fork of a session begun elsewhere gets it once
  as a hidden `broski.phone_note` message after the prompt (`host/extension/`); and a terminal `pi` that goes on with a
  session the phone began keeps the recorded section through the link extension (`terminal/extension/phone-note.ts`).
  Proven by `live_phone_writing.test.ts`.
- **Idle and keep-open**: a host with no view, run, ask, compaction, retry or queued input ends; one that exits on its
  own is revived when a phone acts in its view again (`session-view.ts`); a view of a deleted session answers
  `closed`.
- **At most 8 hosts** (`MAX_HOSTED_SESSIONS`, `live/host-capacity.ts`): before a `pi` starts, the least recently used
  host with nothing in flight ends, even with a view attached. That view keeps showing what it showed, which an idle
  host had nothing to add to, and its next action starts a new host through the revive path and sends `resynced`
  with the new host's snapshot. A host with work in flight is never ended; when all are, the open or the revive is
  refused `busy`. A host whose session has work queued on its lock is skipped, so ending a host never waits on a lock
  while holding another (`host_capacity.test.ts`). Catalog probes are short-lived and not counted. Hosts taken over
  from holders at start (§1.1) make no room: they run already, and count against the bound from then on.

### 1.1 Holders: a run outlives the bridge

`pi --mode rpc` ends its run when its stdin closes, and a bridge's death closes it: a crash, or the daemon's SIGKILL
when a bridge does not end within 10 s of its SIGTERM (`packages/link/daemon/src/supervisor.rs`). So a hosted `pi` is
never the bridge's child. `startHost` starts a holder, the bridge binary again with `__pi-holder <dir>` (`src/index.ts`;
from source `bun <entry> __pi-holder`, `server/holder-command.ts`), detached into a session of its own, stdio ignored
but for stdin, over which the bridge writes the launch spec once (the `pi` path, args, cwd and environment, which holds
secrets: never argv, never a file) and closes it. The holder runs with `PATH`, `HOME`, `TMPDIR` and `LANG` alone.

- **Its directory** is one no holder had before, `~/.broski/pi-hosts/<6 random characters>/` (`mkdtemp`, `0700`), so a
  launch only ever reaches the holder it started; a session's holder is found by the `sessionId` its `holder.json`
  names. In it: `sock` (`0600`, short because a unix socket path is at most 103 bytes on macOS; a holder never takes a
  socket another left) and `holder.json` (`holderVersion`, `pid`, `sessionId`, `piPid`, `agentStart`, `file`, `cwd`,
  `startedAt`, `extension`, the bridge extension's hash). The holder listens, writes `holder.json`, then starts `pi`
  as `PiProcess` does (its own process group), notes how `ps` reads `pi`'s start (`agentStart`), and removes the
  directory when it ends. A directory nothing answers in is removed; the only process ever signalled from it is the
  `pi` it names by pid and start, when that `pi` outlived its holder (`adapter-kit/holder/left-agent.ts`: SIGTERM to
  its group, then SIGKILL), so no second `pi` runs on the file.
- **The protocol** is JSON lines. Pi's records pass through as Pi wrote them; the holder's start with `{"holder":`:
  `hello` (`version`, `sessionId`, `extension`, `replayed`, `truncated`), then the replay, then `live`, then Pi's
  records as they come; `exit` (`code`, `signal`, `error`, `stderr`) when `pi` ends; `replaced` to a bridge another
  one displaced (one bridge at a time, the newest wins); `stopping`, in place of `hello`, to a bridge that connects
  while the holder stops `pi` (a bridge of before the frame reads it as a holder that does not greet, and refuses the
  session the same way, so `HOLDER_VERSION` stays 1 and holders survive the upgrade); `oversized` for a record past the
  64 MiB cap. From the bridge,
  complete lines go to `pi`'s stdin through one writer queue; a half line from a bridge that went is dropped, so the
  next bridge's first command is not glued to it; `{"holder":"stop"}` answers every dialog still open with Pi's
  default (`cancelled`, as a bridge's own stop does) and runs the stop ladder (§1) in the holder. A socket
  that closes without `exit`, or `replaced`, is this bridge losing the session, not `pi` ending. `replaced`: another
  bridge took it, and what this one showed ends. A socket that closed: the host shows what it showed, run and asks
  included, emits nothing, answers `busy` ("reconnecting"), and still counts as busy, so the core keeps the session
  open and a terminal is warned; the bridge takes the holder over again (`live/reattach.ts`: at once, then after 0.5,
  1, 2 and 4 s, each attempt under the session lock and no wait under it), the view moves to the new host with
  `resynced`, and no run ends. When no holder answers any more the run ends `backend_unavailable` ("Pi stopped while
  the bridge was reconnecting to it"); when the attempts run out it ends saying the run may still be going on, and
  the next action takes the holder over. A takeover that fails lets the holder go: it never stops its `pi`.
- **`pi` is never made to wait.** The holder reads its stdout without pause (`adapter-kit/holder/backlog.ts`). A backlog alone is
  no stall: one tool's progress record may be as large as the 64 MiB cap (a subagent tool that reports its whole
  conversation sends tens of MB each time; real session files hold tool results of 17 and 36 MB), and a burst of them
  outruns any reader for a moment. A bridge is dropped when its backlog, beyond what is left of its replay, stays past
  64 MiB for 5 s without the socket draining, or passes 256 MiB at all; it then takes the session over again with a
  replay.
- **The bridge's reading** (`rpc/client.ts`): a tool's progress that a later one of the same call supersedes before it
  is delivered is dropped (the adapter reads each as the whole output so far, `output_replaced`, as the replay does).
  Past 16 MiB waiting for delivery the transport is paused, but never while a lookup is pending: a delivery awaits
  `get_entries` for the entry a message was stored as, and its answer comes behind what is already sent. A replayed
  message the file already held is matched from the seeded entries without asking Pi.
- **The replay** (`replay-log.ts`) is every record since the session was last at rest, without `response`s (they answer
  the dead bridge's commands). At `agent_settled`, with no compaction or retry open, it starts over keeping only the
  dialogs nobody answered whose own `timeout` has not run out (a permission ask goes, Pi dropped it with its run's
  signal, §8.4) and the last `setStatus` per key. A replayed dialog's `timeout` is what is left of it. Past 64 MiB the
  deltas of messages and outputs of tools that have ended, and outputs a later one replaces, go first; if the rest is
  still too much the replay is `truncated` to its asks and statuses until the next rest.
- **Unattached** (`adapter-kit/holder/orphan-policy.ts`), a holder keeps an idle `pi` 10 minutes (from when it went idle), a running one
  4 hours, one asking a human 24 hours, then stops it, which persists the run in the session file as any stop does. It
  also stops `pi` when its directory is gone, and on SIGTERM, SIGINT or SIGHUP. A holder killed outright closes `pi`'s
  stdin, which ends it.
- **Taking over** (`SessionHosts`): at start the bridge scans `pi-hosts` (`adopting`); every open, revive, list and read
  waits for it, and an open first asks for a holder of its session under the session lock, so no second `pi` ever
  starts on a file a holder runs. Each holder is taken over under its session's lock, the host built as for a stored
  session (`store.locate`, `facts`) plus the file's entries since its last user message, which the replayed messages
  are matched to (`EntryCursor`'s seed), and the `broski.prompt` records, so the replayed user message carries its
  `clientRequestId`. The replay runs through the ordinary `RpcClient`/`EventBridge` path with nothing written twice (no
  record, usage pull, title or notice), the run under way becomes a new run (trigger `system`) with its tool calls and
  asks (re-raised with Pi's own dialog id), then the usual handshake, then the host is ready and announced. A truncated
  replay starts no run and says so in a notice; the next event starts one. A holder of another protocol version, or
  whose `holder.json` cannot be read, is stopped; one whose `pi` runs another version of the bridge's extension is
  taken over and ends once idle (`retiring`). A run that ended with no bridge is taken over idle, and its `pi` ends.
- **Shutdown**: an idle host stops its `pi` as before; a host with work under way is let go, its holder keeping it.
  The backend's `dispose` closes the hosts as it begins, so an open that finishes while the probes and the link wind
  down is answered `closed`.
  `broski stop` and `broski uninstall` stop every holder (`adapter-kit/holder/holders.ts` `stopHolders`); `broski restart`
  spares them.
- **Supervisors**: launchd kills a job's process group, which a holder has left.

### 1.2 Letting a session go to a terminal

`handoff` (contract README §5 rule 16, core README §27; `handoff.ts`, `SessionHosts.whenIdle`) stops this bridge running
a session so a terminal's `pi` can. The offer changes nothing: a subagent's child session is `unsupported`, a missing
`pi` `backend_error`, one with no file or no folder `not_found`, a session a terminal `pi` has open (the terminal link's
registry) or a host reconnecting to its holder or with work in flight `busy`. Its release runs under the session lock, as
a delete does, and checks the terminal and the host again; then an idle host ends at once (its `pi` stopped through its
holder's ladder, at most 2.75 s, before the lock frees). The offer is the session's folder and
`[<the user's pi>, …, "--session", <id or file>]` as Pi's own resume command names a session (pi-coding-agent 1.10.0
`docs/terminal-setup.md`, Program resume): `--agent-dir <dir>` when the bridge's agent folder is not the default one,
the session's id when its file lies in that folder's `sessions/`, else its file (`pi/live_handoff.test.ts`: the offer
leaves the host's `pi` running, the release ends it).

## 2. Status

`status.ts`: `pi` found or not (with the fix), `pi --version` (cached by the file's stamp; a warning below 1.5.1, the
release with the RPC shutdown fix, and one above `CHECKED_PI_VERSION`, the devDependency's 1.10.0 these facts were
checked against), and whether the agent dir's catalog has a model. `pi --version` loads no extension (experiment). A
`models.json` Pi cannot read is reported in Pi's own words, which the probe reads from its stderr
(`Warning: models.json error: …`, `dist/core/agent-session-services.js:114-117`; RPC mode prints it from 1.7.0,
`CHANGELOG.md:187`): an error in place of the sign-in hint when no model is left, else a warning. A warning also says
when a hosted `pi` could not run its find or grep tool: Pi takes fd and rg from `<agentDir>/bin` or the PATH and
downloads them only when not offline (`dist/utils/tools-manager.js:13-18, 63-80, 289-299`), which a hosted `pi` is
(`managed-tools.ts`, checked only while `PI_OFFLINE` is on); a terminal `pi` downloads both as it starts
(`dist/modes/interactive/interactive-mode.js:886-887`).

## 3. Sessions and listing

Session files are Pi's JSONL (`docs/session-format.md`), read by `store/` without Pi: listing by header cwd, titles,
paging by keyset cursor, the watch, and v1/v2 files migrated in memory as `dist/core/session-manager.js:30-85` does
(a v1 compaction's `firstKeptEntryIndex` becomes `firstKeptEntryId` and is dropped). Rename appends a `session_info`
line; delete goes through `trash`. Fork writes a new v3 file beside its source when the source lies where its cwd's
sessions go, under the real path (where the bridge and a terminal in that folder file them) or under the header's
(where Pi keeps them), so whoever listed the source lists the fork; else where Pi's own fork goes, the sessions
directory set or the header cwd's (`store/mutations.ts`, `dist/core/agent-session-runtime.js:221, 239`). A last line
a crash tore, which Pi ends with `\n` when it next opens the file and then skips as no JSON, is skipped by the store
too (`store/jsonl-reader.ts`, `dist/core/session-manager.js:316-326, 371-372`).

A title from the first prompt is its first 200 characters on one line, with `…` when cut (`mapping/prompt-title.ts`):
every listing page carries one per row, and whole prompts made a page of 200 rows 176 KB. A search
(`SessionQuery.search`) reads the rows newest first until its page is full or it has read 2,000 of them, and its
cursor stands at the last row read (`store/list.ts`). A line of a session file is read whole up to 64 MiB
(`store/line-scanner.ts`); an entry past that shows in the transcript as a warning notice naming its size, and the
entries around it read as usual.

## 4. Transcript

Read from the file, newest first; a hosted run cuts the transcript at the entry it started after. A user message's
`clientRequestId` and image names come from the `broski.prompt` record that names its entry id; a denied or aborted
tool result from `broski.tool_outcome`. The transcript keeps the branch's entries from before a compaction as well as
the compaction itself, so the phone can scroll back past it (`live_compaction.test.ts`); Pi's terminal draws only
what the model still reads, the compaction and the entries from its first kept one
(`dist/modes/interactive/interactive-mode.js:3626-3631, 3662-3664`, `dist/core/session-manager.js:201-231`).

## 5. Live events

`message_update` carries no `partial` over RPC; `toolcall_start` names its call (`docs/json.md:72-93`). Message ids
are minted by the adapter. A run starts on `agent_start` or a `started` prompt, and ends only on `agent_settled`
(`aborted` decides aborted). Usage is pulled with `get_session_stats` after each assistant message, before a run's and
a compaction run's end, as a session opens, and when Pi appends a `usage` entry (`entry_appended`). Only the idle
cache warmer's entry (`kind: "cache_warm"`, `dist/core/cache-warmer.js:188`) moves the cache window: usage an
extension records with `pi.appendUsage` (1.8.0+, `dist/core/agent-session.js:2947-2949`), such as a subagent's, was
another context's request, and only its cost counts, in the totals `get_session_stats` reports (`CHANGELOG.md:107`).
`Usage.cache` reads the model's `promptCache` (`short` / `long` with `cacheWrite1h`, falling back to Anthropic 5m/1h
only on `provider === "anthropic"` without `promptCache`), labelling explicit writes `exact` and read-only refreshes
`estimated`. Oversized `agent_end` dumps are dropped silently in both `rpc/client.ts` and `holder/holder.ts`
(>64 MiB). An extension's `sendMessage` with no turn starts no run.

## 6. Input

Every mode is a `prompt` with `streamingBehavior` (`steer` / `followUp`) when a run is active (`docs/rpc-commands.md:7-42`).
Pi answers once it has decided: `started`, `queued` or `handled`. Text is sent as typed, so text that names an extension
command runs it and a template expands (`docs/rpc-commands.md:31-33`). A prompt sent while Pi runs a run's
`agent_settled` handlers is answered after the settle and starts its own run; the bridge reports `busy` for a `start`
until `run_finished`. No deadline ends a `prompt`: an extension's `input` handler or command may wait on a human
for as long as the human takes, so only Pi's answer or its exit does. The phone is answered at the run's start (§8) or
by the core's own 120 s deadline, which leaves the prompt with Pi (`ask_deadlines.test.ts`).

## 7. Control

Stop: the run's asks are withdrawn, `clear_queue` hands queued input back (`input_returned`), then `abort`. Pi answers
`abort` only once the run stopped; an `input` dialog with no signal holds it until cancelled (experiment), which the
withdrawal does. Past the 10 s deadline the abort is still accepted and the run ends when Pi settles it. Compaction:
`compact`, refused while a run is active; its run ends after its usage is shown.

## 8. Interactions

### 8.1 What asks

Extension dialogs (`select`, `confirm`, `input`, `editor`; `notify` is a notice) and the bridge's permission gate.
`setStatus` under the bridge's own `broski:tasks` key carries the background tasks extensions announce; other
statuses, `setWidget`, `setTitle` and `set_editor_text` draw on a terminal's screen and are ignored. A displayed
extension message (`sendMessage`) is an `activity`, live and from the session file: as its `details.broski` hint
says, else its `customType` over its text (`mapping/custom-activity.ts`, [extension-hints.md](extension-hints.md)).

### 8.2 Requests

`extension_ui_request` frames (`docs/rpc-extension-ui.md`), validated in `rpc/frames.ts`.

### 8.3 Answers

`extension_ui_response` with `value`, `confirmed` or `cancelled`. A cancel gives the extension Pi's default.

### 8.4 Timeouts and cancellation

A dialog's own `timeout` is resolved by Pi; the interaction carries `expiresAt` and is withdrawn at it. A dialog whose
own signal ends it is resolved by Pi with no message to the client (`dist/modes/rpc/rpc-mode.js:52-84`), so the bridge
cannot tell which of an extension's dialogs that befell. The permission ask is bound to its tool call's signal
(`ctx.signal`): it is withdrawn when its run ends, and one the gate raises once the run's abort has begun (a second
parallel call, preflighted while `clear_queue` is in flight) ends at once with Pi's default, which blocks the call; left
alone it would outlive `run_finished` as an ask nothing can answer (`live_permissions.test.ts`). `broski_ask`'s card is
bound to its tool call's signal too (its title says `run: true`) and is withdrawn the same way, however the run ended
(`live_broski_ask.test.ts`). Any other dialog still pending when its run ends is raised again on its own and only a
human ends it. Shutdown expires every ask; a dialog asked from a `session_shutdown` handler after stdin closed can never
be answered, and Pi exits once its event loop is empty (`dist/modes/rpc/rpc-mode.js:588-603, 658-661`, experiment).

### 8.5 Re-delivery

Asks are the bridge's own: one pending when a view closes is in the next open's snapshot. One pending when the bridge
dies is kept by the holder (§1.1) and raised again by the next bridge, a new interaction with the same request and the
time its dialog has left, answered to Pi under Pi's own id; one answered before is not raised again. Asks expire when
`pi` exits.

### 8.6 The permission gate

`host/extension/index.ts` handles `tool_call` when the session's mode is `ask`: it asks with `ctx.ui.input` whose title
is `broski-permission:` + the call as JSON, passing `ctx.signal`, and the bridge answers with a verdict as JSON
(`allow`, `allow_session`, `deny` with a message). An edited input is checked with pi-ai's `validateToolArguments`; one
it refuses is asked again with the problem. Permissions live in the last `broski.permissions` entry, read at
`session_start` and appended by the bridge through the extension's `broski-host` command. `broski_ask` (`host/extension/ask.ts`,
registered with `defaultActive: false` and additively enabled in new phone sessions unless a cooperating extension claims
`broski:ask-tool`/`broski:probe-ask-tool`) is exempt from the permission gate. The extension also cancels
`session_before_switch` and `session_before_fork`, so the `pi` stays on the session the bridge opened.

The gate is off unless the session's mode is "Ask first" (`modes.ts`, default `off`). A user's own approval
extension runs beside it, not instead of it: Pi runs every extension's `tool_call` handler in turn and stops at the
first that blocks (`dist/core/extensions/runner.js:972-987`), and loads `-e` extensions, the bridge's among them,
before those it finds (`dist/core/resource-loader.js:432`). So in "Ask first" the phone is asked first; a call it
allows still goes to the user's extension, which may ask again with a dialog of its own (§8.1), and a call it denies
never reaches it.

## 9. Catalogs

`probeCatalog` runs `pi --mode rpc --no-session` in the directory: `get_state`, `get_available_models`,
`get_commands`; fire-and-forget UI frames are ignored and a blocking startup dialog fails the probe at once naming it
(since Pi does not read stdin before `session_start` finishes). A listing with a hosted session in that directory asks that `pi` instead. The cache
holds a read for 30 s while the stamps of Pi's sources (auth, models, settings, trust, extensions, prompts, skills, the
project's `.pi`) are unchanged, stamped once the probe is done: a first `pi` start writes an empty `auth.json` and
`models-store.json` (experiment). The backend's `dispose` stops a probe under way and waits for its `pi` to end, so
none outlives the bridge or writes into a directory its owner removed (`catalog.test.ts`). RPC lists only models Pi can run, so `includeUnavailable` adds nothing.
A model's `label` (1.9.0+), such as llama.cpp's `preset` or `hf cache`, is its `description`, which tells apart the
entries a provider lists for one model; the models keep Pi's order, which is the provider's own (llama.cpp's is
ranked, `dist/extensions/llama/provider.js:30-34`), and `rank` is not read (`catalog.test.ts`). A `pi` with no model reports a placeholder
(id, provider and api all `unknown`) as `get_state`'s model; `selectedModel` reads it as none, so a session shows no model
and `setThinking`, `compact` and a prompt (which Pi refuses as "No API key found for the selected model") answer
`no_model` (`live_no_model.test.ts`).

The commands of Pi's built-in extensions are listed like any extension's. Over RPC, `/mcp` answers with a notice of
the MCP servers' state (with none configured, where to add them) and `/llama` with a warning that it works in
interactive mode only, both `handled` (1.10.0, experiment with an empty agent dir). The agent dir is watched, folders
included (`config-watch.ts`): a change to `auth.json`, `models.json` or `models-store.json` invalidates the models,
one to `settings.json`, `trust.json` or under `extensions/` the models and the commands, one under `prompts/` or
`skills/` the commands; nothing under a hidden folder or `node_modules`, which Pi's discovery skips. Each is announced
as `catalog_invalidated`, the models with a fresh `status_changed`.

## 10. Reconnect

A view reopens on the host's snapshot; a host whose `pi` exited is revived on the next action. After a bridge restart
the session's holder is taken over (§1.1): the run under way is in the reopened snapshot under a new `RunId`
(conformance `runsSurviveRestart`, contract README §5 rule 11).

## 11. External sessions

Any session whose working directory still exists and that no linked terminal holds opens hosted and controllable,
keeping its `origin: "external"` metadata and leaving its recorded system prompt and tools untouched so the prompt
cache stays warm. A terminal `pi` runs the Broski link extension, installed in the agent dir, which reports over a
unix socket with a key file ([terminal-link.md](terminal-link.md)); it does nothing outside the interactive terminal
(`ctx.mode`), so the bridge's own `pi` links nothing. What the terminal asks reaches the phone too: the extension
wraps Pi's shared `ctx.ui` (`select`, `confirm`, `input`, `editor`, `custom`) and listens on `broski:questions` in
TUI mode ([extension-hints.md](extension-hints.md)), the bridge raises mirrored dialogs as asks (`terminal/dialogs.ts`)
where the first answer wins, and reports `ui_prompt` notices only for `editor` and `custom(..., { blocked })` (never
for non-blocking TUI overlays). When the terminal quits or switches sessions, open views return to controllable
dormant-hosted mode (lazy revive on the next phone action) rather than watch-only. When resuming a phone-started
session whose branch recorded `broski_ask`, `terminal/extension/ask.ts` registers and activates `broski_ask` lazily
in TUI mode with exact schema parity, racing terminal select/multi-select/input against the phone card.

The link extension (v11) also moves the phone with the terminal's `/tree`, cuts an idle compaction at the leaf Pi
compacts, names the run a phone's template or skill starts so its expansion carries the phone's id, answers an
extension command the phone sends `handled`, and links a terminal whose `ctx.ui` it cannot wrap, with dialogs left to
the terminal ([terminal-link.md](terminal-link.md)). The bridge lists the sessions of the session directory it
resolves (§3); a terminal `pi` started with `--session-dir` keeps its sessions elsewhere, so the phone does not list
them, and one started with `--agent-dir` (1.7.0+, `docs/cli.md:100-101`) reads another agent dir, which holds
neither the link extension nor the sessions the bridge lists. A hosted session in a folder Pi does not trust warns
as it opens (§15); a terminal `pi` deals with trust itself, by its own prompt or warning.

`locate` (shared terminals plan §7.1) answers the session a linked terminal `pi` in the terminal's foreground process
group has open (`TerminalRegistry.locate`), the group's leader first: the group of the pid its link said hello with is
read once with `ps` (`processIdentities`) and kept while the link lives, which holds the pid, so a `pi` a launcher
started is found as well as one the shell runs itself; `"unknown"` when `ps` fails for a terminal whose group is not yet
read. A terminal that quit or switched sessions is gone from the registry (`terminal_locate.test.ts`).

## 12. Capabilities

`traits.ts`: text and thinking streams, start/steer/queue, images, commands, the queue, `tool_permission`,
`questions` (`broski:questions`), `choice`, `confirm`, `text`, thinking, children, usage, `externalLive`; no plan proposals, no `cancelQueued` (RPC has only
`clear_queue`). Every one passes `runConformance` against the real `pi`.

## 13. Mapping

`mapping/`: stream blocks keyed by content index, tool calls by provider id per response, results with file changes for
`edit` and `write`, a `!` command's truncation note in Pi's words (with why the full output was not saved, 1.6.1+:
`dist/core/messages.js:40-46`), compaction and retry events, error classes (overflow by pi-ai's own patterns, in their
order; excluding Bedrock `Throttling error:` and `Service unavailable:` from overflow; a Google AI Ultra plan's spent
allowance `quota`, and a model the plan lacks or the plan switched off in Pi `model_unavailable` whatever Google's text
says of quotas, read from the hint Pi adds, 1.9.0+; an account with no eligible plan stays `auth`), `adapter-kit/phone-text`
sanitization on dialogs and questions (mapping cleaned option labels back to original labels), and usage + `CacheWindow`
from Pi's totals and per-model `promptCache`.

## 14. Facts relied on, and where they come from

| Fact | Source |
|---|---|
| LF-delimited JSON records; responses carry the request id | `docs/rpc.md` |
| `prompt` answers after its preflight with a disposition; extension commands run at once | `docs/rpc-commands.md:7-42` |
| `streamingBehavior` is required while streaming | `docs/rpc-commands.md:20-27` |
| `get_entries` with `since` | `docs/rpc-commands.md:689-717` |
| stdin EOF is an orderly shutdown; a second signal exits | `docs/rpc.md:93-97` |
| extensions bound before stdin is read; an unanswerable `session_start` dialog ends `pi` with code 0 | `dist/modes/rpc/rpc-mode.js:306, 661-670`; experiment |
| dialog timeout and signal resolved by Pi, client not told | `dist/modes/rpc/rpc-mode.js:52-84` |
| `set_model` / `set_thinking_level` do not persist | `dist/modes/rpc/rpc-mode.js:385-411` |
| `PI_OFFLINE` stops package installs, fd and rg downloads, and startup requests such as catalog refreshes | `dist/core/package-manager.js:52-58`; `dist/utils/tools-manager.js:13-18, 289-299`; `docs/environment-variables.md:84`; `host_hosting.test.ts` |
| an OAuth refresh in flight is saved before `pi` exits, within 15 s | `dist/core/agent-session-runtime.js:329-338`; pi-ai `dist/auth/resolve.js:47, 78`; pi-mcp `dist/oauth/client-settings.js:78` |
| only the cache warmer's `usage` entries are this context's requests | `dist/core/cache-warmer.js:188`; `dist/core/agent-session.js:2947-2949` |
| an extension that fails to load ends `pi` with the reason on stderr | `start_reports.test.ts` |
| the provider gets the session id when the model asks for affinity | pi-ai `dist/api/openai-completions.js:482-492` |
| retryable provider errors | pi-ai `dist/utils/retry.js:4-167, 267-274` |
| a Google AI Ultra failure is its status, Google's text and Pi's hint; Pi retries neither a spent allowance nor a model the plan lacks | pi-ai `dist/api/google-interactions-errors.js:18-93`; `dist/utils/retry.js:28-33`; `mapping_google_ultra.test.ts` |
| a model may carry a `label` and a `rank`; llama.cpp's provider lists its models ranked | pi-ai `dist/types.d.ts:682-689`; `docs/custom-provider.md:151-153`; `dist/extensions/llama/provider.js:30-34` |
| context overflow errors | pi-ai `dist/utils/overflow.js:38-70, 151` |
| supported thinking levels | pi-ai `dist/models.js:716-728` |
| a `pi` with no model holds the "unknown" placeholder model | pi-agent-core `dist/agent.js:18-29`; `dist/core/auth-guidance.js:3,17-19`; experiment |

## 15. Deviations from the SDK adapter

- A `session_start` dialog fails the open (§1).
- A permission ask and `broski_ask`'s card are withdrawn when their run ends; any other dialog Pi ended by its own signal waits for a human, raised again on its own (§8.4).
- Typed text that names a command runs it (§6).
- A prompt during Pi's settle is `busy` (§6).
- Start problems are reported only when they end `pi` (an extension that fails to load); a missing package is not
  reported. A project Pi does not trust is: the host extension warns as the session opens, by Pi's own test
  (`ctx.isProjectTrusted()` and `hasTrustRequiringProjectResources`, `dist/modes/interactive/interactive-mode.js:3641-3648`),
  that the folder's resources were skipped and that `/trust` in a terminal `pi` loads them; nothing trusts it for the
  user. A view that attaches to the host later is not told again.
- No unavailable models are listed (§9).
- A hosted `pi` runs offline, so it downloads neither fd nor rg; with neither in `<agentDir>/bin` nor on the PATH,
  its find or grep tool fails, and the status says so (§2).
- A session the phone created and never prompted keeps its file (header, `broski.origin`, permissions), where Pi
  writes none until the first message: removing it when its host ends would race a phone that creates a session and
  then opens it.
- An extension command's dialog is taken to be the command's while the command runs, even with a run active; RPC
  gives a dialog no origin.

## 16. Tests

A world (`__tests__/pi/helpers/pi-world.ts`) is a temp home and agent dir, a scripted OpenAI-compatible endpoint
(`__tests__/helpers/scripted-openai-server.ts`) registered in `models.json` with session affinity, so each session's
requests are routed to its own script (`pi-router.ts`), a driver extension that waits on the endpoint's gates and
reports in notes, and the real backend running the devDependency's `pi` behind a shim that logs each start (for the
process-leak checks). `conformance.test.ts` runs `runConformance`; the `live_*`, `host_*`, `gate`, `catalog` and
`terminal_*` files cover the rest at the same seam; `mapping_*` and `store_*` feed Pi-shaped values through the
adapter's own frame schemas. `holder_*` run the holder over a real socket against a stand-in `pi`
(`helpers/fake-pi.ts`); `host_restart` kills a bridge running in a process of its own (`helpers/bridge-process.ts`)
with SIGKILL and has the next one take its sessions over. The store's tests compare what it reads and writes with
what Pi's own `SessionManager` reads and writes (`store_parity`, `store_fork_dir` and others).

`BROSKI_TEST_PI` names another `pi` for the hosted sessions and the probes, such as an older release or the one a
user installed. The terminal rigs and the store's comparisons import Pi's packages, so they still run the
devDependency's Pi; a test that compares a terminal's prompt with a hosted one runs only when both are that Pi
(`TERMINALS_RUN_PI_BIN`), since each Pi writes where it is installed into its system prompt. A test of what an older
Pi lacks runs only when `piBinIsAtLeast` the release that added it. The three Pis the adapter is checked against:

```bash
bun test src/__tests__/pi                                   # the devDependency's 1.10.0
BROSKI_TEST_PI=/path/to/pi-1.6.0/node_modules/.bin/pi bun test src/__tests__/pi
BROSKI_TEST_PI="$(which pi)" bun test src/__tests__/pi      # the user's own
```

## 17. Risks and open questions

- A holder is a second Bun process per hosted session: about 30 MB resident beside `pi`'s 160 MB (measured on the
  compiled binary, macOS arm64). It runs the code of the bridge that started it, so after an upgrade old holders speak
  the old protocol: one of another `HOLDER_VERSION` is stopped, one whose `pi` runs an older bridge extension retires
  when idle.
- launchd is relied on to kill only the job's process group, which a holder leaves with `setsid`; this was reasoned
  from launchd's documented `AbandonProcessGroup` behaviour, not tried against a live LaunchAgent.
- A hosted session costs about 140 MB (25 MB holder and 113 MB `pi`, median of real sessions; up to 240 MB with the
  user's extensions). The bound on hosts is a tenth of the machine's memory at 250 MB each, between 8 and 32
  (`live/host-capacity.ts`: 8 at 16 GB, 19 at 48 GB, 32 from 80 GB), or `pi.maxSessions` (1–128) in the bridge's
  config. With every host busy another session is refused `busy`, and the message names the setting.
- A Pi release that changes an RPC shape fails the frame schemas, which reports a fault instead of guessing.
- The permission gate rides on `ctx.ui.input`; a Pi that changes how `input` titles reach RPC breaks it.
- After a downgrade, a terminal still running the v11 link extension sends frames the older bridge's strict schemas
  refuse (its snapshot's `lastEntryId`, `leaf`, `dialogs_unmirrored`), so that bridge closes each connection and the
  terminal stays unlinked until it restarts with the copy the older bridge installs.
- Pi tells an extension nothing when it drops a prompt, so the link keeps every prompt of the terminal's that passed
  its `input` handler (at most 16) until a run starts from it or Pi delivers it ([terminal-link.md](terminal-link.md)).
  One that gives the phone's exact text keeps that text from getting the phone's id, held or dropped alike (the link
  sees no difference), until then, until 16 newer prompts are kept, or until a session starts; the phone then shows
  that prompt twice. A prompt another extension's `input` handler rewrites, text or images, into exactly the phone's is
  the one case no extension can tell apart (Pi lets a handler return any text and images, and names no source in
  `before_agent_start`). A template edited after the terminal's Pi loaded it and before the link first read it (or
  one over 1 MiB) cannot be told until a session starts (a reload included), since Pi goes on with the text it loaded:
  the phone's prompt of it gets no id and holds up no other, and a terminal prompt of it keeps every run with its
  images without the phone's id until 16 newer prompts are kept or a session starts.
- A last line is parsed once more to tell whether a crash tore it, and a last line with no `\n` (a writer mid-append,
  or a crash before Pi ends it) to tell what it is: 80 to 150 ms to read and parse a 42 MB line of escaped text
  (measured on an M-series Mac, five runs), once per line. What each was found to be is remembered (16 files, 16 lines
  each; `store/line-memo.ts`), so a later index build reads only its last 64 bytes while the file is the same one
  (device and inode) and was never seen shorter; a line with no `\n` that grows is parsed again, and once Pi ends it
  with `\n` it is read as any other line. A header that is such a line (a file with no entry yet) is remembered the
  same way. Pi's in-place rewrite of a file (`_rewriteFile`) that leaves a line at the
  same offset and length with the same last 64 bytes yet changed would be taken as it was.
- An edit to an existing template or skill changes no stamp the catalog cache reads (it stamps the folders), so a
  read from the 30 s before is served until it expires, even after `catalog_invalidated`. `~/.agents/skills` lies
  outside the agent dir: the cache stamps it, but nothing watches it.
