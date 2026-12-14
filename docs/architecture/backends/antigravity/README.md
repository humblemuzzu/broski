# The Antigravity adapter

`packages/bridge/src/backends/antigravity/` speaks the backend contract ([contract README](../../contract/README.md))
for Antigravity. It runs the user's own installed `agy` over its ACP server, `agy acp`: ACP v1, JSON-RPC 2.0 as JSONL
over stdio. One live front, `agy acp --process-per-session`, hosts every session the phone has open; short-lived plain
`agy acp` jobs read the session list, each directory's catalog and a session's history. It bundles no `agy` and
imports no package of agy's: `BACKEND_SDKS` in `scripts/contract-gen/layers.ts` has no `antigravity` entry, so
`bun run check:layers` proves it. It is registered in every bridge (`server/contract-backends.ts`).

The agy facts here are of **Antigravity CLI 1.5.30**: §1 marks each one recorded (the fixtures, each naming the `agy`
it was recorded on), run (on the `agy` named there), documented in agy's changelog, or carried from an earlier `agy`
and not seen again since (see also Google's December 1, 2026 Terms update below). ACP facts are the protocol's v1 schema
(agentclientprotocol.com `schema/v1/schema.json` and `schema.unstable.json`); `acp/frames.ts` reads its payloads as
the schema's own readers do. `status()` reads `agy --version` and compares it with nothing: a different `agy` runs,
and a payload it changed that no longer reads is reported as a fault (§11).

## Why ACP

| Way in | Verdict |
|---|---|
| `agy acp` | Used. agy's documented integration for clients; adds nothing to install; runs the user's own `agy`, sign-in, plan, models and config. |
| Antigravity's official SDK | Not used: a Python package that bundles its own runtime and signs in with an API key or a cloud account, not the user's plan. |
| `agy -p` with JSON output | Not used: it ran a command without asking and has no way to answer a permission. Running the unmodified CLI headless is permitted ([FAQ](https://antigravity.google/docs/faq)); it just cannot carry the phone's asks. |
| Unofficial SDKs | Not used: unofficial, and some call agy's private endpoints. |

The ACP client in `acp/` names nothing of agy's. It sits in the adapter's directory because it has one user; it
moves to `adapter-kit/` when a second ACP agent arrives.

## Google's rules for third-party ACP clients

Google updated the [Antigravity Additional Terms of Service](https://antigravity.google/terms) and
[FAQ](https://antigravity.google/docs/faq) on **December 1, 2026 (UTC)**, explicitly superseding the earlier
pre-update guidance in `#1493` ([antigravity-cli#2065](https://github.com/google-antigravity/antigravity-cli/issues/2065),
2026-12-02).

### What Google permits and prohibits

- **Permitted** on personal consumer plans (Free, Plus, Pro, Ultra): running the **official, unmodified `agy` binary**
  through its supported interfaces — wrapping it in a third-party UI via ACP (`agy acp`), invoking official headless
  CLI subcommands (`agy usage --json`, `agy conversations clean`, `agy login --status`), and configuring supported
  extensions including MCP servers (`broski_notify`), skills, rules, hooks, plugins, and supported prompt extensions
  (`_meta.antigravity.systemPrompt.append`).
- **Prohibited**: extracting or using Antigravity OAuth tokens directly outside the official runtime, modifying or
  bypassing the runtime, calling private Google internal endpoints (`cloudcode-pa`, `v1internal:*`), repurposing `agy`
  as a raw model proxy for an external agent loop, or sharing/pooling/reselling individual entitlements across users.

### What Broski does and never does

- Runs only the user's own unmodified `agy` binary (`agy acp`, `agy acp --process-per-session`, `agy --version`,
  `agy usage --json`, `agy conversations clean --yes <id>`, and, for the doctor, `agy login --status`).
- Identifies itself honestly (`clientInfo {name: "broski", version: <bridge version>}`) and offers no client-side file
  system or terminal, so `agy` enforces its own permissions and sandbox.
- Appends Broski's phone-layout note (`server/phone-writing.ts`, when `phoneWriting` is enabled) via `agy acp`'s own
  advertised `_meta.antigravity.systemPrompt.append`, and, when `bridgeTools.notify` is enabled, gives the session
  `broski_notify` as a stdio MCP server (`server/antigravity-mcp.ts`): the bridge's own binary as a relay
  (`mcp/stdio-relay.ts`) to its loopback HTTPS MCP server. agy's environment stays the bridge's: nothing is added to it.
- Never calls private Google endpoints, never reads or proxies `agy`'s OAuth tokens or keychain, never sends
  `authenticate` or `logout`, and never auto-answers an interaction.
- Automated live, recording, and conformance suites (§16) run in an isolated temp profile on the user's own signed-in
  `agy` binary, never touching real `~/.gemini/antigravity-cli` state.

## Usage

The Usage tab's Antigravity card reads live account quota directly from the official **`agy usage --json`** subcommand
(shipped in `agy 1.5.22`, implemented in `usage/antigravity-usage.ts`), with no manual `statusLine` setup required.

- `agy usage --json` returns both model groups (`Gemini Models` and `Claude and GPT models`) with their five-hour and
  weekly buckets (`remaining_fraction`, `reset_time`, `disabled`). Broski orders Gemini before Claude and GPT, five-hour
  before weekly, omits unused epoch reset timestamps (`1970-01-01T00:00:00Z`), and omits disabled or credit-only rows.
  agy 1.5.28 leaves `remaining_amount` and `remaining_fraction` out of a bucket whose remaining quota it does not know
  (docs: 1.5.28, where an earlier agy reported none left); such a bucket shows no window, and its siblings do.
  Informational groups without metered buckets (such as shared-pool Workspace plans, docs: 1.5.30) parse cleanly and
  contribute no windows.
- Because `agy usage` initializes MCP servers and plugins on startup (upstream `#2169`, still open; about 7.1 s measured
  on 1.5.30), Broski runs it with a 30 s timeout, ends it with everything it started at that timeout (it leads a
  process group of its own, `usage/system.ts`), and caches successful readings for 5 minutes (`AGY_USAGE_KEEP_MS`). It
  is sampled only for a person who uses Antigravity, having chosen it (`agents.antigravity`, §3) or opened it through
  the bridge, and when `agy` is installed.
- The plan's tier name (`Google AI Ultra`, etc.) comes from `_meta.antigravity.tier.name` on a probe's `session/new` or
  the live front's `session/new` and `session/load`.

## Run it, and check again after an agy update

```bash
cd packages/bridge
bun test src/__tests__/antigravity     # CI: starts no agy, replays agy's recorded frames; the suites below skip
BROSKI_TEST_AGY=1 bun test src/__tests__/antigravity/live/live.test.ts
BROSKI_TEST_AGY=1 BROSKI_TEST_AGY_TERMINAL=1 bun test src/__tests__/antigravity/live/live.test.ts
BROSKI_TEST_AGY=1 bun test src/__tests__/antigravity/conformance/conformance.test.ts
BROSKI_AGY_RECORD=1 bun test src/__tests__/antigravity/record/record_frames.test.ts
```

The last four run the real `agy` (`BROSKI_TEST_AGY_CLI` names another, else `PATH`'s) on your own signed-in account in
an isolated temp profile (so your real `~/.gemini/antigravity-cli` history, settings, logs and presence locks stay
untouched). Each prompt is taken from one budget per process, `BROSKI_AGY_PROMPT_BUDGET` (default 50): the live file
sends 23 prompts (25 with the terminal clash), the conformance run 40, the recorder 17. So run one file per
`bun test`; a second process is refused while one runs (§16).

After an `agy` update:

1. Run the recorder. It writes each scenario's frames, both ways and timed, scrubbed and checked by
   `scripts/check-personal-info.sh --files`, to `src/__tests__/antigravity/fixtures/frames/<scenario>.json`, each
   naming the `agy` it was recorded on. Read the diff of `fixtures/frames/`: it is what agy now does differently. A
   fixture is agy's own frames: never edit one by hand, record it again.
2. Run `bun test src/__tests__/antigravity/replay`, which replays the new frames through the backend as CI does (§15). A
   failure there is a change of agy's the adapter has to follow; fix the adapter, never the fixture.
3. Run the live file (with `BROSKI_TEST_AGY_TERMINAL=1` when tmux is installed) and the conformance run.
4. Update §1 and the version above to what they showed.

What agy asks before a tool is its permission policy's to say (§1), and the live and conformance tests never read or
write it. The live test profile has no policy of its own, so on agy 1.5.30 it asks before commands and auto-allows
workspace file writes (`write_file`, `edit_file`); the recorder adds `permissions.ask: ["write_file(*)"]` to its own
isolated temp profile so `tool-edit-diff.json` captures agy's edit permission diff previews. On an agy whose policy
approves every command and write, no permission reaches the bridge, so expect:

- the live file to pass, its tool turn logging for each tool `agy's own permission policy approved it, no
  session/request_permission on the wire`, which it checks on the wire;
- the conformance run to fail one rule, "every declared interaction kind is answered, checked and cancelled
  correctly", at `tool_permission`, saying agy's own permission policy approved the command; on an agy that asks
  before a command, that rule runs;
- the recorder to write `permission-allow-unasked`, `permission-deny-unasked` and `tool-edit-diff-unasked` in place of
  the fixtures of the asks.

Conversations the tests make stay in the test profile, which goes with the test's temp folder: none reaches the user's
`agy` history.

## Layout

```
backends/antigravity/
  factory.ts          antigravityBackendFactory(options) → BackendFactory
  backend.ts          the AgentBackend: reads as short jobs, live sessions on the front, hosted rows over listed ones,
                      a hosted session's history from its host
  traits.ts           ANTIGRAVITY_META ("Antigravity", #1A73E8, iconHint antigravity) and ANTIGRAVITY_TRAITS (§13)
  cli-ops.ts          `agy conversations clean --yes <id>` for session deletion and empty probe DB cleanup
  login-status.ts     `agy login --status` (1.5.28+), the doctor's sign-in read, its process group ended at 10 s
  install.ts          AgyInstall (the agy found, its environment, the void folder and agy's app data folder, phoneWriting note)
  status.ts           status(): installed, version, and the sign-in the last probe saw; never throws
  agy-process.ts      one `agy acp` started in the void folder, as the front and the short jobs both start it
  jobs.ts             ShortJobs: one plain `agy acp` at a time for reads, kept 20 s after its last job
  handoff.ts          a session let go to a terminal `agy --conversation <id>`, in the folder agy runs it in (§10)
  acp/                the ACP v1 client; nothing in it is agy's
    connection.ts     one agent process: `initialize`, the client's capabilities, an exit ends every request, stop
    rpc.ts            JSON-RPC 2.0 both ways: ids, deadlines (taken back with `$/cancel_request`, a late answer kept
                      for the request that wants it), a route per session, agent requests, `$/cancel_request`
    inbound.ts        one record read as a response, request, notification or fault
    frames.ts         zod readers of the payloads the adapter uses
  catalog/
    catalogs.ts       models and modes per agy binary, commands per folder, each kept an hour; the last sign-in seen
    probe.ts          a session opened and closed to read its config options, each model's levels and the commands
    models.ts         the model option as ModelSummary: each model's thinking levels, context window, the default
    modes.ts          the mode option as one ModeAxis, `mode`
    commands.ts       available commands as CommandSummary
    config-options.ts the select option of a category
  store/
    sessions.ts       one `session/list` on a short job, kept 15 s: list, get, find, locate
    list.ts           rows decoded and realpathed, the void rule, and the bridge's own filter, order and pages
    disk.ts           what agy wrote on disk that its listing leaves out: a conversation's last write, the folder its
                      prompts were typed in (`history.jsonl`)
    step-log.ts       agy's own step log of a conversation as transcript items, for one whose replay holds nothing
    made.ts           the sessions this bridge made (`origin: broski`), journaled across restarts: folder, settings,
                      time, and the person's first prompt until agy stores the session
    transcript.ts     readTranscript: a hosted session's from its host, any other from a short job's `session/load`
                      replay kept per `updatedAt`, a closed host's history over a replay that lags it; paged by position
    transcript-items.ts  a `session/load` replay's updates as transcript items, for the short job and the front alike
  mapping/
    tools.ts          an agy tool call (its `tool_call` with each update laid over it) as the contract's row and result
  live/
    hosts.ts          AgyHosts: hosted sessions by id on one front; open new and existing, watch-only, a chat agy
                      lost made again in its place
    room.ts           HostRoom: hosted sessions map, eviction against the cap, unviewed grace closes, handover tracking
    front.ts          the live front, `agy acp --process-per-session` (with idle binary-update recycling)
    front-open.ts     `session/new` and `session/load` on the front: the sign-in they show, a session agy opens late
                      closed again
    mutations.ts      native `session/fork` (on the front for a hosted session) and `agy conversations clean --yes`
                      deletion
    session-params.ts the stdio MCP server entry, `_meta.antigravity.systemPrompt.append`, startup settings, front retry
    cap.ts            the bound on hosted sessions and which idle one to close
    host.ts           AgyHost: one hosted session, its worker, its presence lock, its history, its live state
    host-settings.ts  a hosted session's config options as agy reported them, a choice as `set_config_option`
    history.ts        a hosted session's history: what its load replayed, then each item its events finished
    load.ts           `session/load`, on the front or a short job: the replay's history, its facts and asks for a host
    unviewed.ts       a session no view has: closed once idle after a grace, its lock let go for a terminal
    host-row.ts       a hosted session's list row, announced as `session_updated`
    view.ts           AgyView, a hosted session's OpenSession; loads an ended host again on the next action, and follows
                      a chat agy lost to the one made in its place
    turns.ts          one `session/prompt` in flight: a run, or the phone's compaction
    updates.ts        a run's stream: blocks and tool events
    settings.ts       model, thinking level and mode read from config options, and the choice of one
    usage.ts          the context fill and the latest turn's cache window
    outcomes.ts       stop reasons and errors as run and compaction outcomes; worker loss
    asks.ts           permissions and questions on the kit's ask desk, ended only by the person or by agy
    permissions.ts    `session/request_permission` ↔ `tool_permission`
    questions.ts      `elicitation/create` ↔ `questions`
    phone-prompts.ts  the phone's prompts: images for readAttachment, `clientRequestId` and images back on a replay
    lock.ts           agy's presence locks: take, test, release, watch
    watch.ts          a session a terminal `agy` holds: watch-only, promoted by the kit's promotable view

src/server/
  antigravity-cli-path.ts  which `agy` the bridge runs, through `cli-path.ts` (shared with Pi)
  antigravity-mcp.ts       `broski_notify` as a stdio MCP server: the bridge binary run as `__mcp-relay`, its endpoint,
                           token and certificate in the server's `env`
  contract-backends.ts     the factory's options in production
  json-lines-journal.ts    the journal the backend's `journal` opens: `~/.broski/antigravity/<name>.jsonl`
src/mcp/stdio-relay.ts      the relay: stdin lines POSTed to `/mcp` with the session's token, trusting only the
                            listener's certificate; the answers, JSON or an event stream's, a line each on stdout
src/usage/antigravity-usage.ts  official `agy usage --json` plan usage reader
src/platform/file-lock.ts  the FileLock port: `flock(2)` from libSystem through `bun:ffi`
src/doctor/checks/antigravity.ts  the doctor's check: path, version, sign-in (`agy login --status`, else a probe)
```

From `adapter-kit/` it uses the JSONL splitter, the stdio child and its stop ladder, the CLI version reader, the ask
desk, phone text, bounded JSON, unified diffs, page cursors, the image cache and reads, the live state, rejections,
the `FileLock` and `ImageFitter` ports, the clock, and the promotable view. The phone apps draw Antigravity from its descriptor
like any backend; its mark is iOS `AgentBrand`/`AgentMark` and Android `AgentMark`/`Agent`.

## What is agy's own, and what Broski stands in for

A record of where the adapter rests on what agy and ACP offer, and where it does something itself because agy 1.5.30
does not offer it yet (each stand-in below checked again on 1.5.30). Each stand-in
names what agy would have to ship for it to go; when agy ships it, the stand-in is removed, not kept beside it.

**Official: used as agy and ACP offer them.**

| What | Where agy or ACP offers it |
|---|---|
| `agy acp`, `agy acp --process-per-session` | agy's ACP guide (flags) |
| `initialize`, `session/new`, `session/load`, `session/list`, `session/close`, `session/fork`, `session/prompt`, `session/cancel`, `session/set_config_option` | ACP v1; each as agy advertises it in `initialize` |
| `session/request_permission`, `elicitation/create` (forms), `$/cancel_request` | ACP v1 |
| Every `session/update` kind the adapter reads | ACP v1 |
| A text or thinking block's message id: agy's step-keyed `messageId` on `agent_message_chunk` and `agent_thought_chunk`, live and replayed (§6, §8) | ACP v1 `ContentChunk.messageId`; agy 1.5.28 |
| Steering: a second `session/prompt` mid-turn | agy's ACP guide, "Steering"; agy 1.5.0 |
| `broski_notify` as a stdio MCP server | ACP v1 ("All Agents MUST support the stdio transport") |
| `broski_notify` loaded eagerly, not behind agy's `call_mcp_tool`, by `_meta: {"antigravity/alwaysLoad": true}` on it in `tools/list` (`mcp/tools.ts`, §7) | agy's changelog: 1.3.3 (the marker), 1.5.26 (a client's MCP tools load lazily without it) |
| The phone-writing note as `_meta.antigravity.systemPrompt.append` | advertised by agy in `initialize` |
| The plan's name, `_meta.antigravity.tier` | agy's `session/new` and `session/load` answers |
| `agy usage --json`, `agy conversations clean --yes <id>`, `agy --version` | agy's own subcommands |
| The doctor's sign-in from `agy login --status` (§3) | agy's own subcommand, 1.5.28 |

**Broski's stand-ins, until agy ships the real thing.**

| Stand-in | Why, and what replaces it |
|---|---|
| A run agy starts itself (a daemon's end) is over 2 s after agy's step closes with nothing more, or after 2 min of nothing (`live/wake.ts`, §8) | agy sends no end of a turn it starts with no prompt. Replaced by an end signal for such turns. |
| A daemon is told by its `rawInput.IsDaemon` (`mapping/tools.ts`, §8) | `IsDaemon` is an argument of agy's own tool, not an ACP field. Replaced by a documented field. |
| Three of agy's errors are told by their English words: a lost worker (`-32603` "… process serving this session exited unexpectedly"), a prompt refused while an ask waits ("the running prompt is waiting for a permission or question answer"), and `agy conversations clean`'s `conversation "<id>" not found` (§11, §8, §13) | Each shares its code with other errors, or has none. Replaced by codes of their own. |
| A steer while agy's ask waits is held by the bridge and sent once the ask is answered (§8) | agy refuses a prompt then. Replaced by agy taking the steer itself. |
| A terminal `agy` is found by agy's presence lock file, which the bridge also takes, looked at every 3 s; such a session is watch-only (§10) | ACP has no way to say a conversation is open elsewhere, nor a feed of a terminal's turn, and agy's banner does not keep a terminal out. Replaced by a session status or lock agy enforces, and a live feed. |
| Models, modes and commands are read by opening a session, selecting each model in turn, closing it, then deleting its empty conversation with `agy conversations clean` (§4) | ACP offers config options and commands only on a session, and agy writes an empty conversation for it. Replaced by reading them without a session. |
| A model's context window in the catalog is the size agy reported while that model's selection waited (§4) | No config option carries it. Replaced by a context size on the model option. |
| `session/list` is filtered by folder, its paths percent-decoded and realpathed, a void-folder `cwd` read as none (§5) | agy ignores `cwd` and writes paths several ways. Replaced by `session/list` honouring `cwd` with one spelling of a path. |
| The bridge journals the sessions it made, with their first prompt as a title until agy stores them, and makes a lost first chat again in its place (§5, §7) | agy keeps no record of the client that made a session, and does not store one before its first turn is done. Replaced by agy storing a session as it is made. |
| Replayed history has positional item ids (its blocks keep agy's `messageId`, 1.5.28+), the session's time on every item, images from the bridge's own cache, and a hosted chat's history from its host rather than a second `agy` (§6, §9) | `session/load` replays no item ids, times or images, and a second process's replay can lack the latest turn. Replaced by item ids, times and images in the replay, and one consistent store. |
| A listed row's time is the later of agy's and the last write of the conversation's `.db` or `.pb`, and a row agy lists in its own folder takes the folder its last prompt was typed in, from agy's `history.jsonl` (`store/disk.ts`, read-only, §5) | `session/list` reads agy's summaries, which agy can leave unfilled (Go's zero time, no workspace) or let lag the conversation's writes (§1). Replaced by a listing that dates and places every conversation. |
| A replay that holds nothing gives way to agy's own step log, `brain/<id>/.system_generated/logs/transcript_full.jsonl` (`store/step-log.ts`, read-only, §6) | `session/load` replays nothing of a conversation agy keeps in a `.pb` (§1). Replaced by `session/load` replaying every conversation. |
| Delete is `agy conversations clean --yes <id>`; there is no rename, and fork is of the whole conversation only (§13, §14) | agy offers no `session/delete`, `session/rename` or session cursors. Replaced by those methods. |
| `status()` reads the sign-in from the answers agy gives anyway (`tier`, `-32000`); the doctor opens a session for it only on an agy before 1.5.28, which has no `agy login --status` (§3) | ACP v1 has no method to ask it, and agy offers `auth: {logout}` alone (`auth/status` is `-32601`, §1). Replaced by an ACP method to ask it. |
| `agy usage --json` runs with a 30 s timeout, its process group ended at it, and is kept 5 min (Usage) | It starts the user's MCP servers each run (`#2169`). Replaced by a usage read that starts none. |

**Removed, as agy no longer needs them or never did:** the trust store an `SSL_CERT_FILE` replaced for `broski_notify`
over HTTP (now stdio); the hold on the first prompt after a load (agy 1.5.24 answers it, §1); stopping a turn to
send a steer (agy steers); a dismissed question sent as `decline` (ACP's dismissal is `cancel`); the broad English
`/not found/i` fallback on `session/load` and `session/fork` (agy guarantees `-32002`, verified on 1.5.30).

## 1. agy facts the code relies on

Each fact says where it was seen: **rec** in the recordings (`fixtures/frames/`, the fixture named, each naming the
`agy` it was recorded on), **run** in a run (named; on 1.5.24 unless it names another `agy`), **live** held by a
live-suite test (§16), **docs** agy's own guide or `agy changelog` (the version named), and **older** carried from an
earlier `agy` and not seen again since.

**Process** (`jobs.ts`, `live/front.ts`, `live/cap.ts`)

- `agy acp --process-per-session` is a front of about 128 MB and one worker of about 190 MB per session (older). The
  front can spawn helper children besides session workers, so the live tests identify a session's worker as the child
  that joined the front while it opened that session (live).
- Killing a worker leaves the other sessions working. A request of its session in flight as it exits (a
  `session/prompt` held on a question, say) is answered within milliseconds `-32603` "The Antigravity process serving
  this session exited unexpectedly", and every later one `-32002 Session not found` (live).
- `session/close` ends that session's worker. A dead front takes every worker with it (live).
- stdin's end or SIGTERM exits cleanly in about 300 ms, workers included (older).
- A cold `agy acp` answers its first `session/new` 2.5 to 9 s after it starts (rec: every first `session/new`, 2.5 to
  3.3 s in the 1.5.30 recordings; 3.1 to 3.5 s in 1.5.30 probes); later ones take milliseconds (older).

**Handshake** (`acp/connection.ts`)

- ACP v1 only (rec; run: 1.5.30, `protocolVersion: 1`, even when offered `protocolVersion: 2`). ACP v2 (Preview,
  published November 20, 2026) is tracked upstream in `antigravity-cli#2400` (still open); once agy ships ACP v2, its
  non-blocking prompt lifecycle (`state_update` with `idle`/`error` and `background` lists) and `subagent_update`
  child sessions will let Broski retire the daemon-wake silence timers, `rawInput.IsDaemon`, and held-steer stand-ins
  and expose child subagents natively.
- `initialize` is the same from plain `agy acp` and from the front (run: 1.5.30, both modes;
  `agentInfo {name: "Antigravity ACP Server", version: "1.5.30"}`). It offers `loadSession`;
  `sessionCapabilities` `{resume, close, load, list, additionalDirectories, fork}`, with no `delete`, no `title` and no
  fork cursors; `promptCapabilities {image, audio, embeddedContext}` (audio, and embedded video and PDF resources, since
  1.5.27; docs: 1.5.27); `mcpCapabilities {http: true}`; and `auth {logout}`, with no `status`. On 1.5.24 only the
  front offered `mcpCapabilities {http: true}` (rec: 15 of the 15 front `initialize` answers; plain `agy acp` none);
  1.5.26 brought HTTP MCP servers to plain `agy acp` (docs: 1.5.26). The adapter reads `loadSession`,
  `sessionCapabilities.list`, `sessionCapabilities.close`, `sessionCapabilities.fork` and
  `_meta.antigravity.systemPrompt.append`.
- What agy does not offer it does not answer: `auth/status`, `session/delete`, `session/set_title` and `session/rename`
  are each `-32601 Method not found` (run: 1.5.30). `session/load` and `session/fork` on a missing session id return
  `-32002` `Session not found: <id>` (run: 1.5.30; docs: ACP guide, Sessions).
- Broski gives `broski_notify` as a stdio server, which ACP requires every agent to take (protocol/v1/session-setup,
  "MCP servers"), not as an HTTP one (§7). A front started the relay, initialized it, listed its tools and called
  `broski_notify`, which agy names `mcp_broski_broski_notify` (run: one `session/new` and one prompt on 2026-12-04, the
  MCP methods `server/discover`, `initialize`, `notifications/initialized`, `tools/list`,
  `notifications/roots/list_changed` and `tools/call` reaching the bridge).
- Since 1.5.26 agy loads the tools of a client's MCP servers lazily, behind its own `call_mcp_tool`, unless the client
  opts in: per tool by `_meta: {"antigravity/alwaysLoad": true}` in `tools/list` (docs: 1.3.3, 1.5.26), per server by
  `_meta.antigravity.eagerMcpServers`, or for all by `_meta.antigravity.forceAllToolsEager` (docs: 1.5.26). One prompt
  each to a stdio server of the test's own showed a plain tool lazy (`plain_srv/plain_tool`), a tool carrying the
  marker eager (`mcp_meta_srv_meta_tool`), and a tool of a server named in `eagerMcpServers` eager
  (`mcp_eager_srv_eager_tool`) (run: 1.5.27). 1.5.26 also stopped agy saving a client MCP server's environment into
  conversations and forks, and renames a client server whose name collides with one of the user's own (docs: 1.5.26).
- `initialize` offers `_meta.antigravity.autoReview: true` (rec; docs: 1.5.25) and `_meta.antigravity.turnUsage: true`
  (rec; run: 1.5.30), neither of which the adapter reads. On 1.5.30, each post-step `usage_update` also carries
  `_meta.antigravity.turnUsage` with cumulative per-prompt token counts (`inputTokens`, `outputTokens`,
  `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`, `totalTokens`; rec); the adapter still reads the cache
  window from `session/prompt`'s `usage` at turn end.
- `initialize` offers `_meta.antigravity.systemPrompt: {append: true}` (rec), and `session/new` takes
  `_meta.antigravity.systemPrompt.append` (run, the same run); the adapter sends Broski's phone-layout note
  (`server/phone-writing.ts`) when `phoneWriting` is enabled. agy offers no standard `sessionCapabilities.systemPrompt`,
  which ACP forbids sending unoffered.

**Sign-in and plan** (`catalog/catalogs.ts`)

- `agy acp` works signed in from a launchd job in the user's `Aqua` session (older).
- `session/new` and `session/load` answer `_meta.antigravity.tier`, the plan of the account signed in (rec: every
  front `session/new` and `session/load`; the plan's name in the run above).
- `session/set_config_option` changes the session alone: choosing a model does not write agy's `settings.json`
  (older).
- agy keeps its sign-in in the macOS Keychain and, once a Keychain write has failed, in a file under its own
  `--gemini-dir` (`#1959`); a profile that is not the user's answers `session/new` `-32000 Authentication required`
  while the Keychain holds no sign-in (run, 2026-12-04, with agy logging "Silent sign-in failed").
- `agy login --status` reports the sign-in with no session (docs: 1.5.28, "exiting `0` when signed in or `1`
  otherwise"). Signed in it exits 0 and prints the account on stdout, which the bridge never reads; signed out it exits
  1 with `Error: not signed in; run 'agy login' to sign in` on stderr. It took about 0.3 to 0.6 s signed in and 0.07 to
  0.1 s signed out, opened no ACP session and wrote no file (run: 1.5.28, 1.5.30, signed out in an isolated `HOME`). An
  `agy` before 1.5.28 has no `login`: it refuses a stray argument with `Error: unexpected argument "<word>".` and exit 2
  (docs: 1.1.18; run: 1.5.28 with a word that is no subcommand, which wrote nothing).

**Turns** (`live/turns.ts`)

- `session/prompt` resolves at the turn's end with `{stopReason, usage}`; `usage` holds that turn's `inputTokens`,
  `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens` and `totalTokens`. `totalTokens` is input,
  output and cached reads added up, the thoughts counted inside the output (rec: all 16 recorded answers that carry
  usage, e.g. `thinking`: 9,671 + 1,475 = 11,146, 1,468 of the output thoughts). Each is the turn's own: its `totalTokens` is the
  `used` of the turn's last `usage_update` (rec: `plain-turn`, `thinking`, `compact`).
- Thinking streams at any level: agy's default model in the recordings, `gemini-4-neon`, streamed a thinking block at
  `low` in `question-dismiss`, none at `low` in `plain-turn`, and one at `xhigh` in `thinking` (rec).
- agy 1.5.28 puts its step's id on every `agent_message_chunk` and `agent_thought_chunk` as ACP v1's
  `ContentChunk.messageId` (`step-1`, `step-3`, …), live and in a `session/load` replay (rec: `thinking`, `steer`,
  `load-replay`, …; docs: 1.5.28, which brought it for a per-turn `session/fork` that takes the id under another
  client's vendor `_meta` key, §14). An earlier agy sends none (older).
- A second `session/prompt` while a turn runs steers that turn, as agy's guide puts it (docs: "Steering", and the 1.5.0
  changelog). agy answers the first prompt `end_turn` within milliseconds (10 ms in a run), with the turn's usage so far
  or none, and streams on into the second prompt's turn: the answer it was writing goes on, a command it was running
  (`sleep 10`) keeps running and completes there, and the second prompt's answer ends the turn (run: 2026-12-04, a
  steer while numbers streamed and one while `sleep 10` ran; rec: `steer`). While a permission or a question waits, agy
  refuses the second prompt at once, `-32603` "Can't add this prompt to session …: the running prompt is waiting for a
  permission or question answer; answer it or send session/cancel, then send this prompt again" (run, the same day;
  rec: `steer-during-ask`, where the bridge holds the steer instead, §8).
- After `session/cancel` agy answers the open asks' tool calls `failed` and the prompt `cancelled` within
  milliseconds (rec: `cancel-with-pending-ask`); up to 5 buffered chunks have arrived between the two (older).
- `/compact` sent as a prompt compacts and keeps the conversation's memory (rec: `compact`). `/plan` writes a plan file
  and ends the turn: no approval is asked (older).
- A background task, a subagent or a timer keeps the prompt open until it finishes, its output in that prompt's turn:
  a command run "in the background" (`sleep 12 && echo woke`) and a one-time `/schedule` 30 s out each ended the turn
  only once done, and nothing reached the client after the turn's answer in the 40 s and 90 s watched (run: 2026-12-04;
  docs: 1.5.15, "the turn now stays open across background wake-ups until that work finishes").
  A daemon is the one exception: a command agy starts as one (`run_command` with `IsDaemon: true`, "the way you would
  start a dev server") is still `in_progress` when agy answers the turn `end_turn`. When it ends, agy sends that call's
  `tool_call_update` `completed`, then a model step of its own answering it ("The daemon process … exited after 20s"),
  closed by a `usage_update`, and no answer, there being no prompt (run: 2026-12-04, `sleep 20 && echo
  server-exited`, its end 13 s after the turn's; rec: `daemon-wake`). Closing or cancelling a session stops its
  background tasks (docs: 1.5.10).

**Tools** (`mapping/tools.ts`, `live/updates.ts`)

- Every `tool_call_update` repeats the call whole: its `name`, `kind`, `title`, `rawInput` and `locations` (rec).
- A `run_command` that ran ends `completed` with `rawOutput: {output, exit_code}`; `output`, also its text content,
  is agy's `Command exited with code N.` line, then the command's output, or "No output from the command." (rec:
  `permission-allow`). A command whose permission was refused ends `failed`, with agy's refusal as its `rawOutput` and
  content (rec: `permission-deny`).
- `write_file` (`{Path, Content}`) and `edit_file` (`{Path, Target, Replacement}`) name their file in `locations` and,
  once done, in `diff` content. agy titles them by the path from its own folder (`File ../../…/notes.txt`), which is
  the void one (rec: `tool-edit-diff`).
- `ask_question` is a tool call of kind `other` around its `elicitation/create`; when the turn is stopped with the
  question waiting it ends `completed` (rec: `cancel-with-pending-ask`) or, in an earlier recording on the same agy,
  `failed`: the row shows whichever agy sends.

**Asks** (`live/permissions.ts`, `live/questions.ts`)

- agy asks what the user's own agy permission policy says to ask, and the bridge never reads, writes or overrides that
  policy. agy 1.5.30 fixed `agy acp` honoring saved `permissions` rules (`allow`, `deny`, `ask`) in `settings.json`
  (docs: 1.5.30; run: 1.5.30). Where it approves a tool, agy runs it with no `session/request_permission`, so no ask
  reaches the phone: on a policy that approves every command, a `touch` in `default` mode ran unasked (older). With no
  `settings.json`, agy 1.5.30's `default` mode asks before `run_command` and auto-allows `write_file`/`edit_file` inside
  the workspace (live, run: 1.5.30; matching the CLI permissions docs); setting `permissions.ask: ["write_file(*)"]` in
  `settings.json` makes `write_file` and `edit_file` ask with diff previews (rec: `tool-edit-diff`).
- In agy's `auto` and `accept-edits` modes, `tool_call` notifications and `session/request_permission` requests carry
  `_meta.antigravity.autoReview`, telling a call agy approved itself from one it escalated, with what escalated it
  (docs: 1.5.25). The adapter reads none of it: what reaches the phone is the request, whatever its `autoReview`.
- `session/request_permission` offers `allow_once` and `reject_once` alone. An edit's request carries
  `content: [{type: "diff", path, oldText?, newText}]`; a new file has no `oldText` (rec: `tool-edit-diff`), and
  `write_file` over a file that exists carries the old text (run: 2026-12-04, its `tool_call_update` `diff` with
  `oldText`), so it reads as `modified`.
- agy asks for no read inside the session's folder (older).
- No recording holds a `$/cancel_request` of agy's: on a stop the bridge answers every open ask itself, a permission
  `cancelled` and a question `cancel`, as ACP's prompt-turn cancellation requires (rec: `cancel-with-pending-ask`).
  agy tolerates a late answer (older).
- `ask_question` asks with a form `elicitation/create`: each `qN` is `{type: "string", oneOf: [{const, title}]}` or
  `{type: "array", items: {anyOf: [{const, title}]}}`, with an optional `qN_other` string. Accept takes
  `{action: "accept", content: {qN}}`; `cancel` (rec: `question-dismiss`) and `decline` (run: 2026-12-04) each let the
  turn go on, `ask_question` ending `completed`. Labels may carry "(Recommended)".
- No other form, choice, confirm or text dialog was seen (rec).

**Listing and history** (`store/list.ts`, `store/transcript-items.ts`)

- `session/list` returns its sessions at once, with no paging, and ignores `cwd` (rec: `listing`). agy 1.5.25 returns
  at most 100 and no `nextCursor`, and ignores a `cursor` it is given (run: 2026-12-06, 100 of the 154 summaries a
  terminal `agy` lists, its log says): the conversations whose summary has no time first, then the rest newest first, so
  the oldest drop out. Nothing ACP or the CLI offers names the rest with their folders.
- A session that stored no `cwd` reports the lister's own folder. Paths come percent-encoded (23 of 59 in one
  listing) or realpathed (`/private/var/…`) (older).
- `session/list` reads agy's summaries (`conversation_summaries.db`), not the conversations. A terminal conversation
  agy keeps in a `.pb` beside its `.db` can have a summary agy never fills in: its title, no workspace, zero steps and
  Go's zero time, listed as the lister's own folder and `updatedAt: "0001-01-01T00:00:00Z"` (run: 2026-12-06, agy
  1.5.25: all three such conversations, one of them unchanged for nine days). The summary of a conversation open in a
  terminal lags its writes (one by 85 seconds). Loading a conversation leaves its files' times alone (run: 2026-12-06).
- agy's own `agy conversations list` dates each conversation by the last write of its files in `conversations/`
  (`MODIFIED`, the `.pb`'s time for such a conversation) and names no folder. agy's prompt history
  (`history.jsonl`) holds one `{display, timestamp, workspace, conversationId}` per prompt typed in a terminal `agy`,
  none for a prompt sent over ACP (run: 2026-12-06).
- `session/new` writes a conversation of about 416 KB under `conversations/` and a folder `brain/<id>/`, and nothing
  under `presence/`; `agy conversations clean --yes <id>` deletes the `.db` and leaves the empty `brain/<id>/` folder
  (run: 1.5.27).
- A session with no prompt yet is not listed. Nor is one whose first turn was cut off before the model had it: a
  new session's first `session/prompt`, in flight as the bridge restarted, was answered `-32603` "The Antigravity
  process serving this session exited unexpectedly" within milliseconds, and the next bridge's `session/list` lacked
  the session (live: the conformance rule "sessions survive a restart").
- `session/load` replays the user's text, the agent's text and the tool calls with their answers before it answers,
  about 3 s cold: no item ids, times, thinking or images (rec: `load-replay`); since 1.5.28 each agent chunk carries its
  step's `messageId`, as live (rec: `load-replay`).
- Loading a session that is already open is accepted, but the replay can lack the latest turn of the worker that
  holds it (older, §6).
- `session/load` of a conversation agy keeps in a `.pb` is accepted and replays nothing (run: 2026-12-06, agy 1.5.25:
  both such conversations tried, one open in a terminal and one idle for nine days, against 758 updates from another
  conversation open in a terminal). agy's own step log of each conversation,
  `brain/<id>/.system_generated/logs/transcript_full.jsonl`, holds it: one
  `{step_index, type, source, status, created_at, content?, thinking?, tool_calls?: [{name, args}], error?}` per step,
  the person's words wrapped in `<USER_REQUEST>` beside agy's metadata, each `GENERIC` result one per call of the
  `PLANNER_RESPONSE` before it, in order, behind `Created At:`/`Completed At:` lines (run: 2026-12-06, 153 of 207
  conversation folders, 27,453 steps; 7,541 of 7,554 answers had exactly one result per call, the rest cut off). The
  step log of a conversation agy does replay makes the same items as its replay (24 messages, 108 thinking blocks, 252
  text blocks, 374 calls).
- After `session/load` an older agy added a server restart notice of its own to the conversation, so the next turn
  took two model steps: the model acknowledged the notice, then answered the prompt (older). agy 1.5.24 streams
  nothing of its own after a load (rec: `compact`; run: 2026-12-04, 20 loads on the front, nothing in the 3 s after
  any of them but the answer to a prompt sent at once).
- On the front, the load's answer is followed at once (the same millisecond) by `available_commands_update`,
  `usage_update` and, for a titled session, `session_info_update` (rec: `compact`).
- A `session/prompt` sent the moment `session/load` answers is answered as any other. An older agy (1.5.18) left 3 of
  10 such prompts unanswered, streaming a step of its own (its restart notice's answer) instead (older), and the bridge
  then held the first prompt after a load for agy to settle. On 1.5.24, 10 prompts sent the moment the front's load
  answered were all answered, in 2.5 to 34 s (the slowest three the model's own latency, agy's model request going out
  at once), and 10 sent 3 s after it in 6 to 10 s from the load; agy's worker logs `Session …: IDLE while 1 of the
  turn's 1 user inputs are still to arrive` before every prompt either way, as it hands the input to the turn (run:
  2026-12-04). So no prompt is held: a held prompt only came 3 s later.
- A worker lost while agy's `ask_question` waited leaves that call `failed` in the replay. The reloaded conversation
  may take the ask up again: on the next prompt ("Reply with exactly: ok") the model asked the same question anew, a
  new `elicitation/create` (live).
- agy re-sends a session's open permission and question prompts as a client attaches to it (docs: 1.5.15), and in
  headless server modes resumes conversations a restart interrupted (docs: 1.5.24; reported by another ACP client on
  1.5.20, where a newly started `agy acp` resumed conversations another process served). 1.5.28 stopped `agy acp`,
  `--process-per-session` workers included, resuming unrelated interrupted conversations in the background on startup,
  which could race a client's own resume (docs: 1.5.28).

**Terminal lock** (`live/lock.ts`)

- A terminal `agy` holds an exclusive `flock` on `~/.gemini/antigravity-cli/presence/<sessionId>.lock` while it has
  the conversation open (older).
- ACP creates no lock file and takes no lock (older; run: 1.5.27, `session/new` wrote nothing under `presence/`).
- Without a lock, ACP and a terminal write to the same conversation, and the terminal never sees ACP's messages
  (older).
- A lock another process takes on that file makes the terminal show its "non-blocking advisory banner" (docs: 1.1.10),
  "Conversation already open … Use /fork" (older): the terminal warns, and can still open the conversation.
- A new terminal conversation takes agy's generated title as it arrives, in a custom `statusLine`, the window title and
  OSC 7501 terminal status; an earlier agy left it untitled until a restart or `/rename` (docs: 1.5.28).

## 2. Processes

- **The live front** (`live/front.ts`): one `agy acp --process-per-session` per backend, started on the first open,
  with the bridge's login-shell environment (`platform/shell-env.ts`) in `~/.broski/antigravity/void`, an empty
  folder the bridge owns (`voidDirOf`). Each hosted session is a worker of its own. When the front exits, every hosted
  session is lost (§11), and the next open or action starts another.
- **Short jobs** (`jobs.ts`): a plain `agy acp` in the void folder for a listing, a catalog probe or a transcript, one
  job at a time in the order asked. The process is kept 20 s after its last job (`LINGER_MS`), so one cold start
  serves the burst of reads a screen makes. A job whose connection failed under it (a deadline, an exit, a frame the
  client cannot read) stops that `agy`, and the next job starts another; an error agy answered keeps it. No job is run
  again. A session a job opens refuses any ask agy raises in it (`-32603`): nobody would see it.
- **The bound** (`live/cap.ts`): at most 8 hosted sessions (`antigravity.maxSessions`, 1–32). An open counts from
  the moment it starts. Room is made by `session/close` of the least recently used session with no run, ask,
  compaction or request in flight, one no phone views before one a phone views; that view keeps what it showed, and
  its next action loads the session again (`resynced`). When every session has work in flight, the open is refused
  `busy`, naming the key.
- **Closing** (`live/unviewed.ts`): a hosted session stays hosted when its view closes, its worker running and its
  presence lock held, for 15 s (`UNVIEWED_GRACE_MS`): a reload costs a `session/load` and agy a new worker. The core
  already keeps a
  session nobody views open a minute before it closes the view (core README, `DEFAULT_IDLE_CLOSE_MS`), so a phone back
  within 75 s of leaving a chat finds it hosted, with no `session/load`, and a terminal can take the chat 75 s after the
  phone left it. Once the grace has passed and the session is idle (no run, ask, compaction or request in flight; one
  that has some is looked at again a grace later), it is closed: `session/close` ends its worker and its lock goes, so a
  terminal `agy -r <id>` opens the conversation without warning that it is already open (§10). A view back within the
  grace cancels it. Room (above) and the bridge's shutdown close a session sooner. The timers only close sessions; they
  open none, send nothing to the model and answer nothing.
- **The stop ladder** (`adapter-kit/stdio-child.ts`): stdin's end, 1.5 s; SIGTERM to the process group, 0.75 s;
  SIGKILL, 0.25 s. Each `agy` leads a process group of its own. `dispose` expires every ask, stops the front and the
  short jobs' `agy`, then lets every lock go once the workers are gone.
- **Deadlines** (`acp/rpc.ts`): `initialize` 30 s, every other request 60 s, `session/prompt` none: a turn waits on a
  human's answers for as long as they take. A request past its deadline is taken back with `$/cancel_request`
  (protocol/v1/cancellation; agy may ignore it). A session the front's `session/new` or `session/load` opens after its
  deadline is closed again (`session/close`), unless the bridge hosts that session by then, so no worker goes on running
  for nobody; a new one's empty conversation is deleted as a probe's is (`live/front-open.ts`). An exit ends every
  request still waiting, with the exit and agy's last stderr (8 KiB kept).
- **Records**: LF-delimited, a CR before the LF dropped, 64 MiB at most (`adapter-kit/jsonl.ts`); a longer one is
  skipped and reported, and a blank line is no record (protocol/v1/transports: messages are delimited by newlines).
  Records about a session that arrive before its route is attached wait for it, 256 deep; an ask dropped from that queue
  is answered `-32603`.

## 3. Install, status and the doctor

`server/antigravity-cli-path.ts` finds `agy`: the config key `antigravity.cliPath` when it names a file, else `agy` on
the login shell's `PATH`. With none, `status()` is `installed: false` with the install fix, and every read is refused
with that reason (`registration.test.ts`).

`status()` (`status.ts`) runs `agy --version` (read again only when the file changes; 10 s timeout) and reports the
sign-in the last catalog probe, or the live front's last `session/new` or `session/load`, saw; it opens no session
itself, so before either `auth` is `unknown`.

- `_meta.antigravity.tier` on a probe's `session/new`, or the front's `session/new` or `session/load`: `signed_in`,
  and the plan's name to the Usage tab.
- ACP's `auth_required` (`-32000`), or another agy error whose message is about signing in ("authentication",
  "unauthorized", "auth"; not "author" or "authority"), from either: `signed_out`, an error issue in agy's words with
  "Run `agy login` (or `agy`) in a terminal to sign in.", and `usable: false`. A catalog read then answers `auth`.
- Any other failure of a probe: a warning, and `usable` stays true, since the probe may have failed for its folder
  alone. Any other failure of the front's says nothing of the sign-in (a session agy does not have, say).

`broski-bridge doctor` (`doctor/checks/antigravity.ts`) reports the path, the version and the sign-in, read first with
`agy login --status` (`login-status.ts`; agy 1.5.28+, about 0.3 to 0.6 s, no session and no file, §1): its exit 0 is
`signed_in` (what it prints of the account is never read), and a failure that says "not signed in" is `signed_out` in
agy's words, with the sign-in fix. Any other answer says nothing of the sign-in: an `agy` before 1.5.28 refusing the
unknown `login`, another failure, one that could not start, or one still running after 10 s, ended then with its
process group. The doctor then reads it as the bridge does, by opening, closing and cleaning
(`agy conversations clean --yes`) one session in the void folder. The doctor runs only when the person runs it, and
`status()` keeps to the answers agy gives anyway (above). The `agents.antigravity` config key and the wizard's agent
step (`wizard/steps/agents.ts`) say which agents the user meant to use: the backend is registered whatever they say.
The Usage tab's background `agy usage --json` (every 15 minutes, each run starting the user's MCP servers) waits for
the key or for agy to have named the person's plan to the bridge, which it does at their first catalog read or session
(`antigravityUsageCli` in `server/contract-backends.ts`): a config written before Antigravity was offered has no choice
of it, and nobody who never uses Antigravity pays for it.

## 4. Catalogs

`catalog/catalogs.ts` reads what agy offers only to answer a read the person asked for, and never on a timer. Models,
their thinking levels and modes are the account's and the `agy` binary's, not a folder's, so they are probed once,
and again when the binary's file stamp changes (an update), when a hosted session sees agy offer other models or
modes (`invalidate`, from `config_option_update` and `set_config_option` answers), or when a read finds them an hour
old (`KEEP_MS`, checked as it reads, with no timer): what agy offers changes otherwise only as the person changes its
config, their plan or a folder's skills, none of which the bridge hears of. Commands are a folder's (its workspace
skills): each folder's are read from the catalog probe when it ran there, else from a commands probe there, and kept
as long (64 folders) under the same binary; a hosted session that agy announces commands to
(`available_commands_update`) replaces its folder's (`announced`). Readers asking while a probe runs share it, and a
failed probe is not kept. Nor is a wait in which agy announced no commands: it read nothing, so it is answered as a
failure ("agy announced no commands within 5 s"), which the phone's core does not keep either, and the next read
probes again; an empty list would have been kept, on the bridge and on the phone, as agy offering none.

- **The catalog probe** (`catalog/probe.ts`), on a short job, in the folder asked (the void folder without one):
  `session/new {cwd, mcpServers: []}`, then `session/set_config_option` of each model in turn to read its own
  `thought_level` option, then the starting model again, then `session/close`; it waits up to 5 s for the commands agy
  announces.
- **The commands probe**: `session/new`, the commands agy announces (up to 5 s), `session/close`.

Neither session is ever prompted, so agy does not list it, and `cleanup` runs `agy conversations clean --yes <id>` so
the empty ~416 KB conversation DB agy creates on disk does not accumulate.

- **Models** (`catalog/models.ts`): agy's model option, its values in agy's order with their names, descriptions and
  groups (`providerName`). `thinking.options` are that model's own levels, empty for a model with none, defaulting to
  the level agy starts it on. `contextWindow` is the `usage_update.size` agy reported while the probe's selection of
  that model waited for agy's answer, and is often absent: agy reports a size only now and then as a model is selected
  (2 of 8 models in one recording, 1 in the next), and a size it reports with no selection waiting, as one after the
  probe's `session/close` was, goes to no model. `isDefault` is
  the option's `currentValue`. A model agy refused to select carries `unavailableReason` and is listed only to
  `includeUnavailable`, after the usable ones.
- **Modes** (`catalog/modes.ts`): agy's mode option as one axis, id `mode`, label "Mode": `default`, `accept-edits`,
  `auto` and `plan` with agy's descriptions, defaulting to its current value.
- **Commands** (`catalog/commands.ts`): `available_commands_update`, by name; a name with whitespace is left out,
  since a command is sent back as the prompt `/<name> <input>`. A hosted session lists the commands agy announced to
  it; another session lists its folder's.

A hosted session that sees the offered models, a selected model's levels or the modes change drops the models and
modes and emits `catalog_invalidated`.

## 5. Sessions and listing

`store/sessions.ts` reads `session/list` on a short job (following `nextCursor`, 100 pages at most, though agy sends
one) and keeps it 15 s; every turn a hosted session ends drops it, and `getSession` lists afresh when the kept listing
lacks the session. `store/list.ts` makes agy's rows the contract's:

1. Each `cwd` percent-decoded, then realpathed (the decoded path when it exists, else the path as written).
2. A row reporting the void folder has no `cwd` of agy's: it takes the folder its last prompt in agy's prompt history
   was typed in (`store/disk.ts`, the history's last 8 MiB, read again when it changes), else has none.
3. A row's `updatedAt` is the later of agy's time (none when it is Go's zero time) and the last write of the
   conversation's `.db` or `.pb`, as `agy conversations list` dates it, so a row agy never summarised, or summarised
   before its latest turn, sorts by when it last changed, and a stored transcript is replayed again once it has.
4. A session the bridge hosts stands by its host's row (`live/host-row.ts`) in place of agy's.
5. The bridge filters by the query's canonical `cwd`, parent ref (for native forks whose parent is recorded in
   `store/made.ts`), and search words, orders by `updatedAt` then id, newest first, and pages by keyset cursor
   (`adapter-kit/cursor.ts`).

A row's title is agy's (`source: "generated"`); `status` is `unknown`, except that a hosted session's row is the
host's: the row it was listed by when the host began (or, while agy has not stored it, the journal's row, titled by
the person's first prompt once they sent it), with its status, model, run start, the title agy gave it while hosted
(which wins), and as `updatedAt` the later of agy's stored time and the end of its last turn (agy's time is its own write,
in whole seconds). The listing, `getSession` (with no listing) and its `session_updated` all show that one row,
so a page, its cursor and the catalog agree on when the session changed.
`origin` is `broski` for a session this bridge made, else `external`: agy keeps no record of the client that made a
session. The bridge keeps its own (`store/made.ts`): 10,000 sessions, each with its folder, its settings and when it
was made, in a journal across restarts (`~/.broski/antigravity/sessions.jsonl`, `0600`, one line per change, opened
through the bridge's `journal` option, `server/json-lines-journal.ts`). A session it made that agy does not list
(agy has not stored it: no prompt yet, or a first turn cut off, §1) is found by `getSession`, `idle`, in its folder
from the journal; once the person has written in it, it is listed too, titled by their first prompt
(`source: "first_prompt"`). The journal keeps that prompt only until a listing names the session; a load that reads
more lines than sessions writes the journal again with one line each, so the person's words leave the disk at the
next start after agy stored them.

## 6. Transcript

`store/transcript.ts` reads a session's history from one of two places, and pages it newest first by position (a
cursor names an item's index and id; one whose item moved is `stale`).

**A session the bridge hosts** reads its host's own history (`live/history.ts`), with no `agy` process. It starts as
what the host's own `session/load` replayed (none for a session agy made with `session/new`), and each event the host
emits writes what it finishes before the sink sees it, through the contract's `finishedItems` and `completedCall`
(`contract/run-items.ts`, the code that builds the `run.items` the phone shows live): the person's message with its
`clientRequestId` and image references, each finished block, each tool call completed with what it learnt while it ran,
each result, each activity. A compaction agy completed is a `compaction` item, and what it wrote is the activity after
it. So the moment `run_finished` reaches the phone, the transcript holds the run as `run.items` built it, the items
the bound dropped from `run.items` included: same kinds, text, results and ids, which is what lets the phone swap the
live rows for the transcript's without a flicker. While a run is on, the history ends before the run's first item. A
read that arrives while the session is being loaded or closed waits for that.

**Why**: a short job's `session/load` of a conversation
the front's worker held, sent the moment a second turn's `run_finished` reached the bridge, replayed the first turn
alone, and the kept replay then served the reads at +1 s and +3 s too. On the phone that reply streamed and then
vanished, and so did every later one, until the person left the chat and came back. A hosted new chat that agy's
listing did not name yet read as empty besides, its journal row having no history. So a hosted session's history never
comes from a second `agy`.

**Any other session** (no host, or a terminal's) reads what agy stored: a short job's `session/load {sessionId, cwd,
mcpServers: []}` in the session's folder (the void folder when agy kept none), every replayed update collected until
the answer (`live/load.ts`, the reader the front's load uses too), then `session/close`. A run of chunks of one kind and
one `messageId` is one item (user message, text, thinking), a block's message id agy's (its step's, 1.5.28+) or, with
none, `message-<n>` by its position; each tool call is a call item and, once ended, a result item
(`mapping/tools.ts`, the same mapper as live). Ids are positions, `<sessionId>:<n>`; every item's time is the session's
`updatedAt`. Replayed updates that do not read are counted in a warning notice after the items. The user messages this
bridge sent get back their `clientRequestId` and their images while kept (§9), paired from the newest by text, here
and in a host's replay. A replay that holds nothing, the short job's or a host's, gives way to agy's own step log of
the conversation (`store/step-log.ts`, its last 32 MiB): agy replays nothing of one it keeps in a `.pb` (§4). Its
items are the person's words, each answer's thinking, text and calls, and each call's end (`mapping/tools.ts` again),
each at its step's time; agy's own messages and checkpoints are left out. The items are kept per session while its
`updatedAt` stays the same, 8 sessions, and dropped when a host of the session ends: its turns are newer. A session agy has not stored has no history but a host's handed
over (below).

**Handing over.** Once the bridge has had agy close a host's worker (`session/close`, §2), the host's last history is
kept, 8 sessions. Whether agy's own reader is current right after that was not measured, so a replay holding fewer of
the person's messages than that history (user messages with text: agy replays no image) is taken to lag: the kept
history is read instead and the replay is not kept, until a replay holds as many, which then replaces it for good. A
host that was lost (its worker or the front exited) hands nothing over: agy may have lost the turn too, and what it
stored is what the conversation goes on from.

**Ids** are `idStability: "positional"`. agy stores no id of an item (its `messageId` names a step, whose thinking and
text blocks share it), so a replay names items by position, and a
hosted run's items keep the live stream's ids; a session hosted again, or read after its host closed, numbers its items
anew. Within one host, every read gives each item the same id, and the ids of a run's items are the ones the phone
showed live.

## 7. Opening a session

- **New** (`live/hosts.ts` `created`, `live/front-open.ts`): on the front, `session/new` with `{cwd, mcpServers}`
  and `_meta.antigravity.systemPrompt.append` (when `phoneWriting` is enabled and advertised). `mcpServers` is the
  stdio entry `{name: "broski", command, args, env}` (ACP's `McpServerStdio`) when `bridgeTools.notify` is enabled
  and the loopback listener is bound, else `[]`: `command` and `args` start the bridge again as `__mcp-relay` (the
  compiled binary, or from source the entry this bridge was started from), and `env` carries the session's MCP URL,
  its bearer token and the listener's certificate (`BROSKI_MCP_URL`, `BROSKI_MCP_TOKEN`, `BROSKI_MCP_CA`), so no
  argument shows the token. The relay trusts that certificate alone for its own connection, and agy's environment
  is the bridge's, untouched: agy is Go, and an `SSL_CERT_FILE` would replace the trust store of every request agy and
  its commands make. So the entry stays stdio though plain `agy acp` takes HTTP MCP servers too since 1.5.26 (§1): an
  HTTP entry would need agy to trust the listener's self-signed certificate. `broski_notify` carries
  `_meta: {"antigravity/alwaysLoad": true}` in the server's `tools/list` (`mcp/tools.ts`, beside
  `anthropic/alwaysLoad`), so agy 1.5.26+ gives the model the tool itself, not behind `call_mcp_tool` (§1). The marker
  is the tool's own, so it needs nothing of the session's `_meta` on `session/new`, `session/load` or a fork, nor the
  server's name, which agy renames when it collides with one of the user's own servers. The token is issued under a
  placeholder id, rebound to the session agy names, and revoked when the host ends (`server/bridge-mcp.ts`). Then the
  session's presence lock is taken (§10); then the phone's model, thinking level and modes, in that order, each a
  `set_config_option` (a model has levels of its own). A refused setting closes the session, deletes its empty
  conversation (`agy conversations clean --yes`, as a probe's) and refuses the open. The snapshot carries agy's model,
  level and mode from its config options. The session is journaled (§5) once its settings are taken, and the person's
  first prompt in it with the settings it is sent under.
- **Existing**, when no terminal holds its lock: the lock, then `session/load` on the front (`live/load.ts`), with the
  same stdio entry under the session's own id. The replay's history is where the host's history starts (§6); its
  `usage_update`, `available_commands_update` and `session_info_update` set the host's context fill, commands and
  title. A permission or question agy raises during the load (it re-sends a session's open asks as a client attaches,
  §1) is kept and raised on the host once it is made, answered only by the person; a load that fails refuses them, as
  a short job does. agy answering that the session does not exist is `not_found`, and the lock file the bridge made for
  it is removed.
- **A chat agy lost** (`live/hosts.ts` `replaced`): when agy answers that a session the bridge made and agy never
  stored does not exist, a new session is made in its folder with its settings, as New is, and takes its place in the
  journal. The view is the new session's, and once `open` has resolved it sends `input_returned` with the person's
  first prompt, for their composer, then `session_replaced` naming the new session (the core's replacement journal
  sends a phone that resumes the old stream there, core README §5). agy is sent `session/new` and the settings only:
  the prompt reaches agy only if the person sends it again. A view whose host ended does the same on its next action,
  after `resynced`.
- **Existing, held by a terminal `agy`**: watch-only (§10).

A session is known when agy lists it (listed afresh when the kept listing lacks it) or this bridge made it; any other
id is `not_found`, as is one with characters other than letters, digits, `_` and `-`, since it names a lock file.

## 8. Runs and events

One run per session (`live/turns.ts`). A `start` prompt while a run or the phone's compaction is on is refused `busy`;
the core's queue sends a queued prompt after `run_finished` (core README §24). A `steer` is agy's own (§1): it joins
the run as another `session/prompt`, its `user_message` shown at a block boundary (the open block closes, and what
agy writes after it is a message of its own), and is answered `steered`; with no run on it starts one. agy's answer to
an earlier prompt of the run does not end it while a later one is in flight; the run ends with the last prompt's
answer. While one of agy's asks waits, agy refuses another prompt, so the steer is held, shown only once it goes, and
sent the moment no ask is open, after the answer that cleared it; one agy refuses that way anyway (an ask that raced
it) is held again. agy ending its turn while a steer is held carries the run on with it. A stop hands every steer still
held back to the person (`input_returned`), unsent; a steer while the turn is being stopped, or during a compaction, is
`busy`. A repeat of an accepted `clientRequestId` answers the first result (1,000 remembered). `PromptInput.command`
is sent as `/<name> <text>`, refused `not_found` when agy announced the session's commands and that is not one; a file
attachment is `unsupported`.

`run_started` (trigger `prompt`) and `user_message` (with its `clientRequestId` and image refs) go out as the prompt
is sent; `run_finished` when agy answers it. Before `run_finished`, every open block closes and every tool still
running ends `aborted`, except a daemon in a turn agy ended itself (§1): it ends `completed`, as it started and runs
on, and the session keeps it as background work until agy reports its end, so no grace or room closes the session
under it (`session/close` would stop it, §1). What agy sends with no prompt running (the daemon's end, and agy's own
step answering it) is a run of trigger `system` (`live/wake.ts`): it starts at agy's first text, thinking or tool call,
takes the asks agy raises in it, and ends `completed` once agy has closed a step (`usage_update`) and shown nothing for
2 s with no tool running and no ask waiting, or after 2 min of nothing while neither does. A prompt while it is on
ends it first, `busy` while one of its asks waits (agy refuses a prompt then); a stop sends `session/cancel` and ends
it `aborted` once agy is quiet.

| agy sends | The phone sees |
|---|---|
| `agent_message_chunk` | a text block: `block_started` (its `messageId` agy's, 1.5.28+), `block_delta`, `block_finished` |
| `agent_thought_chunk` | a thinking block |
| `tool_call`, `tool_call_update` | `tool_started`; `tool_updated` (`input`, `output_replaced`, `file_changes`); `tool_finished` at `completed` or `failed` |
| `usage_update {used, size}` | `usage_updated`: `contextTokens`, `contextWindow`; nothing when the snapshot already holds them |
| the prompt result's `usage` | `usage_updated`: `cache` |
| `session_info_update` | the row's title, announced as `session_updated` |
| `available_commands_update` | the session's commands; `catalog_invalidated` (commands) when the list changed: agy announces them again after every turn |
| `config_option_update`, a `set_config_option` answer | `model_changed`, `mode_changed` when a setting changed; the catalog dropped when what is offered changed. A choice of the value the session already has sends agy nothing and still shows as its event |
| `current_mode_update` | `mode_changed`, and the session's mode option now at that value, so a later choice of the old mode is sent |
| `user_message_chunk` | nothing live (the bridge sent the message itself) |
| `session/request_permission` | `interaction_requested` `tool_permission` (§9) |
| `elicitation/create` | `interaction_requested` `questions` (§9) |
| an update of another kind | nothing |

A block closes when the kind or agy's `messageId` changes, when a tool call starts, when its text would pass the
contract's text bound, and when the run ends. A block's message id is agy's step-keyed `messageId` (1.5.28+, §1), so a
step's thinking and text share it and two steps never make one block; a chunk without one belongs to the open message,
and with none from agy (an earlier agy) the blocks between two tool calls share one message id the bridge makes. A
tool call keeps agy's id, made unique in the session with a `#n` suffix. A call agy first names in a
`tool_call_update` starts there. An update's `content` and `locations` replace the call's whole, as ACP says.

**Tools** (`mapping/tools.ts`). The row's `name` is agy's tool name (else its kind, else `tool`), its `input` agy's
`rawInput`, bounded; all text goes through `adapter-kit/phone-text`.

| agy tool | Row title |
|---|---|
| `run_command` | the first line of `CommandLine` |
| `read_file`, `write_file`, `edit_file` | the file's name: the `diff` path, else the first location, else `Path` |
| `ask_question` | "Question" |
| `invoke_subagent` | "Subagent: `Role`" |
| any other | agy's `title` |

The recordings hold `run_command`, `write_file`, `edit_file` and `ask_question`; `read_file` was seen live, and
`invoke_subagent`'s `Role` was not seen at all. An `input` update goes out only when agy sends other arguments, since
every update repeats them (§1). A call's result is its text content (a command's `rawOutput.output`, with
`rawOutput.exit_code` as its `exitCode`) and `fileChanges` from its `diff` content: no `oldText` is an `added` file,
else `modified`, with a unified diff (`adapter-kit/unified-diff.ts`). A `failed` call's text is its error.

**Outcomes** (`live/outcomes.ts`): `end_turn` completed; `cancelled` aborted; `max_tokens` the `output_tokens` limit;
`max_turn_requests` the `max_turns` limit; `refusal` an error (`content_filter`) with a warning notice that the
prompt and what follows are left out of what the model sees next; any other stop reason an `unknown` error naming
it. A JSON-RPC error is an error in agy's words: `auth` for `-32000`, `backend_unavailable` when the connection
failed, else `unknown`. An error while the person's stop is under way is the stop. Nothing is retried.

**Usage** (`live/usage.ts`): the context fill from the last `usage_update`. The cache window is the latest turn's:
`cachedTokens` its `cachedReadTokens`, `promptTokens` its `inputTokens` when `totalTokens` is input and output alone
(the input already holds the cached reads), else `inputTokens + cachedReadTokens`, which is what agy 1.5.24 gives: its
total is input, output and cached reads, thoughts inside the output (§1). ACP's unstable `Usage` describes
session-cumulative counts, but agy's are the turn's own (§1);
`confidence: "exact"`, no `ttlMs`, so the core's `CacheClock` shows the hit ratio with no countdown. The session totals
(`inputTokens`, `outputTokens`, `cacheReadTokens`, `reasoningTokens`) stay absent: agy gives one turn's counts, and a
sum of the turns this bridge ran would read as the session's whole use while it leaves out every turn run elsewhere.

**Compaction** (`control.compact`): `/compact` plus the instructions, sent as a prompt and shown as
`compaction_started` (trigger `manual`) and `compaction_finished`, not as a run; `tokensBefore` is the context fill
before it. What agy writes meanwhile becomes a `/compact` command `activity`; its thinking and tool calls are not
shown. Refused `busy` while a run is on.

## 9. Asks, stop and images

Both kinds go through the kit's ask desk (`live/asks.ts`). No timer answers either. An ask ends unanswered only when
agy ends it: its tool call ends, its turn ends, agy takes the request back (`$/cancel_request`, answered
`-32800 Request cancelled` as ACP requires), or its process goes, each `withdrawn`; the bridge's shutdown expires it.

**Permissions** (`live/permissions.ts`). Each of agy's options keeps its `optionId` and name; its `kind` gives the
effect and scope (`allow_once`, `allow_always`, `reject_once`, `reject_always`). No option is the default, none stops
the run (a rejection lets agy go on without the tool), `deliberate` is false, the input is not editable and there are
no grants. `reason` is the call's `toolSummary` argument, and the title the call's row title (§8), not agy's, which
names a file by its path from the void folder. Previews: `command` for `run_command`, else `file_changes`
from the request's `diff` content, else `paths` from its locations. The answer is
`{outcome: {outcome: "selected", optionId}}`; a dismissal is `{outcome: {outcome: "cancelled"}}`, which leaves the
tool unrun. A request is read with the call as agy reported it so far, since a request may name only its id.

**Questions** (`live/questions.ts`). A form whose properties are `qN` and `qN_other` alone becomes one question per
`qN`, in number order: a string with `oneOf` choices is one pick, an array with `items.anyOf` several, untitled
`enum` choices are titled by their value, a string with no choices takes the person's words, and `qN_other` allows
the person's own words beside the choices. Labels are agy's titles as written. `required` is the schema's. The answer
is `{action: "accept", content}` with each choice's `const` (an array for several) and the words under `qN_other` or
`qN`; a dismissal, or a cancel that stops the run, is `cancel`, which ACP reads as "dismissed … without choosing"
(protocol/v1/elicitation, "Responses"; agy goes on with its turn, §1). `decline`, "explicitly declined", is sent
only for the "Decline" the person picks on a form the phone cannot show (below).

An `elicitation/create` scoped to a request of the bridge's (`requestId`, ACP's `ElicitationRequestScope`) belongs to
the session that request is about; one scoped to a request about no session, or in a mode the client did not offer
(`initialize` offers forms alone), is answered `-32602`, as ACP answers an unoffered mode.

**What the phone cannot show** still goes to the person, and only the person ends it:

- A permission none of whose options reads: one option, "Refuse", and a body saying refusing is all Broski can send.
  Its answer is `cancelled`.
- A form that is not agy's questions, or whose choices repeat a label: one question carrying agy's message with one
  option, "Decline", and a body saying it can only be declined or cancelled by stopping the turn. Its answer is
  `decline`, or `cancel` when it is dismissed or the turn is stopped.

**Stop** (`control.abort`): `session/cancel`, and every open request answered as a stopped turn's (a permission
`cancelled`, a question `cancel`), its ask withdrawn. A stop again sends `session/cancel` again: a prompt has no
deadline, so only the person ends a wait on an agy that has not taken the stop. A steer still held goes back to the
person (`input_returned`). A request agy sends in the turn after
the stop is answered the same way, raising no ask, and `session/cancel` is sent again: agy has not taken the stop. The
run ends when agy answers its prompts, the chunks it still sends before then included.

**Images** (`live/phone-prompts.ts`): sent as `{type: "image", mimeType, data}` blocks. Since `session/load` replays no
image, the bridge keeps each prompt's images in the kit's image cache as `<sessionId>/<uuid>` (32 images, 32 MiB of
base64, across the backend), for `readAttachment` (fitted by the bridge's `ImageFitter`) and for the transcript's user
messages. The images of a prompt sent elsewhere, or before the bridge started, cannot be shown.

## 10. Presence locks and watch-only

agy's terminal lock is the only file of agy's the adapter writes (`live/lock.ts`); what else of agy's it reads, it reads
read-only (`store/disk.ts`, `store/step-log.ts`, §5, §6). The bridge takes
`presence/<sessionId>.lock` under `$HOME/.gemini/antigravity-cli/` for every session it hosts, through the
`FileLock` port (`platform/file-lock.ts`: `flock(LOCK_EX | LOCK_NB)`, the file made `0600`, the folder `0700`), and
holds it until the host ends: 15 s after the phone's view closed, once the session is idle, or sooner to make room
(§2). The kernel drops it when the bridge exits, however it exits. So a terminal `agy` that opens a session the bridge
hosts, one the phone has open or left less than that ago (75 s after the phone left the chat, counting the core's
minute), warns "Conversation already open … Use /fork". The lock keeps no terminal out: agy calls its banner
"non-blocking advisory" (§1), and a terminal that goes on writes into the conversation the phone holds. Once the bridge
has let the session go the terminal opens it with no warning, as its own, and the phone's view of it is watch-only.

- `flock` refuses a second descriptor of the same process as it refuses another process, so the bridge keeps the
  locks it took and counts those as its own.
- Testing another holder takes the exclusive lock without waiting and lets it go in the same synchronous step:
  nothing is held across an await, and a terminal opening the session can meet it only within those two calls. A
  session with no lock file has had no terminal on it.
- A lock file the bridge made for a session agy turns out not to have is removed.

A session a terminal holds opens **watch-only** (`live/watch.ts`): no `control` and no `answer`, since ACP gives the
bridge no channel to a terminal's turn or its asks. Its snapshot is empty, its history is the transcript's, and it
shows the notice "This conversation is open in a terminal `agy`. Quit it there, or use /fork, to send from the
phone." The view looks at the lock every 3 s. Once the terminal lets go, and the session's folder is there (or agy
kept none), it promotes itself through the kit's promotable view (`adapter-kit/promotable-view.ts`): dormant and
controllable, with `resynced` and `session_replaced`; the phone's first action then loads it hosted. If the terminal
takes the lock again before that, the view goes back to watching; an action that meets the terminal is refused
`busy`. A hosted promoted session has `compact`; its queue's `cancelQueued` is the core's.

`locate` (shared terminals plan §7.1) answers the conversation whose lock a terminal's program holds
(`live/lock-holders.ts`): `/usr/sbin/lsof -Fpgn +d <presence folder>` lists every process with a lock file open, with its
pid and process group, read at most once every 2 s and shared by the questions asked meanwhile (2 s timeout, 256 KiB of
output), so asking about every terminal costs one `lsof`. A holder matches when it is in the terminal's foreground
process group, and never when it is the bridge itself, which holds the lock of every session it hosts. A listing that
failed or ran out of time answers `"unknown"` and is not kept, so the next question lists again. Nothing is opened or
locked for it: `lsof` only lists who has the files open (`locate.test.ts`, a real `flock` held by another process, and
one held by the bridge).

`handoff` (contract README §5 rule 16, core README §27; `handoff.ts`, `AgyHosts.letGo`) stops this bridge hosting a
session so a terminal `agy` can resume it. The offer changes nothing: a session whose presence lock another process
holds, or a hosted one with a turn, an ask or a daemon under way, is `busy`, a missing `agy` `backend_error`, one agy
does not list `not_found`. Its release checks the host again, then closes an idle one at once, without the unviewed
grace (`session/close` ends its worker, then the bridge's presence lock goes), and is refused `busy` when that close
outlives `HANDOFF_RELEASE_MS` (the close goes on, the lock held until it ends) or the lock is then held elsewhere (a
terminal took it). The command is `[<the user's agy>, "--conversation", <id>]` (`agy --help`: `-r`, `--resume` and
`--conversation` resume a conversation by id) in the session's folder: a hosted one's is its host's, which holds the
journal's folder for a session agy lists with none (§5), and any other's is the one agy lists. A session that kept no
folder goes on in the home folder, and with no `HOME` is `not_found` (`handoff.test.ts`: the
turn keeps it, the offer sends nothing and keeps the lock, `session/close` goes out with no clock advanced, a real
`flock` holder takes the lock after, a `session/close` agy leaves unanswered is refused with the lock kept until it
ends, and a session hosted again after a restart goes on in its journal's folder though agy lists it in its own).

## 11. Failures

- **Worker loss**: any request of a session answered `-32603` "… process serving this session exited unexpectedly" or
  `-32002` "Session not found" (§1; matched on code and message in `live/outcomes.ts`, since each code alone covers
  other errors), or met while the front no longer runs, loses its host (`live/host.ts`). Its
  run ends `backend_unavailable` ("the session's agy process stopped: " and agy's words) or its compaction failed,
  its asks are withdrawn, and its lock is let go. The view keeps what it showed; the phone's next action loads the
  session in a new host (`session/load`) and sends `resynced` once, or, for a chat
  agy lost before it stored it, follows the session made in its place (§7).
- **Front exit**: every hosted session is lost the same way; the next action starts a new front.
- **A turn agy fails**: agy's own words, clipped, and never retried (§8).
- **Faults**: a record that is not JSON-RPC, a known update or answer that does not read, an oversized record: each is
  logged to the bridge log with `[antigravity]` (and the session's id), never shown as agy's output; a replay counts
  its own in the transcript (§6). An answer the client cannot read still ends its request, with what was wrong.
  Unknown update kinds pass silently.
- **Not seen directly**: the exact signed-out error, a rate-limit or quota error mid-turn, and a login that expires
  mid-turn. Each reaches the phone as agy's own error text. agy 1.5.28 fails a non-retryable quota error at once,
  where an earlier agy retried it as a passing rate limit (docs: 1.5.28).

## 12. Account safety

Google's rules for third-party ACP clients (above) come first; these are the rest.

| Rule | Where |
|---|---|
| An honest client: `clientInfo {name: "broski", version: <bridge version>}` | `backend.ts` `partsOf`, `acp/connection.ts` `open` |
| Never `authenticate` or `logout`, never `--dangerously-skip-permissions`: the client sends `initialize`, `session/new`, `session/load`, `session/list`, `session/fork`, `session/prompt`, `session/set_config_option`, `session/close`, `session/cancel` and `$/cancel_request`, and starts `agy` only with `acp`, `acp --process-per-session`, `--version`, `usage --json`, `conversations clean --yes` or `login --status` | `acp/connection.ts`, `live/`, `store/`, `catalog/probe.ts`, `cli-ops.ts`, `login-status.ts`, `jobs.ts`, `status.ts`, `usage/antigravity-usage.ts`, `doctor/checks/antigravity.ts` |
| The client offers no file system and no terminal: agy touches every file itself, under its own permissions | `acp/connection.ts` |
| Never write agy's settings, trust list, hooks or plugins: settings are per session, and a probe selects its starting model again | `live/settings.ts`, `catalog/probe.ts` |
| One prompt in flight per session | `live/turns.ts` |
| No retry loops: a failed job, prompt or setting is reported once | `jobs.ts`, `live/outcomes.ts` |
| History through ACP first, with read-only fallbacks only where agy's listing or replay leaves a conversation out: a conversation's last write and the folder of its last prompt in `history.jsonl` (`store/disk.ts`), and the step log of one agy replays nothing of (`store/step-log.ts`); the adapter writes only `presence/*.lock` (and `lsof` lists who holds them) | `store/`, `live/lock.ts`, `live/lock-holders.ts` |
| No automatic answers | `live/asks.ts` |

Outside the backend, the bridge reads Antigravity plan limits exclusively via official `agy usage --json`
(`usage/antigravity-usage.ts`) and reads agy's local conversation SQLite files and brain transcripts only for local
stats (`stats/core/readers/agy-db.ts`, read-only and opened immutable when idle), which send nothing anywhere.

## 13. Capabilities

`ANTIGRAVITY_TRAITS` (`traits.ts`):

- `streamText`, `streamThinking`: `agent_message_chunk`, `agent_thought_chunk`.
- `promptModes: ["start", "steer"]`, `queue: false`: steer is agy's own, a second `session/prompt` that joins the
  running turn (§1, §8); queue is the core's.
- `attachments: ["image"]`: agy takes image blocks, and the bridge keeps the bytes the replay drops (§9).
- `commands`: announced per session, run as prompt text.
- `interactions: ["questions", "tool_permission"]`: the only asks agy makes. Questions come first: agy asks them on any
  permission policy, and the conformance kit holds its runs on the first kind. Forms, choices, confirms and text
  dialogs are not declared.
- `thinking`: each model's own levels. `usage`: the context fill and the cache window.
- `children: false`: a subagent is an `invoke_subagent` tool call with no stream of its own, shown as a tool row.
- `planProposals: false`: `/plan` writes a file and ends the turn.
- `externalLive: false`: ACP has no live feed of a terminal's turn.
- `extensions: []`.

Derived methods: `fork` (whole-session fork via ACP `session/fork`, on the front's connection for a hosted session,
which must be idle, else `busy`, and on a short job for any other, the fork closed where it was made; rejects
mid-conversation `ForkPoint` as `unsupported`) and `delete` (`agy conversations clean --yes <id>`, refusing
terminal-locked or busy sessions; agy's `conversation "<id>" not found` is a conversation already gone). No
`rename` method (`session/rename` and `session/set_title` return `-32601`). Session capabilities: `control` and
`compact` for a hosted session, and `cancelQueued` from the core's queue; none of them, and no `answer`, for a
watch-only one.

## 14. What it does not do

- **ACP v2 (Preview)**: `agy 1.5.30` negotiates ACP v1 only, even when offered `protocolVersion: 2` (§1; upstream
  `antigravity-cli#2400` open). The client refuses any other version until `agy` implements v2.
- **Rename** a session: agy offers no ACP method for renaming (`session/rename` and `session/set_title` return `-32601`).
- **Mid-conversation fork**: ACP forks at a point only by a session cursor the agent advertises with `fork`, and a
  client must not send a `cursorId` without one (rfds/session-fork, "Forking at a cursor"); agy 1.5.30 advertises no
  cursors (§1). Its own per-turn fork takes a message id under another client's vendor `_meta` key, which is no ACP
  field and which neither app asks for. Broski forks whole sessions, `fork(ref, undefined)`, and rejects `ForkPoint` as
  `unsupported`.
- **Children**: subagents are tool rows.
- **Show a terminal's run live**, or answer a terminal's asks: ACP gives no feed of either, and agy has no permission
  hook. Such a session is watch-only until the terminal lets go.
- **Keep a run through a bridge restart**: the front is the bridge's child and ends on its stdin's end, so a running
  turn ends with the bridge; the session reopens from agy's history. A new chat whose first turn the restart cut off
  is one agy never stored: it opens as a new session in its place, the person's words back in their composer (§7).
- **Exact times in a replayed history**: `session/load` replays none, so every item carries the session's `updatedAt`;
  only the items read from agy's step log (§6) carry each step's own time.

## 15. Tests

In CI (`bun test`), no `agy` is started:

- `replay/`: agy's own frames (`fixtures/frames/`, written by the recorder, §16; `recordings.ts`) played back to the
  bridge's JSON-RPC layer in the recorded order (`replay.ts`), every record the code under test sends agy held to the
  one the bridge sent in the recording, ids aside, and none more. Where the recording shows the bridge speaking, the
  phone does what made it speak: the setting, the prompt or compaction, the answer, the stop (`host-rig.ts`, on the
  production `AgyHost`). What the model chose (its words, titles, a tool's arguments, a question's labels, token
  counts) is held to what agy wrote in the recording (`recorded.ts`), never to a copy of it, so a recording made
  again of the same scenarios passes; a question is answered as the recorder answered it (`PICKED`).
  - `acp_frames.test.ts`: the JSONL framing cut anywhere, and every answer, update and request of agy's in every
    fixture read by the bridge's readers, as its kind, with no fault and no list item or named field dropped.
  - `turns.test.ts`: text, thinking and image turns (blocks, with the message ids agy sent when it sent any, settings,
    usage, title, commands; each turn's total held to
    input, output and cached reads, and the cache window to the input and the cached reads), a command's row with its
    output and exit code, a denied command, a written and an edited file with their diffs, a second prompt refused
    `busy` with one `session/prompt` sent, a loaded session's compaction; and every recorded turn (tools, asks and a
    stop among them) in the host's
    history as the run's items showed it live, after what a load replayed, with the compaction's item.
  - `asks.test.ts`: command and file permissions (agy's options, the command, the diffs, the reason), one-pick,
    several-pick and dismissed (`cancel`) questions, each reply sent as agy got it, and a stop with a question pending.
  - `steer.test.ts`: a steer while the answer streamed, one agy got once its question was dismissed, each one run with
    both prompts' messages; a daemon finished `completed` with its turn, then its end and agy's answer as a `system`
    run, the session idle after it.
  - `store.test.ts`: the listing through the bridge's listing job (real folders, filter, order, pages), a session's
    history from its `session/load` replay, `session/close` included, and the sessions the bridge made read back from
    its journal after a restart: one agy never stored listed by its first prompt, and one agy lists kept without it.
  - `catalog.test.ts`: the recorded catalog probe on the bridge's probe, each context size given to the model whose
    selection agy had not answered yet, and one reported as the starting model is selected again given to it.
- `acp_spec.test.ts`, `acp_requests.test.ts` (over `acp-wire.ts`): the JSON-RPC layer on the records ACP's
  documentation shows: a blank line is no record, an elicitation scoped to a request belongs to that request's session
  (or is refused `-32602`, as is an unoffered mode), and a request past its deadline is taken back with
  `$/cancel_request`, its late answer going where the request said.
- `front_sessions.test.ts` (over `backend-rig.ts` and `answering-agy.ts`): a hosted session forked on its front, the
  fork closed there, refused `busy` mid-turn; a mode agy changed itself chosen back; commands announced again unchanged;
  the sign-in and plan from the front's own answers; an ask agy sends during the front's load raised on the host and
  answered by the person; a new session whose setting agy refused closed and its conversation deleted; strict `-32002`
  not-found matching on `session/load` and `session/fork`; and `agy conversations clean` on agy's exact "not found"
  text, run as a real process.
- `lost_chat.test.ts`, `host_lifetime.test.ts`: the production backend with every `agy` it starts answering each
  request with agy's recorded answer to that method, or ACP's documented one where no recording has it
  (`answering-agy.ts`): a real bridge and phone after a restart, a chat agy never stored listed, opened as a new
  session in its place with `input_returned` then `session_replaced` and only `session/new` sent,
  a phone resuming the old stream sent on, and the person's own prompt sent at once; and, on the test's own clock, a
  session whose view closed hosted with its lock held through the grace and found again with no `session/load`, then
  closed with its lock free for another real process (`lock-holder.ts`), one with a turn under way never closed until
  the turn has ended, one whose daemon runs on kept hosted until agy has answered the daemon's end, one closed sooner
  to make room, and no timer left after `dispose`.
- `hosted_transcript.test.ts`: the same answering `agy`, streaming recorded turns, with a short job whose every
  `session/load` replays the first turn alone, as agy's did (§6): each turn of a hosted chat in its transcript the
  moment it finishes, as the phone's reducer showed it live, none of the run read mid-run, paged one item at a time,
  its image read back, and no `session/load` sent; once agy closed the chat, agy's replay read when it holds every
  message of the person's, the host's history when it lacks one.
- `transcript_items.test.ts`: a replay's chunks as items through the bridge's reader of them: agy's step-keyed
  `messageId` kept on each block, two steps' text kept apart, positional message ids without agy's, and an id past the
  contract's bound read as none.
- `live_turns.test.ts`, `live_asks.test.ts` (over `live-rig.ts`), `live_shapes.test.ts`: turns (a step's thinking and
  text one message, the next step's its own), stops and an ask after one, worker loss, stop reasons, compaction, asks
  and the unshowable ones, eviction (an unviewed session first), the cache window, diff previews, and a report or
  choice of what the session already holds, on ACP's documented records, every stream held to the contract's stream
  rules.
- `list.test.ts`: listing on real folders (percent-encoded and symlinked paths, the void rule, pages, hosted rows).
- `watch_lock.test.ts`: watch-only, promotion and going back, against another process holding a real `flock`
  (`lock-holder.ts`).
- `jobs_shutdown.test.ts`: the short jobs and `dispose` against a stand-in process that hangs and speaks no ACP.
- `record/scrub.test.ts`: the recorder's scrubber on frames built in the test, holding the run's home folder, this
  Mac's user and host names, the temp folders' names (relative paths among them) and times with a UTC offset; agy's
  `_meta.antigravity` redacted but its `systemPrompt`, `autoReview`, and `turnUsage`, which are scrubbed as any value.
- `live_steer.test.ts` (over `live-rig.ts`, agy's refusal of a prompt while an ask waits as agy 1.5.24 wrote it): a
  steer as a second prompt in the run, the first's `end_turn` not ending it; a steer held while a question waits and
  sent after the person's answer; one agy refused held again and shown once; a stop handing a held steer back; agy
  ending its turn with a steer held.
- `live_wake.test.ts` (over `live-rig.ts`, records shaped as agy 1.5.24's daemon run): a daemon finished `completed`
  as the turn ends and kept as background work; its end and agy's answer a `system` run over a quiet after the step;
  one waiting on its ask past every quiet; a prompt ending it, or `busy` while its ask waits; a stop ending it.
- `registration.test.ts`: a real bridge on a Mac with no `agy`: the descriptor (native fork, delete and steer, core
  queue), the status and the reads' and mutations' refusals.
- `upgrades.test.ts`: native `session/fork` (including parent persistence across restart and opened-host summary),
  `delete` (hosted close, busy refusal, terminal lock refusal), `_meta.antigravity.systemPrompt.append` and the stdio
  `broski` entry on `session/new` with its lease rebound and released, idle binary-update front recycling, probe DB
  cleanup, the production wiring (`antigravityOptions`: agy's environment exactly the bridge's, `broski_notify` as the
  relay's stdio entry), and `agy usage` sampled only for a person who chose Antigravity or used it through the bridge.
- `src/__tests__/mcp_stdio_relay.test.ts`: the relay started as agy starts a stdio server, from the entry
  `antigravityMcp` gives (`src/index.ts __mcp-relay`), against the bridge's MCP server on a real loopback TLS listener
  whose certificate no system store trusts: `initialize`, `tools/list` (`broski_notify` alone, its
  `antigravity/alwaysLoad` marker kept through the relay) and a `broski_notify` that reaches the session the lease was
  rebound to; a revoked token answered with an error, a stderr line and exit 1.
- `src/__tests__/usage_antigravity.test.ts`: besides the reader (including omitted remaining fractions and
  informational groups without metered buckets), a usage command past its timeout ended with the child it started, which
  held its output open.
- `catalogs.test.ts`: what the catalog keeps and for how long, over probes that note each folder they are asked
  about: a commands wait in which agy announced none is a failure and not kept, the hour's limit, and the drops on
  `invalidate`, an announcement and a new binary; the sign-in agy's answers show, `signed_out` on `-32000` or an error
  about signing in and not on a word such as "author".
- `live_gate.test.ts`: the opt-in gate every live, conformance and recorder file passes, the arguments the tap starts
  `agy` with (the profile with a relative app data dir for `agy acp`, `HOME` isolation for `agy conversations clean`,
  none for `agy --version`, nothing else), and reading `agy`'s profile logs with their pids.
- `live_end.test.ts`: what a failed live test leaves, on the contract's fake backend behind the live guard: a turn
  still going holds the account's one turn until the guard ends the backend, whether the abort ends the run or not.
- `src/__tests__/doctor_antigravity.test.ts`: the doctor's check, its sources injected: the sign-in from
  `agy login --status` with no session opened, and a probe session when it says nothing; and `agy login --status`
  itself against stand-in scripts answering as 1.5.30 and an older `agy` do, one failing otherwise, a missing one, and
  one past its timeout, ended with the child it started.

## 16. The live layer

Opt-in, on the real `agy` (`__tests__/antigravity/live/`, `conformance/`, `record/`): a file runs only with its flag
set (`live/gate.ts`), else it skips naming why.

- **The profile** (`live/profile.ts`): a temp folder standing in for the user's home. Every `agy acp` a test starts
  gets `--gemini-dir <temp>/profile/.gemini --app-data-dir antigravity-cli`: `agy` resolves the app data dir under the
  gemini dir and refuses an absolute one ("must not be absolute"), so its settings, cache, logs and presence locks are
  `<temp>/profile/.gemini/antigravity-cli/…`. `agy --version` takes no profile and gets none. The terminal `agy` and
  `agy conversations clean` take neither flag, so they run with `HOME=<temp>/profile`, whose default
  `~/.gemini/antigravity-cli` is the same folder (with the terminal test's folder in `trustedWorkspaces` for that test).
  `agy` authenticates through the user's own signed-in account (macOS Keychain `keyring`), while all test conversations,
  settings, logs, cache and presence locks remain isolated in the temp profile. A sign-in agy keeps in a file instead,
  under the real `--gemini-dir` once a Keychain write failed (`#1959`), is out of the profile's reach: every live file
  then fails at its first `session/new` with `-32000 Authentication required`, and the profile's own agy log says
  "Silent sign-in failed". The tests never copy a credential into the profile; the person signs in again with `agy`.
- **The world** (`live/world.ts`): temp folders, the profile, and the production backend with what production gives it,
  except a temp void folder, the profile's presence folder, a journal folder of the world's (its backends share it, as
  a restarting bridge does), and as its `agy`, a wire tap (`live/wire-tap.ts`) that starts the real one in the profile
  and logs every frame, both ways, before it passes the frame on, so whatever the backend has received the log holds;
  on the front it notes agy's children around each `session/new` and `session/load`.
- **Time and failure** (`live/gate.ts`, `live/live-test.ts`): a turn may take 300 s (`TURN_MS`), and a test its
  turns' sum and 120 s, since a turn after a reload can run two model steps (§1). A test fails at that deadline itself,
  before bun's own timeout, which is 30 s later, so its catch always runs: it prints the wire of every open world since
  it began (`live/wire-summary.ts`) and the last 60 lines of agy's own log of each front it saw
  (`acp-front-<time>-<pid>.log`) and each worker that joined one while it opened a session then
  (`acp-worker-<time>-<pid>.log`), with the temp folders named since the world's folders go with it, then ends every
  open world's backends (each run or compaction still going aborted, the backend disposed, the account's turn freed for
  each of its sessions), so no turn of a failed test refuses the next test's prompt. A suite that shares one session
  (`AgyWorld.shared`) opens it afresh after that.
- **The guard** (`live/guard.ts`, `live/safety.ts`, `live/model.ts`): every prompt runs on the cheapest model agy
  lists at its lowest thinking level (the one turn a test asks to think deeply at its highest), in agy's `default` mode,
  where agy's permission policy (the profile's: agy's default, which asks) decides what agy asks before it runs or
  writes. A permission is allowed only for `touch`, `echo` or `ls` with no shell syntax, inside the test's folders; of
  agy's commands only `/compact` is sent.
- **The account** (`live/account.ts`): one prompt budget per process, in a ledger whose `flock` the first live test
  takes, and one turn with agy at a time, freed when the turn ends or its backend is disposed.
- **The suites** (`live/live.test.ts`): sessions on the front (nothing of the bridge's on `session/new`, the settings,
  reload with agy's own history, the hosted transcript read with no `agy`), turns (tools and permissions, a stop, token counts, thinking, an
  image, settings), questions, the bound and the loss of a worker or the front (killing only processes traced to the
  tap's own `agy`, its run held on a question, which the turn that reloads the session may ask again and the test
  declines, §1), and with `BROSKI_TEST_AGY_TERMINAL=1` a terminal `agy -r <id>` in the profile, in a tmux server of
  the test's own (`-L broski-agy-live`, no config of the user's), started once the bridge has let go of the session
  the phone closed (within the grace and 10 s) and failed if it warns that the conversation is already open. Nothing is typed into the terminal, so before any
  prompt `agy` alone is started there and must come up asking nothing: one that exits or asks to trust the folder or
  to sign in fails the suite with its screen.
- **Conformance** (`conformance/`): every conformance rule as a live test, with a driver over one shared world;
  scenarios are instructions to the real model, a hold is agy's question, what reached the model is read off the tapped
  `session/prompt`, `runExternally` is false and runs do not survive a restart. A permission rule whose run ended
  unasked fails with what the wire showed (`unasked`). `echo_model` is declined, since a model does not know agy's id
  for it, so the model rule checks a choice made mid-run at a hold, without which model each request ran with. A
  session the backend does not find is explained from the wire (agy's newest listing, the session's prompts).
- **The recorder** (`record/`): seventeen scenarios, seventeen prompts (a steer is one), each scenario on a backend of
  its own (with `permissions.ask: ["write_file(*)"]` in its isolated temp profile so agy 1.5.30 asks on file edits), its
  frames scrubbed of paths, the temp folders' names, the time zone (a time with an offset is written in UTC), names, the
  key, the plan and every session id (`record/scrub.ts`), which CI replays (§15). A scenario about a permission that agy
  ran unasked is recorded as `<name>-unasked`.
