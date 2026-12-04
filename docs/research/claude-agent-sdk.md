# Claude Agent SDK and Claude Code CLI: an atlas for a phone remote

- **Snapshot of** 2026-12-04, taken before Broski moved its pin to 0.3.336; what the adapter does now is the
  [Claude Code README](../architecture/backends/claude-code/README.md).
- **Covers:** `@anthropic-ai/claude-agent-sdk` **0.3.336** (bundles Claude Code CLI **2.1.336**, built 2026-12-03,
  `manifest.json` commit `ad4c1fe`), compared with **0.3.330** / CLI **2.1.330**, the version Broski pins
  (`packages/bridge/package.json`, exact pin). The user's own `claude` is 2.1.336.
- **What this is:** a map to choose from, not a to-do list. Every capability gets a phone-relevance verdict, and most
  land in `no` on purpose: people on phones start, steer and stop work, answer asks, read results and check status.

## How to read the citations

| Form | Means |
| --- | --- |
| `d.ts:N` | line N of `sdk.d.ts` in the 0.3.336 package (11,231 lines) |
| `old.d.ts:N` | line N of `sdk.d.ts` in the 0.3.330 package (10,914 lines) |
| `tools.d.ts:N`, `bridge.d.ts:N`, `browser.d.ts:N`, `core.d.ts` | the other type files of 0.3.336 (`sdk-tools.d.ts` 4,439 lines, `bridge.d.ts` 419, `browser-sdk.d.ts` 210, `core.d.ts` 27) |
| `mjs: name()` | a method found in the minified runtime `sdk.mjs` of 0.3.336 but **absent from `sdk.d.ts`** (stripped as internal). Unstable by definition |
| `SDK-CL 0.3.x` | the entry under that heading of https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md (read 2026-12-04, 2,115 lines) |
| `CC-CL 2.1.x` | the entry under that heading of https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md (read 2026-12-04, 12,822 lines) |
| `[docs:page]` | `https://code.claude.com/docs/en/<page>` (the `.md` form was read) |
| `cc/<path>:N` | `packages/bridge/src/backends/claude-code/<path>` line N in this repository |
| `bridge/<path>:N` | `packages/bridge/src/<path>` line N |
| **UNCONFIRMED** | not confirmed in a primary source (only a secondary post, an inference, or nothing) |

**Phone relevance key.** `core`: a person on a phone needs it. `maybe`: useful later and small. `no`: a desktop, CI,
fleet or configuration concern.

**Stability key.** `stable` (public, undecorated), `@alpha` (marked in the d.ts; "breaking changes here do NOT bump
the package major" is said of the bridge export, `bridge.d.ts:256-257`), `EXPERIMENTAL` (name or doc says so),
`deprecated`, `internal` (runtime only, not in the d.ts).

## Sources

**Packages (read in full or by outline).** `/tmp/broski-ccsdk.f8Ap/new/package/` (0.3.336) and `.../old/package/`
(0.3.330): `sdk.d.ts`, `sdk-tools.d.ts`, `bridge.d.ts`, `browser-sdk.d.ts`, `core.d.ts`, `README.md`, `manifest.json`,
`package.json`, and `sdk.mjs` where a declaration was unclear or missing. `npm view @anthropic-ai/claude-agent-sdk`
(357 published `0.x` versions, first 2025-09-27; `latest` = `next` = 0.3.336).

**Agent SDK docs (each page read through a reader that returns facts; key quotes re-checked with `curl` on the `.md`):**
[docs:agent-sdk/overview], [docs:agent-sdk/quickstart] (via overview), [docs:agent-sdk/configuration],
[docs:agent-sdk/agent-loop], [docs:agent-sdk/claude-code-features], [docs:agent-sdk/sessions],
[docs:agent-sdk/session-storage], [docs:agent-sdk/streaming-vs-single-mode], [docs:agent-sdk/user-input],
[docs:agent-sdk/streaming-output], [docs:agent-sdk/structured-outputs], [docs:agent-sdk/custom-tools],
[docs:agent-sdk/mcp], [docs:agent-sdk/tool-search], [docs:agent-sdk/subagents],
[docs:agent-sdk/modifying-system-prompts], [docs:agent-sdk/skills], [docs:agent-sdk/plugins],
[docs:agent-sdk/permissions], [docs:agent-sdk/hooks], [docs:agent-sdk/file-checkpointing],
[docs:agent-sdk/cost-tracking], [docs:agent-sdk/observability], [docs:agent-sdk/todo-tracking],
[docs:agent-sdk/hosting], [docs:agent-sdk/secure-deployment], [docs:agent-sdk/typescript],
[docs:agent-sdk/typescript-v2-preview], [docs:agent-sdk/migration-guide], [docs:agent-sdk/troubleshooting].
The examples page was not read; the demos repository was read instead.

**Claude Code docs:** [docs:remote-control], [docs:mobile], [docs:permission-modes], [docs:auto-mode-config],
[docs:permissions], [docs:hooks], [docs:headless], [docs:sessions], [docs:agent-view], [docs:agents],
[docs:agent-teams], [docs:cross-session-messaging], [docs:channels], [docs:goal], [docs:scheduled-tasks],
[docs:checkpointing], [docs:model-config], [docs:fast-mode], [docs:desktop], [docs:claude-code-on-the-web],
[docs:share-sessions], [docs:deep-links], [docs:env-vars], index https://code.claude.com/docs/llms.txt.
Not read page by page: settings-reference (its keys were read from the `Settings` type, `d.ts:7755-10575`),
memory, output-styles, statusline, sandboxing, cli-reference, commands, plugins/*, mcp.

**MCP:** https://modelcontextprotocol.io/specification/latest/changelog and
https://modelcontextprotocol.io/specification/latest/client/elicitation.

**GitHub:** the two changelogs above; https://raw.githubusercontent.com/anthropics/claude-agent-sdk-python/main/CHANGELOG.md;
https://github.com/anthropics/claude-agent-sdk-demos; issues anthropics/claude-agent-sdk-typescript #460, #470, #493,
#515, #516, #352, #465, #474, #469 and anthropics/claude-code #113388, #60840 (titles and bodies; comments were not
visible to the reader, see §7).

**Web and X.** Web searches on Remote Control, attach/restart, engineering posts and SDK issues (results named where
used). **X search could not run**: the Grok login this session needs is missing, so no post by Anthropic staff is
quoted here; claims that rest on press or community write-ups are marked UNCONFIRMED.

---

## 1. What changed from 0.3.330 to 0.3.336 (CLI 2.1.330 to 2.1.336)

`diff` of the two `sdk.d.ts` files is 631 lines, but most hunks are blank lines where stripped internal members sit;
`sdk-tools.d.ts` 28 lines, `bridge.d.ts` 12, `browser-sdk.d.ts` 15; `core.d.ts` and `README.md` are unchanged.
Releases: 0.3.331 (2026-11-23), .332 (11-24), .333 (11-30), .334 (12-01), .335 (12-02), .336 (12-03) (npm `time`).

### 1.1 Type changes (from the diff)

| # | Change | Where | Broski impact |
| --- | --- | --- | --- |
| 1 | **`Query.setPermissionMode()` now resolves to `SDKControlSetPermissionModeResponse \| undefined`** (`{ mode?: PermissionMode }`, "the mode now in effect, which is not always the mode asked for: record `mode`, not the argument"); it rejects when the mode is refused. Was `Promise<void>`. | `d.ts:3267-3274`, `d.ts:5863-5872`; `old.d.ts:3198`; SDK-CL 0.3.332 ("code that holds its promise as `Promise<void>` no longer compiles") | `cc/live/settings.ts:144` awaits it and ignores the value; compiles either way, but the returned `mode` is the truth to show. |
| 2 | **New hook event `Interrupt`** in `HOOK_EVENTS`/`HookEvent`/`HookInput`; `InterruptHookInput { source: 'user'\|'session'\|'system'; reason: 'stop'\|'permission_denied'\|'rewind'\|'other'; via?: 'terminal'\|'client' }`; "Its output is ignored." | `d.ts:1046`, `d.ts:1175-1192`; SDK-CL 0.3.335; CC-CL 2.1.335 | Lets the terminal-watch path see who stopped a terminal turn. Not used. |
| 3 | **New hook event `PreSkillShellCommand`** (input: `tool_name`, `tool_input.command`, `tool_use_id` that "names no tool call in the transcript", `command_name`, `command_source?`, `invoked_by`); output `permissionDecision` (`allow` adds nothing; `deny`/`ask`/`defer` block), `updatedInput` "never applied". | `d.ts:2985-3023`; SDK-CL 0.3.332; CC-CL 2.1.332 | None. |
| 4 | **`PermissionDecisionClassification` gains `'config'`**: an allow/deny "the host decided by itself ... with nobody asked"; such an allow no longer counts as a sign a person is present; ignored when the answer came over Remote Control/cloud. | `d.ts:2705-2708`; SDK-CL 0.3.336 | Broski never answers for a person, so it never sends `config`; it sends `user_permanent` for an always-allow (`cc/ui/permission.ts:109`). |
| 5 | **`mcpServersDelivery` default flipped to `'initialize'`** (servers' `env`/`headers` over stdin, not argv); requires CLI 2.1.326+; an older CLI started through `pathToClaudeCodeExecutable` "fails at startup". The `DeprecationWarning` `CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED` text was removed. | `d.ts:2137-2158` vs `old.d.ts:2105-2127`; SDK-CL 0.3.333 (**Breaking**) | Broski already sets `'initialize'` explicitly (`cc/process/options.ts:34`). A user `claude` older than 2.1.326 now fails either way; Broski's version check should treat that as an error, not a warning. |
| 6 | `Query.interrupt()` doc unchanged; the `Interrupt` hook says an SDK program's `interrupt()` counts as `source: 'user'`. | `d.ts:1181` | — |
| 7 | **`utilization_precise`** (one decimal, display only; "use utilization" to tell whether a limit is reached) on every `get_usage` rate-limit window and `model_scoped` row. | `d.ts:4794-4867`; SDK-CL 0.3.335 | Broski's plan meter is the CLI's own `rate_limit_event` readings (`bridge/usage/claude-plan.ts`), not `get_usage`. |
| 8 | `SDKStartupFailureReason` gains `sideload_flags_disabled`, `resume_target_not_found`, `consumer_terms_review_in_terminal`, `consumer_terms_accept_on_web`, `org_signin_ended`; `org_signin_ended` joins the reasons every stream-json run writes. | `d.ts:6843-6845`, `d.ts:6539`; SDK-CL 0.3.331/0.3.334 | The consumer-terms reasons mean "answer in a terminal / on the web": worth a plain phone message. |
| 9 | `task_notification.duration_ms` for shell tasks. | `d.ts:7005-7008`; SDK-CL 0.3.334 | Display only. |
| 10 | `tool_progress.description` on Bash/PowerShell/Agent/Monitor heartbeats ("so a host that connects mid-call can say what is running"). | `d.ts:7174`; SDK-CL 0.3.333 | Useful for a phone that opens mid-call. |
| 11 | `SDKSystemMessage.model` doc: in a cloud/Remote Control worker a local-command turn names the next turn's model. | `d.ts:6889-6891` | — |
| 12 | `tool_use_result` doc: when a plugin rewrote the tool_result, only ids/paths/names/kinds/counts/flags survive; "read any other member as optional". | `d.ts:7271`, `d.ts:7383` | Broski's tool-result readers must already treat members as optional. |
| 13 | `queued_turn_count` also counts sends held back in a hosted remote session (`CLAUDE_CODE_REMOTE`). | `d.ts:6533`, `d.ts:6713` | — |
| 14 | `deleteSession` repeat-call semantics: a repeat call retries the subagent directory and resolves. | `d.ts:723-741` | Broski deletes by moving to the OS trash (`cc/store/mutations.ts:106`). |
| 15 | `SDKControlMcpCallRequest.soft_error_result` (capability `mcp_call_soft_error_result_v1`); `check_permissions` doc reworded. | `d.ts:5329-5346` | Wire-only. |
| 16 | `requires_user_interaction` (`can_use_tool`) also true for a subagent's request re-listed by a later worker. | `d.ts:5537` | Broski maps it to a `deliberate` ask (`cc/ui/permission.ts:45`). |
| 17 | `SlashCommand.name` doc: names in a `commands` list are unique; `builtin` marks a row only when `/name` runs Claude Code's own command. | `d.ts:10592-10610`; SDK-CL 0.3.334 | Catalogue rows. |
| 18 | `ModelUsage.cacheCreationEphemeral1hInputTokens` doc and `modelPricing` rows gain `cacheWrite5m`, `cacheWrite1h`, `longPrompt`. | `d.ts:1613`, `d.ts:8003-8022` | None (managed settings). |
| 19 | `fileCheckpointingEnabled`: "In a session an SDK starts, only an administrator's false applies"; `enableFileCheckpointing` notes the managed `false`. | `d.ts:1868-1869`, `d.ts:10471` | — |
| 20 | `idleCompaction` also covers "before your first message when you resume one whose prompt cache has expired". | `d.ts:10451` | — |
| 21 | New `downloadsMirrorUrl` (managed), `ResolvedSettings.machinePolicy.registryPolicyDifferedFromFingerprint`, `ResolveSettingsOptions.registryPolicyFingerprint` (@alpha, Windows). MCP allow/deny list docs cover the desktop app. `AccountInfo.apiProvider` `gateway` reworded. | `d.ts:10289-10292`, `d.ts:3756-3768`, `d.ts:3840-3872`, `d.ts:8063-8432`, `d.ts:32` | None. |
| 22 | `get_task_output` refusal text: a tenant worker may now read task output when switched on. | `d.ts:4710` | — |
| 23 | `bridge.d.ts`: `onInterrupt` now receives `{ source: 'user'\|'session'\|'system' }`. | `bridge.d.ts:158-165` | See §2.25. |
| 24 | `browser-sdk.d.ts`: `SSEOptions.fetchStream` removed; `getCcrEvent()` gains `processing_at`. | `browser.d.ts` diff; SDK-CL 0.3.331 | — |
| 25 | `sdk-tools.d.ts`: `ArtifactOutput` list rows gain `lastViewedAt`, `listedKind`; `ProjectsOutput.local_file` removed; Bash/PowerShell `gitOperation.pr.changed?`; `NotebookEdit` result `old_cell_type`; Read PDF `outputDir` is a temporary directory; AskUserQuestion `unanswered`: with `'skipped'` or the text `[No preference]` the model reads that the question got no answer. | `tools.d.ts:330`, `:455-460`, `:3560-3563`, `:3764-3767`, `:4172` | `unanswered: 'skipped'` is the honest way to send "person skipped this question" (Broski sends none today). |

### 1.2 Changelog items not visible in the types

From SDK-CL 0.3.331-0.3.336 (each "Updated to parity with Claude Code v2.1.33x"):

- 0.3.331: `listSessions()` without a limit no longer opens every transcript at once; `rewindFiles()` refuses under a
  managed `fileCheckpointingEnabled: false` and no longer deletes files after a failed restore; `task_notification.output_file`
  names a foreground subagent's output file too; Edit/Write results report a `canUseTool` `updatedInput` change.
- 0.3.332: `tool_result_meta[].rewritten_by_plugin`; mid-turn user messages count as the user's in auto mode where
  feature flags aren't fetched, so "mark other text `isSynthetic: true`".
- 0.3.333: `getSubagentMessages()` no longer drops parallel tool calls; `getSessionMessages` no longer hangs on
  transcripts over 2 GiB; hosts are told when some permission rules in their answer could not be saved.
- 0.3.334: auto-compact's per-model default near 400K on most 1M models ("to keep 1M, set a model's
  `autoCompactWindow` under `modelSettings`"); `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` honoured on third-party providers.
- 0.3.335: the Agent tool's `tool_use_result.content` no longer opens with the subagent's tool list; Read PDF images are
  to be read from the `tool_result` or a `PostToolUse` hook, not from `file.outputDir` afterwards.
- 0.3.336: SDK-hosted Remote Control sessions resend rejected uploads in smaller parts; `query()` no longer throws only
  an exit code when a background agent reported after a failed turn.

From CC-CL 2.1.331-2.1.336, the items that touch an SDK host or a phone (VS Code and mod items left out):

- 2.1.333: **"Changed SDK sessions to end background commands, monitors and wakeups once the host is gone and no
  subagent runs; `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` opts out; stream-json adds `keep_alive` lines"**
  Also: a stopped reply no longer re-runs when a remote session restarts; `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`
  no longer sends an unasked request in a session with no stored prompt; "the desktop app and other SDK hosts" are told
  when "Always allow" rules could not be saved; idle background sessions woken by a task are now retired.
- 2.1.334: stream-json input treats a `uuid: null` user message as one without a uuid; the Agent SDK no longer blames
  libc when `cwd` does not exist; `--continue` restores mode and worktree of a session that held only slash commands.
- 2.1.335: `Interrupt` hook; "Fixed a reply stopped at a permission prompt running again after a cloud, self-hosted
  runner or Remote Control session restarted"; plugins fetched during a headless first start "may not load until a
  later start or an SDK reload"; MCP OAuth tokens with five-minute lifetimes refreshed at half-life.
- 2.1.336: "Added answering an in-process agent teammate's permission prompt from Remote Control";
  `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` (background shell time limit "in Agent SDK and cloud sessions");
  "Fixed a background session repeating work after a restart"; "Fixed a message stopped right after sending sometimes
  being lost from cloud and SDK sessions"; "Fixed a finished tool call running again when its permission answer was
  repeated in a session whose transcript is over 5 MB"; "Improved memory use in ... longer `claude -p` and Agent SDK
  sessions".

### 1.3 The last three months in brief (SDK 0.3.260, 2026-09-03, to 0.3.336)

Grouped by theme; each item is an SDK-CL entry (version in brackets).

- **Session reach and lifecycle:** `archiveSession()`/`unarchiveSession()` and `archived` on rows [0.3.325];
  `prewarm()` + `SpareProcess.claim()` (@alpha) [0.3.282] and on `/core` [0.3.314]; `/core` entry point [0.3.282];
  `getSessionInfo()` on `/core` [0.3.326]; `conversation_reset` gains `trigger`/`user_message_uuid`/`timestamp` [0.3.281];
  `credential_expires_at` on results [0.3.318]; resumed sessions' cost totals continue [0.3.277].
- **Turn binding and restarts:** `user_message_uuid(s)` and `resume_reason` on first replies and restarted-worker
  turns [0.3.265, 0.3.269, 0.3.290]; `result_index`, `local_command`, always-present `pending_permission_requests` [0.3.268];
  `{ detachedToolCall: true }` [0.3.287]; priority `now` from a person moves running work to the background [0.3.286].
- **Asks and permissions:** `permissionPrompts: 'none'` [0.3.259]; `defaultToNo`/`suppressAlwaysAllowRule` hints
  [0.3.268]; `canUseTool` gains `mcpServer { name, source }` and hooks gain `mcp_server` [0.3.274]; per-tool
  `permission_policy` on SDK MCP servers and `BUILTIN_TOOL_NAMES` [0.3.301]; `autoMode`, `useAutoModeDuringPlan`,
  `permissions.disableAutoMode` in `Settings` and AskUserQuestion `unanswered` [0.3.312]; `onFailure: 'block'` on hook
  matchers [0.3.317]; `'config'` classification [0.3.336].
- **Input:** `verbatimPrompts` [0.3.280]; `pasted_content` [0.3.277].
- **MCP:** `readMcpResource()` (@alpha, MCP Apps) [0.3.280]; MCP tasks `task_type: "mcp_task"` [0.3.319];
  `mcpServersDelivery: 'initialize'` [0.3.326], default [0.3.333].
- **Plugins:** `reloadPlugins({ addPlugins })` [0.3.301], `({ refuseIfBusy })` [0.3.325]; `plugin_errors` on init [0.3.283].
- **Startup and errors:** `startup_failure_reason` [0.3.274]; `session_writes_lost`, `initialize_not_first` [0.3.317];
  `config_file_invalid` [0.3.318]; **Breaking:** un-sendable options refused, hook options must be arrays [0.3.327].
- **Observability of usage:** `costBasis`, `perTaskStopAffordance` [0.3.246]; cache 5m/1h token split [0.3.311];
  `overageEnabled` on rate-limit info [0.3.295]; `utilization_precise` [0.3.335].

Python SDK: latest in its changelog is 0.2.178, bundling CLI 2.1.318 (no dates in the file), and every parity note in it
closes a gap rather than opening one. The Python side has no `prewarm()`/`startup()` [docs:agent-sdk/session-storage],
no `reloadPlugins()` equivalent [docs:agent-sdk/plugins], and no `SessionStart`/`SessionEnd` callback hooks
[docs:agent-sdk/hooks]. Irrelevant to Broski (TypeScript bridge), listed for completeness.

---
## 2. The atlas

### 2.1 Package shape and entry points

| Entry | What it is | Source | Stability | Broski today | Phone |
| --- | --- | --- | --- | --- | --- |
| `@anthropic-ai/claude-agent-sdk` | Root: `query()`, `startup()`, `prewarm()`, session functions, `tool()`, `createSdkMcpServer()`, settings helpers, constants. Inlines its peer deps. Ships the native CLI per platform as optional deps (`@anthropic-ai/claude-agent-sdk-darwin-arm64`, …) pinned to the same version. | `package.json`; `README.md`; [docs:agent-sdk/hosting] ("updating the SDK is how you update the CLI") | stable | used; the bundled binary is not, Broski passes the user's own `claude` (`cc/process/options.ts:46`) | core |
| `/core` | Same `query()`/`startup()`/`prewarm()`/`tool()`/`createSdkMcpServer()`/`getSessionInfo()`/mutations/`resolveSettings()` etc., about a quarter of the root's eager code; imports `zod` ^4 and `@modelcontextprotocol/sdk` ^1.29 from your install. "Import from either the root or `/core` in a given process, not both". No `listSessions`/`getSessionMessages`. | `core.d.ts`; `README.md` | stable | not used | no (bundle-size concern) |
| `/bridge` | Attach a local host to an Anthropic **Remote Control / cloud session** as its worker (§2.25). | `bridge.d.ts` | @alpha, own versioning | not used | see §2.25 |
| `/browser` | Drive a remote Claude Code session from a browser over SSE or WebSocket (§2.26). | `browser.d.ts` | mostly undecorated, transport says "v1alpha2" | not used | no |
| `/extract` (`extractFromBunfs`) | Copy an embedded platform binary out of a `bun build --compile` virtual FS to a real path for `pathToClaudeCodeExecutable`. | `README.md` | stable | not needed: Broski never embeds `claude` (AGENTS.md) | no |
| `/sdk-tools` | Types of every built-in tool's input and output (§2.24). | `tools.d.ts` | types only | used for tool rendering types | core (as types) |

Runtime: Node 18.14+ (SDK-CL 0.3.311), TypeScript 5.0+ for `/core` (`README.md`).

### 2.2 `query()` and every `Options` field

`query({ prompt: string | AsyncIterable<SDKUserMessage>, options?: Options }): Query` (`d.ts:3693-3696`).
A string prompt closes stdin after the first turn ("single-shot"); an `AsyncIterable` keeps the process open for more
turns, images, interrupt and mid-session setters [docs:agent-sdk/streaming-vs-single-mode]. Control methods "are only
supported when streaming input/output is used" (`d.ts:3249-3253`). In single-shot mode the iterator yields an error
`result` and then **throws** [docs:agent-sdk/sessions].

```ts
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
const inbox = makeAsyncQueue<SDKUserMessage>(); // stays open between turns
const q = query({ prompt: inbox, options: {
  cwd, pathToClaudeCodeExecutable: userClaude, env: { ...loginShellEnv },
  permissionMode: "default", canUseTool, onElicitation,
  includePartialMessages: true, systemPrompt: { type: "preset", preset: "claude_code", append },
}});
inbox.push({ type: "user", uuid: sendId, origin: { kind: "human" }, parent_tool_use_id: null,
  message: { role: "user", content: "fix the failing test" } });
for await (const m of q) render(m);
```

Options, in d.ts order. "Broski" cites `cc/process/options.ts` unless said otherwise; "not used" means no production
caller (test fakes aside).

| Option | d.ts | What it does (gotchas) | Stab. | Broski | Phone |
| --- | --- | --- | --- | --- | --- |
| `abortController` | 1701 | Abort ends the query and cleans up; an abort during streaming input yields `AbortError` [docs:agent-sdk/troubleshooting]. | stable | not used (Stop uses `interrupt`, then `close`, `cc/live/abort.ts:57`) | no |
| `additionalDirectories` | 1706 | Extra readable/writable roots (`--add-dir`); grants access, not config, except `.claude/skills` [docs:agent-sdk/claude-code-features]. | stable | not used | maybe (a person adding a second repo) |
| `projectConfigRoot` | 1716 | The trusted checkout `cwd` is a worktree of: project settings, `.mcp.json`, `.claude` trees and `CLAUDE_PROJECT_DIR` come from there. | stable | not used | no |
| `agent` | 1735 | Main-thread agent (`--agent`): its prompt, tools and model apply to the main conversation. | stable | not used | maybe (pick a saved agent at session start) |
| `agents` | 1751 | Programmatic subagents (`AgentDefinition`, `d.ts:40-113`: `description`, `prompt`, `tools`, `disallowedTools`, `model`, `mcpServers`, `skills`, `initialPrompt`, `maxTurns`, `autoCompactWindow`, `background`, `omitClaudeMd`, `memory`, `effort`, `permissionMode`, `observer`, `observerMessage`, `criticalSystemReminder_EXPERIMENTAL`). Programmatic agents override same-name file agents [docs:agent-sdk/subagents]. | stable | not used (user's own agents load from disk) | no |
| `allowedTools` | 1759 | Pre-approve; does **not** restrict (use `tools`). Passing `'Skill'` is deprecated. | stable | only `mcp__<name>__broski_notify` (`:24-37`) | no |
| `canUseTool` | 1764 | The approval callback (§2.7). | stable | yes (`:57`) | core |
| `continue` | 1769 | Most recent conversation in `cwd`; exclusive with `resume`. | stable | not used | no |
| `cwd` | 1773 | Session folder; no setter, start a new session to change it [docs:agent-sdk/configuration] (but see `mjs: setCwd()`, §2.4). | stable | yes (`:44`) | core |
| `disallowedTools` | 1779 | Bare name removes the tool from context; scoped rule (`Bash(rm *)`) denies matches in every mode. | stable | not used | no |
| `toolAliases` | 1805 | Redirect a model-emitted built-in name to another tool, single hop. | stable | not used | no |
| `tools` | 1816 | Base set of built-ins: names, `[]`, or `{ type: 'preset', preset: 'claude_code' }`. If set, list `AskUserQuestion`/`Skill` yourself [docs:agent-sdk/user-input]. | stable | not used | no |
| `env` | 1836 | **Replaces** the child's environment (not merged). `CLAUDE_AGENT_SDK_CLIENT_APP` names the app in the User-Agent. | stable | yes, login-shell env plus `CLAUDE_AGENT_SDK_CLIENT_APP`, `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`, `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1` (`cc/process/env.ts:16-18`) | core (infra) |
| `executable`, `executableArgs` | 1843, 1847 | JS runtime for a JS CLI build. Irrelevant for the native binary. | stable | not used | no |
| `extraArgs` | 1853 | Raw CLI flags; `null` for booleans. Needed for `replay-user-messages` with checkpointing [docs:agent-sdk/file-checkpointing]. | stable | not used | no |
| `fallbackModel` | 1860 | Comma list tried in order on overload; primary retried each user turn; TS throws if equal to `model` [docs:agent-sdk/configuration]. | stable | not used | maybe |
| `enableFileCheckpointing` | 1871 | Snapshot Write/Edit/NotebookEdit files per user turn for `rewindFiles()` (§2.19). | stable | not used | maybe |
| `toolConfig.askUserQuestion.previewFormat` | 1882, 11006 | `'markdown'` or `'html'` previews on question options; unset = no `preview` field [docs:agent-sdk/user-input]. | stable | not used | maybe (markdown previews render with Broski's formatter) |
| `forkSession` | 1887 | With `resume`, continue under a new session id. | stable | not used (forks use `forkSession()` function, `cc/store/mutations.ts:59`) | no |
| `betas` | 1894 | Only `'context-1m-2025-08-07'` (`d.ts:4178`). | stable | not used | no |
| `hooks` | 1908 | Programmatic hook callbacks per event (§2.9). | stable | not used for hosts (terminal hook is a settings-file HTTP hook, §2.9) | maybe |
| `onElicitation` | 1929 | MCP elicitation callback; without it, unhandled elicitations are **declined automatically**. | stable | yes (`:58`, `cc/ui/desk.ts:32`) | core |
| `onUserDialog` + `supportedDialogKinds` | 1943, 1965 | Blocking CLI dialogs (e.g. `'refusal_fallback_prompt'`). Fail-closed: a kind not declared is never emitted. Unanswered dialogs hit the CLI's park deadline (`dialogExpiry`, default 5m, `d.ts:10229-10231`). | stable | not used | maybe (the refusal fallback prompt), but its deadline answers for the person, see §5 |
| `perTaskStopAffordance` | 1985 | Declares a per-task Stop UI; then `interrupt()` spares background agents/workflows. Without it, interrupt kills them. First attached client wins. | stable | not used (Broski's Stop deliberately also ends background agents, D9) | maybe |
| `persistSession` | 1995 | `false` = no transcript, cannot resume. | stable | probe only (`cc/process/probe.ts:40`) | no |
| `sessionStore`, `sessionStoreFlush`, `loadTimeoutMs` | 2007, 2015, 2025 | Mirror transcripts to your store (§2.10). | @alpha | not used | no |
| `includeHookEvents` | 2035 | Emit `hook_started`/`hook_progress`/`hook_response` for all events (SessionStart/Setup always). | stable | not used | no |
| `includePartialMessages` | 2040 | `stream_event` deltas. | stable | yes (`:49`) | core |
| `forwardSubagentText` | 2047 | Full subagent text/thinking as messages with `parent_tool_use_id`. | stable | yes (`:50`) | core |
| `verbatimPrompts` | 2071 | Every send `client_composed: true`: no `@path`, no slash dispatch, and (current CLIs) no turn-start attachment pass. Needs CLI 2.1.248+. | stable | not used (Broski wants `/cmd` and `@path` to work) | no |
| `thinking` | 2084 | `{type:'adaptive'}` (default where supported) / `{type:'enabled', budgetTokens}` / `{type:'disabled'}`; `display?` on adaptive/enabled (`d.ts:10970-10995`). | stable | not used (effort is the knob, D12) | no |
| `effort` | 2091 | `'low'\|'medium'\|'high'\|'xhigh'\|'max'`. | stable | yes (`:61`) | core |
| `maxThinkingTokens` | 2100 | — | deprecated | not used | no |
| `maxTurns` | 2105 | Off by default; ends with `error_max_turns`. | stable | not used | no |
| `maxBudgetUsd` | 2110 | Off by default; `error_max_budget_usd`; includes subagents; can overshoot by one response [docs:agent-sdk/agent-loop]. | stable | not used | maybe |
| `taskBudget` | 2118 | API-side token budget the model sees (`task-budgets-2026-03-13` beta). | @alpha | not used | no |
| `mcpServers` | 2137 | stdio/http/sse/sdk servers (§2.16). | stable | the bridge's own `/mcp` as `type:'http'`, `alwaysLoad:true` (`:24-37`) | maybe |
| `mcpServersDelivery` | 2158 | `'initialize'` (default since 0.3.333) or `'argv'`. | stable | `'initialize'` (`:34`) | no |
| `model` | 2163 | Alias or id. | stable | only a model the person chose (`:60`, `cc/live/settings.ts:63-66`) | core |
| `outputFormat` | 2176 | `{type:'json_schema', schema}` → `result.structured_output` (§2.18). | stable | not used | no |
| `pathToClaudeCodeExecutable` | 2180 | Use this binary instead of the bundled one. | stable | yes, the user's `claude` (`:46`) | core (infra) |
| `permissionMode` | 2195 | Start mode (§2.7). Omitted: `permissions.defaultMode` from settings, else `auto` where that is the default; since CLI 2.1.302 `-p`/SDK start in `default` [docs:permission-modes]. | stable | yes (`:47`) | core |
| `planModeInstructions` | 2202 | Replaces the plan-mode workflow body. | stable | not used | no |
| `allowDangerouslySkipPermissions` | 2207 | Required for bypass (also to switch to it later). | stable | only when allowed (`:48`, `cc/process/bypass.ts:8`) | core (infra) |
| `permissionPromptToolName` | 2212 | Route asks to an MCP tool (`--permission-prompt-tool`). | stable | not used | no |
| `permissionPrompts` | 2221 | `'none'`: nobody answers; asks are denied at once, `canUseTool` never called (CLI 2.1.259+). | stable | not used | no (a phone remote is the approval surface) |
| `plugins`, `pluginDelivery` | 2236, 2251 | Local plugin dirs; `'initialize'` delivery avoids argv length limits (CLI 2.1.261+). | stable | not used (user's installed plugins load from settings) | no |
| `promptSuggestions` | 2273 | One `prompt_suggestion` after each turn's `result`; suppressed on first turn, in plan mode, near the plan limit. | stable | not used (the mapper drops the frame, `cc/mapping/mapper.ts:40`) | maybe |
| `agentProgressSummaries` | 2291 | ~30 s forked summaries on `task_progress.summary`; not a heartbeat. | stable | yes (`:51`) | core |
| `resume` | 2296 | Resume by id. | stable | yes for stored sessions (`:59`, `cc/live/host-launch.ts:50`) | core |
| `sessionId` | 2302 | Choose the UUID of a new session (or of a fork). | stable | yes, new sessions (D2) | core (infra) |
| `resumeSessionAt` | 2310 | Resume only up to a chain UUID (headless only). | stable | not used | maybe (edit-and-resend) |
| `resumeDropsTurn` | 2361 | With `resumeSessionAt`, the prompt UUID of the turn being dropped; the CLI refuses a truncation that would drop anything else (`Resume rejected by --resume-drops-turn:`). | stable | not used | maybe (with the above) |
| `sandbox` | 2421 | Bash sandbox (§2.20). | stable | not used | no |
| `settings` | 2439 | Flag-layer settings: a path or an object. | stable | probe only (`{disableAllHooks:true}`, `cc/process/probe.ts:41`) | no |
| `managedSettings` | 2480 | Restrictive-only policy tier from the parent. | stable | not used | no |
| `settingSources` | 2495 | Omitted = user+project+local (CLI parity); `[]` = isolation. | stable | not used (defaults: the user's own config, by design) | no |
| `skills` | 2518 | Omitted = CLI defaults; `'all'`; list; context filter, not a sandbox. | stable | not used | no |
| `debug`, `debugFile`, `stderr` | 2526-2536 | Debug log and stderr tap. | stable | not used | no |
| `strictMcpConfig` | 2544 | Only `mcpServers` (+ explicit agents' servers). | stable | not used | no |
| `systemPrompt` | 2646 | `string`, `string[]` with `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`, `{type:'custom', prompt, snapshot?}`, `{type:'preset', preset:'claude_code', append?, excludeDynamicSections?, snapshot?}`. **Snapshot (default on where rolled out): the prompt, including `append`, is recorded on the first request and reused on resume until compaction** — a changed `append` does not apply to an existing session. | stable | preset + `append` (`:52-56`) | core (infra) |
| `title` | 2665 | Title for a new session; a resumed session keeps its own. | stable | not used | maybe (name a phone-started session at once) |
| `spawnClaudeCodeProcess` | 2687 | Custom spawn returning a `SpawnedProcess` (`d.ts:10709`, `ChildProcess` satisfies it); `SpawnOptions` has `command, args, cwd, env, signal, initializeTimeoutMs` (`d.ts:10761`). | stable | not used | no (but see §5, restart survival) |

### 2.3 `Query`: the public control methods

`Query extends AsyncGenerator<SDKMessage, void>` (`d.ts:3248`). All of these need streaming input.

| Method | d.ts | What it does (gotchas) | Stab. | Broski | Phone |
| --- | --- | --- | --- | --- | --- |
| `interrupt()` | 3262 | Ends the current turn. On CLIs with `interrupt_receipt_v1` it resolves to `{ still_queued: string[]; cancelled?: string[] }` (`d.ts:5276-5292`). The runtime also takes `{ cancelQueued?: boolean }` (`mjs: interrupt(e)` sends `cancel_queued`), which the d.ts does not declare (issue #516). Interrupt kills background tasks unless `perTaskStopAffordance`. | stable (option undeclared) | Stop: `interruptQuery(query, {cancelQueued:true})` with a 5 s deadline, then kill (`cc/live/abort.ts:57`, `cc/sdk/interrupt.ts`) | core |
| `setPermissionMode(mode)` | 3274 | Mode change; resolves with the mode in effect (new in 0.3.332). | stable | yes (`cc/live/settings.ts:144`) | core |
| `setMcpPermissionModeOverride(server, 'default'\|'auto'\|null)` | 3291 | Tighten-only per-server override. | stable | not used | no |
| `setModel(model?)` | 3304 | Next request; no arg = Claude Code's default, not your `model`; unsupported model in auto drops the session to `default` with a `status` frame [docs:agent-sdk/permissions]. | stable | yes (`cc/live/settings.ts:102`) | core |
| `setMaxThinkingTokens(n\|null, display?)` | 3331 | — | deprecated | not used | no |
| `applyFlagSettings(partial)` | 3365 | Merge into the flag layer mid-session; `null` clears; `effortLevel` accepts `'max'`; rejects on a value that would discard the layer. | stable | `({effortLevel})` (`cc/live/settings.ts:124`) | core |
| `updateSettings(source, settings)` | 3380 | Write a settings file through the CLI's writer: `localSettings: outputStyle`, `userSettings: effortLevel` only. | stable | not used | no |
| `initializationResult()` | 3389 | Cached initialize answer: `commands`, `agents`, `output_style`, `available_output_styles`, `models`, `account`, `*_applied`, `claude_code_version`, `fast_mode_state` (`d.ts:5181`). | stable | catalogue + probe (`cc/live/process-slot.ts:104`, `cc/process/probe.ts:78`) | core (infra) |
| `reinitialize()` | 3415 | Re-send `initialize` to a running CLI "after a transport gap (e.g. reattaching to a daemon ...)": pending `can_use_tool`/`request_user_dialog` are redelivered; hooks re-registered. CLI 2.1.195+ [docs:agent-sdk/typescript]. | stable | not used | maybe (restart survival, §5) |
| `supportedCommands()` / `supportedModels()` / `supportedAgents()` | 3422-3434 | Slash commands, `ModelInfo[]` (`d.ts:1556`: `supportedEffortLevels`, `supportsAutoMode`, `supportsFastMode`, `resolvedModel`), agents. | stable | not used (reads `initializationResult()` instead) | core (data) |
| `mcpServerStatus()` | 3440 | `McpServerStatus[]`: `connected/failed/needs-auth/pending/disabled`, tools, `source` (`d.ts:1391`). | stable | not used | maybe (show "needs auth") |
| `getContextUsage({detail})` | 3451 | `/context` breakdown; `'summary'` avoids token-count calls. | stable | after each run, `'summary'` (`cc/live/context-after-run.ts:26`) | core |
| `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({skipBehaviors})` | 3471 | `/usage` data: session totals, `subscription_type`, `rate_limits` (5h, 7d, per-model windows with `utilization`, `resets_at`) (`d.ts:4764-4867`). | EXPERIMENTAL | not used: on a fresh process it answers no windows, after a turn only that response's (the plan meter takes `rate_limit_event`, `bridge/usage/claude-plan.ts`) | core (data); see §6 |
| `readFile(path, {maxBytes, encoding})` | 3495 | Read through the session's Read permission rules; `null` on denial. | stable | not used (workspace host reads files) | no |
| `reloadPlugins({holdOnCacheImpact, addPlugins, refuseIfBusy})` | 3529 | Reload, optionally add plugins (absolute paths). | stable | not used | no |
| `reloadSkills()` | 3539 | Refreshed skill list. | stable | probe (`cc/process/probe.ts:67`) | no |
| `reloadOutputStyles()` | 3549 | — | stable | not used | no |
| `accountInfo()` | 3555 | `email`, `organization`, `subscriptionType`, `apiProvider` (`d.ts:25-35`). | stable | not used | maybe (show the plan) |
| `rewindFiles(userMessageId, {dryRun})` | 3564 | §2.19. | stable | not used | maybe |
| `seedReadState(path, mtime)` | 3577 | Pre-seed Read state so Edit doesn't fail after a snip. | stable | not used | no |
| `reconnectMcpServer(name)` / `toggleMcpServer(name, on)` | 3595, 3603 | — | stable | not used | maybe |
| `readMcpResource(server, uri)` | 3616 | MCP Apps `ui://` resource for a host that renders tool widgets; untrusted HTML. | @alpha | not used | no |
| `setMcpServers(record)` | 3654 | Replace dynamically managed servers (settings/plugin servers exempt). | stable | not used | no |
| `streamInput(iterable)` | 3661 | Feed more user messages. | stable | not used (the inbox iterable is the prompt) | no |
| `stopTask(taskId)` | 3666 | Stop one background task; `task_notification` `stopped` follows. | stable | not used | core candidate (§6) |
| `backgroundTasks(toolUseId?)` | 3681 | Ctrl+B: background one or all foreground tasks; throws if background tasks are disabled. | stable | not used | maybe |
| `close()` | 3690 | Kill the process and everything in flight. | stable | yes (`cc/live/host-process.ts:36`) | core (infra) |

Starting faster: `startup({options, initializeTimeoutMs})` → `WarmQuery { query(prompt), close() }` (`d.ts:10801`,
`d.ts:11200`) spawns and initializes ahead of the prompt ("~20x faster" first query, SDK-CL 0.2.89); `prewarm()`
(@alpha, `d.ts:3121`) parks a ~230-260 MB spare before the folder is known and binds it with
`SpareProcess.claim({prompt, options: ClaimOptions})` (`d.ts:10623`, `ClaimOptions` `d.ts:361-416`); many claims can be
refused (`claimed` rejects) and the host must fall back to `query()`. Broski: neither used. Phone: `maybe` — the
first reply after "new session" on the phone is where start-up latency shows.

### 2.4 Runtime-only `Query` methods (internal, not in the d.ts)

The 0.3.336 runtime class has 114 methods; these are callable on a `Query` today but stripped from the types, so they
can change in any release (`mjs`, class holding `async enableRemoteControl(`). Listed because several are exactly what
Claude's own apps use for a remote UI.

| `mjs` method | Wire request | Purpose (from the call shape) | Phone |
| --- | --- | --- | --- |
| `enableRemoteControl(enabled, name?, {reattachSessionId, keepSessionOnExit, workSecret, refreshWorkSecret})` | `remote_control` | Turn Remote Control on for this SDK session; returns `{session_url, connect_url, environment_id, bridge_epoch, bridge_session_id}` per issue #460 (UNCONFIRMED beyond that issue). | no (competes, §2.25) |
| `askSideQuestion(question, {history})` | `side_question` | `/btw`: answer a side question from the running context without a turn; progress via `control_request_progress` (`d.ts:5745`). | maybe |
| `getTaskOutput(taskId)` | `get_task_output` | Last 8 KiB of a background shell/Monitor task (`d.ts:4712-4750`). | maybe |
| `cancelAsyncMessage(uuid)` / `updateQueuedMessage(uuid, …)` / `sendQueuedNow(uuid)` | `cancel_async_message`, `update_queued_message`, `interrupt{send_now}` | Withdraw, edit or push a queued send. | maybe (Broski keeps its own queue, D9) |
| `listPermissionRules()` | `list_permission_rules` | `/permissions` data with source and editability (`d.ts:5301-5575`). | no |
| `getSettings()`, `getHooksListing()`, `getStatus()`, `getPlan()`, `exportConversation()` | `get_settings`, `get_hooks_listing`, `get_status`, `get_plan`, `export_conversation` | Read-only panels. `getPlan` returns the current plan. | maybe (`getPlan`) |
| `setCwd(path, {trustAccepted, trustedDirectory, by})` | `set_cwd` | Move the session's folder. | no |
| `claimSession(…)` | `claim_session` | The spare-claim path of `prewarm()`. | no |
| `generateSessionTitle(description, {persist})` | `generate_session_title` | Haiku-class title. | maybe |
| `mcpAuthenticate(server, redirectUri, {redirectUriOnly})`, `mcpSubmitOAuthCallbackUrl`, `mcpClearAuth`, `claudeAuthenticate`, `claudeOAuthCallback` | `mcp_authenticate`, … | Drive an MCP server's OAuth (and Claude login) from the host. | maybe (an MCP server in `needs-auth`) |
| `enableChannel(server)`, `decideHeldPeerMessage`, `setPeerDelivery` | `channel_enable`, … | Channels and cross-session messages (§2.27). | no |
| `setPromptSuggestionsPaused`, `notePromptDraftActivity`, `dictate`, `submitFeedback`, `launchUltrareview`, `getChromeDialog`… | various | Desktop/IDE UI plumbing. | no |
| `shutDownForHostClosing()` | `end_session` | Ask the CLI to end the session cleanly. | no |

Rule for Broski: do not build on these without a pinned-version test that fails when one disappears; prefer filing for
the public type (as #460 and #516 do).

### 2.5 The control protocol on the wire

Everything the CLI writes in stream-json is one `StdoutMessage` per line (`d.ts:10817`): the `SDKMessage` union plus
`control_request`, `control_response`, `control_cancel_request` and `keep_alive` (`d.ts:5727-5792`, `d.ts:4341`,
`d.ts:6066`). Either side may originate requests; each gets exactly one response; a requester may withdraw one with
`control_cancel_request` (`d.ts:4339-4350`).

CLI → host requests: `can_use_tool` (`d.ts:5476`, fields `tool_name`, `input`, `permission_suggestions`,
`blocked_path`, `decision_reason`, `decision_reason_type`, `classifier_approvable`, `suppress_always_allow_rule`,
`default_to_no`, `matched_ask_rule`, `title`, `display_name`, `description`, `tool_use_id`, `agent_id`,
`requires_user_interaction`), `hook_callback` (`d.ts:5975`), `elicitation` (`d.ts:4355`), `request_user_dialog`
(`d.ts:5765`), `mcp_message` (`d.ts:5381`).

Host → CLI requests (subtype, d.ts): `initialize` 5071, `interrupt` 5258, `set_permission_mode` 5851, `set_model` 5838,
`set_max_thinking_tokens` 5829, `apply_flag_settings` 4314, `update_settings` 5883, `get_settings` 4705,
`get_context_usage` 4399, `get_usage` 4752, `get_session_cost` 4698, `get_task_output` 4712, `get_hooks_listing` 4549,
`list_models` 5294, `list_permission_rules` 5301, `get_binary_version` 4392, `file_suggestions` 4384 (`@`-mention
autocomplete), `read_file` 5576, `rewind_files` 5792, `seed_read_state` 5801, `register_repo_root` 5621,
`reload_plugins` 5646, `reload_skills` 5696, `reload_output_styles` 5632, `rename_session` 5710, `set_color` 5810,
`set_has_subscribers` 5818, `stop_task` 5875, `background_tasks` 4322, `cancel_async_message` 4333, `mcp_status` 5448,
`mcp_set_servers` 5435, `mcp_reconnect` 5427, `mcp_toggle` 5467, `mcp_call` 5318 (call an MCP tool with no model turn,
optionally permission-checked), `mcp_read_resource` 5393.

The **`initialize` response** lists in-flight asks so a client joining a running process can re-show them:
`pending_permission_requests` (always present on CLI 2.1.268+), `pending_user_dialog_requests`,
`pending_elicitation_requests` (`d.ts:461-483`). This is the hook the SDK's `reinitialize()` uses and the basis of any
"reattach" design (§5).

Capabilities for feature detection come on `system/init.capabilities` (`d.ts:6951`): `interrupt_receipt_v1`,
`interrupt_cancel_queued_v1`, `ask_user_question_unanswered_v1`, `reload_plugins_refuse_if_busy_v1`, and others named in
field docs (`mcp_call_soft_error_result_v1`, `mcp_call_check_permissions_v1`, `mcp_read_resource_v1`,
`mcp_tool_ui_meta_v1`, `lifecycle_wakeup_source_v1` per SDK-CL 0.3.307). Broski should gate on these, not on versions.

### 2.6 Every `SDKMessage` variant

The union (`d.ts:6135`) has 40 members; "Consumers should ignore types and subtypes they do not recognize: the set grows
over time." Two more frame kinds reach the stream but are **not** in `SDKMessage`, only in `StdoutMessage`
(`d.ts:10817`): `SDKActiveGoalMessage` (`type:'active_goal'`, `d.ts:3995`, the `/goal` indicator) and
`SDKKeepAliveMessage`. Broski's
dispatcher is `cc/mapping/mapper.ts:21-49`; system subtypes are in `cc/mapping/system-frames.ts:51-99`.

| `type` / `subtype` | d.ts | Carries | Broski | Phone |
| --- | --- | --- | --- | --- |
| `assistant` | 4035 | One API message per completed content block (shared `message.id`); `parent_tool_use_id`, `agent_id`, `user_message_uuid(s)`, `resume_reason`, `supersedes` (remove named messages), `aborted`, `context_usage`, `usage_report`, `error` (`SDKAssistantMessageError` `d.ts:4128`) | mapped (`cc/mapping/assistant.ts:61`) | core |
| `user` | 7262 | Tool results (`tool_use_result` = structured tool output), prompts; fields `priority`, `origin`, `shouldQuery`, `isSynthetic`, `client_composed`, `uuid`, `pasted_content`, `inline_pastes` | mapped (`cc/mapping/user-input.ts:88`) | core |
| `user` with `isReplay` (`SDKUserMessageReplay`) | 7374 | Echo of a sent prompt (with `replay-user-messages`) | ignored | no |
| `result` `success` / `error_*` | 6608, 6508 | Turn end: `duration_ms`, `num_turns`, `result`, `stop_reason`, `total_cost_usd` (running), `usage` (main loop, this turn), `modelUsage` (whole tree, running), `permission_denials`, `queued_turn_count`, `terminal_reason` (`d.ts:10965`), `structured_output`, `startup_failure_reason`, `errors`, `credential_expires_at`, `fast_mode_state` | mapped (`cc/mapping/result.ts:14`, `cc/mapping/outcome.ts:93-105`) | core |
| `stream_event` | 6306 | Raw API stream events; main thread only; `ttft_ms`, `user_message_uuid` | mapped (`cc/mapping/stream-blocks.ts:16`) | core |
| `system/init` | 6868 | Per turn: model, cwd, tools, mcp_servers, permissionMode, slash_commands, `terminal_slash_commands` ("Phone/remote UIs should hide these"), skills, plugins, `plugin_errors`, `effort`, `view_mode`, `fast_mode_state`, `capabilities` | mapped (`cc/live/frame-handler.ts:93-98`); `terminal_slash_commands` honoured (`cc/commands.ts:10`) | core |
| `system/status` | 6849 | `status: 'compacting'\|'requesting'\|null`, `permissionMode`, `compact_result` | mapped (`cc/mapping/compaction.ts:77`) | core |
| `system/compact_boundary` | 4192 | `trigger`, `pre_tokens`, `post_tokens`, preserved segment | mapped | core |
| `system/api_retry` | 4012 | `attempt`, `max_retries`, `retry_delay_ms`, `error_status`, `error`, `no_response` | mapped (`cc/mapping/retry.ts:68`) | core |
| `system/session_state_changed` | 6792 | `idle`/`running`/`requires_action`; "'idle' ... authoritative turn-over signal". Opt-in env `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` (SDK-CL 0.2.83) | mapped (`cc/live/frame-handler.ts:90`), env set (`cc/process/env.ts:17`) | core |
| `system/task_started` / `task_progress` / `task_updated` / `task_notification` | 7064, 7030, 7113, 6979 | Background/sub tasks: `task_id`, `run_id`, `task_type`, `subagent_type`, `is_backgrounded`, `parent_task_id`, `summary`, `usage`, `last_tool_name`; notification `status` `completed\|failed\|stopped`, `output_file`, `duration_ms` | mapped (`cc/mapping/tasks.ts:58`) | core |
| `system/background_tasks_changed` | 4143 | Level signal: full set of live tasks, replace semantics, snapshot after a repeated `initialize` | mapped (`cc/mapping/tasks.ts:81`) | core |
| `system/commands_changed` | 4183 | Replace the slash-command list | handled (`cc/live/frame-handler.ts:102-107`) | core |
| `system/elicitation_complete` | 5925 | URL elicitation finished | withdraws the ask (D16) | core |
| `system/permission_denied` | 6344 | Auto-denied without a prompt (classifier, dontAsk, deny rule); `decision_reason_type` | mapped (`cc/mapping/system-frames.ts:56`) | core |
| `system/notification` | 6289 | REPL-style notice (`key`, `text`, `priority`, `timeout_ms`); fast-mode credit rejections arrive here [docs:fast-mode] | mapped | maybe |
| `system/informational` | 6032 | Plain banner (`level`, `tag`), hook feedback, warnings | mapped | maybe |
| `system/local_command_output` | 6073 | Output of local slash commands (`/usage`, …) | mapped | core |
| `system/model_refusal_fallback` / `model_refusal_no_fallback` | 6232, 6272 | Refusal retried on a fallback model (`retracted_message_uuids`) or not | mapped | maybe |
| `system/hook_started` / `hook_progress` / `hook_response` | 6015, 5984, 5999 | Hook lifecycle (`includeHookEvents`) | "shows nothing" | no |
| `system/thinking_tokens` | 7141 | Live thinking-token estimate in redacted thinking | shows nothing | maybe (a "thinking…" counter) |
| `system/memory_recall` | 6109 | "Recalled from memory" | shows nothing | no |
| `system/files_persisted` | 5935 | Remote file uploads | shows nothing | no |
| `system/control_request_progress` | 5745 | Progress of a `side_question` | shows nothing | no |
| `system/plugin_install` | 6440 | Headless plugin install progress | mapped | no |
| `system/mirror_error` | 6215 | `SessionStore.append` failed and the batch was dropped | mapped | no |
| `system/worker_shutting_down` | 7470 | Graceful teardown reason (`host_exit`, `remote_control_disabled`) | mapped | no |
| `system/session_writes_lost` | 6804 | Disk full / quota: transcript lines lost | mapped | maybe |
| `system/auth_status` (`type:'auth_status'`) | 4130 | Login progress | explicitly empty | maybe |
| `tool_progress` | 7154 | Heartbeat for a running tool: `elapsed_time_seconds`, `description`, `subagent_type` | mapped (`cc/mapping/tool-calls.ts:82`) | core |
| `tool_use_summary` | 7177 | One-line summary of preceding tool calls | explicitly empty | maybe (collapsed tool rows) |
| `rate_limit_event` | 6465 | `SDKRateLimitInfo` (`d.ts:6479`): `status` `allowed\|allowed_warning\|rejected`, `resetsAt`, `rateLimitType`, `utilization`, overage fields | the `rate_limit` extension (`cc/mapping/extension-frames.ts:19-26`) | core |
| `prompt_suggestion` | 6454 | Predicted next prompt | explicitly empty | maybe |
| `conversation_reset` | 5895 | `/clear`, plan exit, etc.: new conversation id | handled in the frame handler, ignored by the mapper (`cc/live/frame-handler.ts:78-80`) | core |
| `keep_alive` (StdoutMessage only) | 6066 | Liveness heartbeat, ignore | — | no |
| `active_goal` (StdoutMessage only) | 3995 | `/goal` condition, iterations, last reason, or `null` when cleared | not handled | maybe (show an active goal) |

Not in the union but on the wire and used by Broski: **`command_lifecycle`** (queued/started/cancelled/refused per sent
uuid; `cc/sdk/lifecycle.ts:11-18`, `cc/live/frame-handler.ts:143-161`) and the `user` frame's **`tool_result_meta`**
(D18, `cc/mapping/result-meta.ts`). Both are internal; the 0.3.336 d.ts names neither (grep finds no `command_lifecycle`
type). They are a pin risk.

### 2.7 Permissions and modes

**Evaluation order** (fixed): hooks → deny rules → ask rules → permission mode → allow rules → `canUseTool`
[docs:agent-sdk/permissions]. A hook `allow` does not skip deny or ask rules; deny rules hold even in bypass; ask rules
reach the callback even in bypass; auto-approved calls never reach `canUseTool` (audit them with `PreToolUse`).
`AskUserQuestion` and MCP tools with `_meta["anthropic/requiresUserInteraction"]` always reach the callback (denied in
`dontAsk`).

**Modes** (`PermissionMode`, `d.ts:2727`): `default` (Manual; `manual` is an alias in the CLI), `acceptEdits`, `plan`,
`dontAsk`, `auto`, `bypassPermissions`.

| Mode | What it does | Gotchas | Broski | Phone |
| --- | --- | --- | --- | --- |
| `default` | Asks through `canUseTool` | Since CLI 2.1.302 the SDK/`-p` start here when nothing sets a mode [docs:permission-modes] | offered (`cc/modes.ts`, D13) | core |
| `acceptEdits` | Auto-approves Edit/Write/NotebookEdit plus `mkdir touch rm rmdir mv cp sed` inside working dirs | Not outside scope, protected paths, critical-path removals; **does not approve MCP tools** [docs:agent-sdk/mcp] | offered | core |
| `plan` | Read-only planning; edits reach `canUseTool` even with an allow rule; ends with `ExitPlanMode` | `useAutoModeDuringPlan` (default on) lets the classifier review shell/web in plan; plan wins over a subagent's `acceptEdits` | offered, plan approval chooses the next mode (D17) | core |
| `auto` | A classifier model approves/denies; prompts through `canUseTool` when it cannot decide | Model gate (Opus 4.6+, Sonnet 4.6+, Haiku 5.5, Fable); pauses after 3 blocks in a row or 20 total; an unsupported `setModel()` drops to `default` with a `status` frame; project settings cannot set it [docs:permission-modes]. Classifier: "a portion of the transcript plus the pending action" go to Anthropic. Engineering write-up: https://www.anthropic.com/engineering/claude-code-auto-mode (2026-03-25, found by search, not read in full) | offered only when a model `supportsAutoMode` | core |
| `dontAsk` | Never prompts; denies what isn't pre-approved | `canUseTool` never called | offered | no (a phone remote exists to answer) |
| `bypassPermissions` | Skips checks (deny rules and ask rules still apply) | Needs `allowDangerouslySkipPermissions`; refuses root outside a sandbox; never applied to subagents (2.1.267+) | offered when allowed (`cc/process/bypass.ts`) | maybe |

**`canUseTool`** (`d.ts:246-349`): `(toolName, input, options) => Promise<PermissionResult | null>`. `options` carries
`signal`, `suggestions: PermissionUpdate[]`, `blockedPath`, `mcpServer {name, source}` ("Key trust decisions on
`source`"), `decisionReason`, `title` ("Full permission prompt sentence ... Use this as the primary prompt text"),
`displayName`, `description`, `defaultToNo` ("open the prompt on its decline option"), `suppressAlwaysAllowRule` ("must
not offer a persistent 'don't ask again'"), `toolUseID`, `agentID`, `requestId`, `matchedAskRule`. Return `null` only
after answering out of band; "permission prompts have no park deadline" — the CLI waits forever.

**`PermissionResult`** (`d.ts:2752-2764`): `{behavior:'allow', updatedInput?, updatedPermissions?, toolUseID?,
decisionClassification?}` or `{behavior:'deny', message, interrupt?, toolUseID?, decisionClassification?}`. Before CLI
2.1.207 an allow without `updatedInput` was rejected [docs:agent-sdk/user-input].

**`PermissionUpdate`** (`d.ts:2771-2798`): `addRules`/`replaceRules`/`removeRules` (`rules: {toolName, ruleContent?}[]`,
`behavior: allow|deny|ask`), `setMode`, `addDirectories`/`removeDirectories`; **destinations**
(`d.ts:2800`): `userSettings` (`~/.claude/settings.json`), `projectSettings` (`.claude/settings.json`), `localSettings`
(`.claude/settings.local.json`), `session` (this process only), `cliArg`. Echo a `suggestions` entry back to implement
"always allow" [docs:agent-sdk/user-input].

**Rule syntax** [docs:permissions]: `Tool` or `Tool(specifier)`; `Bash(npm run build)` exact, `Bash(git log *)` prefix
(`:*` suffix is the old spelling; compound commands are split on `&& || ; | |& &` and every part must match; wrappers
like `timeout`, `nohup` are stripped); `Read(./.env)`, `Edit(//abs/path)`, `~/`, `/` = relative to the settings file;
`WebFetch(domain:example.com)`; `mcp__server__tool`, `mcp__server__*` (allow rules need the literal prefix); `Agent(Explore)`;
`Skill(skill:name)`; parameter matching for deny/ask `Tool(param:value)`; `Cd(path)`. Precedence deny → ask → allow.

Example (the Broski-shaped callback):

```ts
const canUseTool: CanUseTool = async (toolName, input, o) => {
  const answer = await askThePhone({ title: o.title, body: o.description, toolName, input,
    alwaysOptions: o.suppressAlwaysAllowRule ? [] : o.suggestions, defaultNo: o.defaultToNo, signal: o.signal });
  return answer.allow
    ? { behavior: "allow", updatedInput: input, updatedPermissions: answer.always ? o.suggestions : undefined,
        decisionClassification: answer.always ? "user_permanent" : "user_temporary" }
    : { behavior: "deny", message: answer.words ?? "The user doesn't want to proceed with this tool use.",
        decisionClassification: "user_reject" };
};
```

| Capability | Broski today | Phone |
| --- | --- | --- |
| `canUseTool` with `title`/`description`/`defaultToNo`/`suppressAlwaysAllowRule`/`requiresUserInteraction` | yes: ask desk `cc/ui/desk.ts`, options `cc/ui/permission-options.ts`, title from `options.title` (`cc/ui/permission.ts:49`), `defaultToNo` (`:44`), `requiresUserInteraction` read with an `in` check (`:72-73`) | core |
| `decisionClassification` | `user_permanent` on always-allow (`cc/ui/permission.ts:109`) | core |
| `decision_reason_type` / `classifier_approvable` | **not on the SDK callback** (issue #515, open); on the wire only | maybe |
| `setPermissionMode` | yes (D13) | core |
| `permissionPromptToolName`, `permissionPrompts:'none'` | not used | no |
| `setMcpPermissionModeOverride`, per-tool `permission_policy` on SDK MCP servers (`d.ts:1355-1358`) | not used | no |
| `SDKPermissionDeniedMessage` (auto-denials) | mapped | core |
| `filterEscalatingDefaultMode` + `resolveSettings` for the start mode | yes (`cc/permission-modes.ts:57-59`) | core |
| Auto-mode `autoMode` settings block (`environment`, `allow`, `soft_deny`, `hard_deny`, `classifyAllShell`) [docs:auto-mode-config] | not used | no |
| `PostToolUse.classifierContext` (host-asserted user intent for the classifier, `d.ts:2915-2921`) | not used | no |

Open defects that bite a remote approval UI (issue titles from the tracker; bodies not verified): #470 "canUseTool has no
configurable timeout and the control channel never reconnects after one fires"; #493 Write/Edit inside cwd
auto-approved without consulting `canUseTool` in `acceptEdits` and `default` (security label); #515 above.

### 2.8 Asking the person: AskUserQuestion, ExitPlanMode, elicitation, dialogs

| Ask | How it reaches the host | Shape | Gotchas | Broski | Phone |
| --- | --- | --- | --- | --- | --- |
| **AskUserQuestion** (built-in tool) | `canUseTool('AskUserQuestion', input)` | input `questions[]` (1-4), each `question`, `header` (≤12 chars), `options` (2-4: `label`, `description`, `preview?`), `multiSelect` (`tools.d.ts:1135`); answer `{behavior:'allow', updatedInput:{questions, answers:{[questionText]: label \| labels joined ", "}, response?, annotations?}}` | Not available in subagents; if you pass `tools`, include it; free text = an "Other" choice with the typed text; `annotations[q].unanswered: 'skipped'\|'replied_in_chat'\|'dismissed'` only to a CLI with `ask_user_question_unanswered_v1` [docs:agent-sdk/user-input], `tools.d.ts:4172` | `questions` interaction (`cc/ui/questions.ts`, D15) | core |
| **ExitPlanMode** | `canUseTool('ExitPlanMode', input)` | `input.plan`, `planFilePath`; `allowedPrompts?` deprecated (`tools.d.ts:843`); approve with `updatedPermissions:[{type:'setMode', mode, destination:'session'}]` | Rejecting keeps plan mode | `plan_approval` (`cc/ui/plan.ts`, D17) | core |
| **MCP elicitation** | `onElicitation(request, {signal, requestId})` (`d.ts:1660`) | `ElicitationRequest` (`d.ts:799-818`): `serverName`, `message`, `mode: 'form'\|'url'`, `url`, `elicitationId`, `requestedSchema`, `title/displayName/description` from `_meta['anthropic/permissionDisplay']`; answer MCP `ElicitResult {action:'accept'\|'decline'\|'cancel', content?}` | Without the callback (and no hook), elicitations are **declined automatically** (`d.ts:1929`); `elicitation_complete` closes URL mode; `property_order` preserves field order on the wire (`d.ts:4364`) | form/confirm (`cc/ui/elicitation.ts`, D16) | core |
| **User dialogs** | `onUserDialog(request)` + `supportedDialogKinds` (`d.ts:1682`, `d.ts:11129-11156`) | `{dialogKind, payload, toolUseId?}` → `{behavior:'completed', result}` or `{behavior:'cancelled'}` (CLI applies the dialog's default) | Undeclared kinds are never sent; unanswered ones end at `dialogExpiry` (default 5 m) and resolve to "its safe no-action default" (`d.ts:10229-10231`) | not used | maybe |
| **Elicitation / ElicitationResult hooks** | `hooks.Elicitation`, `hooks.ElicitationResult` (`d.ts:777-845`) | auto-accept/decline or override the answer | Would answer for the person — against Broski's rule | not used | no |

Related settings that **answer for the person** and must stay off for Broski's sessions: `askUserQuestionTimeout`
(`'60s'\|'5m'\|'10m'\|'never'`: "the Claude desktop and web apps ... may move on from some unanswered ones after a wait
... In sessions that read this setting, only 'never' stops the apps from moving on", `d.ts:10225-10227`) and
`dialogExpiry` (forwarded dialogs and held cross-session messages, default 5 m, `CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS`
overrides, `d.ts:10229-10231`). Remote Control documents the same: "Claude Code keeps forwarded permission prompts and
`AskUserQuestion` questions open until you answer them. Some other forwarded dialogs ... close after five minutes"
([docs:remote-control], limitations). `canUseTool` itself has no deadline (`d.ts:240-245`).

### 2.9 Hooks

Two kinds run side by side: **programmatic** callbacks in `Options.hooks` (`Partial<Record<HookEvent,
HookCallbackMatcher[]>>`, `d.ts:1908`; matcher `{matcher?, hooks: HookCallback[], timeout?, onFailure?}`,
`d.ts:1058-1078`) and **settings-file** hooks (`command`, `http`, `mcp_tool`, `prompt`, `agent`) from the setting
sources [docs:agent-sdk/hooks], [docs:hooks]. Matchers match **tool names**, not paths. `onFailure: 'block'` (SDK
0.3.317+) blocks the guarded action when a callback throws or returns invalid output; ignored on Stop, SubagentStop,
TaskCompleted, TeammateIdle. Output: `SyncHookJSONOutput {continue?, suppressOutput?, stopReason?, decision?,
systemMessage?, terminalSequence?, reason?, hookSpecificOutput?}` (`d.ts:10894`) or `{async:true, asyncTimeout?}`
(cannot block). Default timeouts: 600 s (command/http/mcp_tool), 30 s prompt, 60 s agent; 30 s for UserPromptSubmit and
model-switch events; 10 s MessageDisplay; SessionEnd 1.5 s [docs:hooks].

```ts
hooks: { PreToolUse: [{ matcher: "Bash", onFailure: "block", hooks: [async (input) => {
  const cmd = (input as PreToolUseHookInput).tool_input as { command: string };
  return /rm -rf \//.test(cmd.command)
    ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny",
        permissionDecisionReason: "blocked by host policy" } }
    : {};
}]}]}
```

Every event in `HOOK_EVENTS` (`d.ts:1046`), 35 in 0.3.336:

| Event | Input (beyond `session_id, transcript_path, cwd, prompt_id?, permission_mode?, agent_id?, agent_type?, effort?`, `d.ts:193-219`) | Output it may return | Phone use |
| --- | --- | --- | --- |
| `PreToolUse` | `tool_name, tool_input, tool_use_id, mcp_server?` (`d.ts:3025`) | `permissionDecision: allow\|deny\|ask\|defer`, `permissionDecisionReason`, `updatedInput`, `additionalContext` (`d.ts:3033`); precedence deny > defer > ask > allow | `defer` (see below) is the one restart-relevant output |
| `PostToolUse` | `tool_response, duration_ms?` (`d.ts:2902`) | `additionalContext`, `updatedToolOutput`, `classifierContext` | no |
| `PostToolUseFailure` | `error, is_interrupt?` (`d.ts:2883`) | `additionalContext` | no |
| `PostToolBatch` | `tool_calls[]` once per batch (`d.ts:2866`) | `additionalContext` | no |
| `PermissionRequest` | `tool_name, tool_input, permission_suggestions?, mcp_server?` (no `tool_use_id`) (`d.ts:2729`) | `decision {behavior:'allow', updatedInput?, updatedPermissions?} \| {behavior:'deny', message?, interrupt?}` (`d.ts:2739`) | **core: Broski's terminal path** |
| `PermissionDenied` | `reason` (`d.ts:2710`) | `retry?` ("make the refused call again only if you asked for that call", CC-CL 2.1.331) | maybe (notify) |
| `Notification` | `message, title?, notification_type` (`d.ts:1638`); types `permission_prompt` (SDK: after ~6 s), `idle_prompt`, `auth_success`, `elicitation_*`, `agent_needs_input`, `agent_completed`, `quota_auto_resume_*`, `plugin_notification` [docs:hooks] | `additionalContext` | maybe (terminal sessions' "needs you" signal) |
| `UserPromptSubmit` | `prompt, source?` (`d.ts:11174`) | `additionalContext`, `sessionTitle`, block with `suppressOriginalPrompt` | no |
| `UserPromptExpansion` | slash-command expansion (`d.ts:11156`) | `additionalContext` | no |
| `SessionStart` | `source: startup\|resume\|clear\|compact\|fork`, `model?`, `session_title?`, cache info (`d.ts:7559`) | `additionalContext`, `initialUserMessage`, `sessionTitle`, `watchPaths`, `reloadSkills` (`d.ts:7583`) | no (issue #465: programmatic SessionStart never fires with streaming input) |
| `SessionEnd` | `reason: ExitReason` (`d.ts:7498`, `d.ts:849`) | — | no |
| `Stop` | `stop_hook_active, last_assistant_message?, background_tasks?, session_crons?` (`d.ts:10826`) | `decision:'block'`+`reason` or `additionalContext` keeps working (cap 8, `CLAUDE_CODE_STOP_HOOK_BLOCK_CAP`) | maybe (terminal "done" signal) |
| `StopFailure` | `error, error_details?` (`d.ts:10819`) | — | maybe |
| `Interrupt` (new) | `source, reason, via?` (`d.ts:1178`) | ignored | maybe (terminal watch) |
| `SubagentStart` / `SubagentStop` | `agent_id, agent_type`; stop adds `agent_transcript_path, last_assistant_message?` (`d.ts:10853-10889`) | `additionalContext` | no |
| `PreCompact` / `PostCompact` | `trigger, custom_instructions` / `compact_summary` (`d.ts:2932`, `d.ts:2808`) | — | no |
| `PreModelSwitch` / `PostModelSwitch` | `from_model, to_model, requested_model, source, context_tokens, prompt_cache_warm, cache_ttl, estimated_cache_write_usd, pricing` (`d.ts:2817-2983`) | pre: `permissionDecision` (headless refuses `ask`) | maybe (warn "switching model re-caches ~$X") |
| `Setup` | `trigger` (`d.ts:10577`) | `additionalContext` | no |
| `TeammateIdle`, `TaskCreated`, `TaskCompleted` | team/task fields (`d.ts:10929-10963`) | block via exit 2 | no |
| `Elicitation`, `ElicitationResult` | see §2.8 | accept/decline/override | no |
| `ConfigChange` | `source, file_path?` (`d.ts:418`) | — | no |
| `WorktreeCreate` / `WorktreeRemove` | `name` / `worktree_path` (`d.ts:11213-11231`) | `worktreePath` | no |
| `InstructionsLoaded` | `file_path, memory_type, load_reason` (`d.ts:1165`) | — | no |
| `CwdChanged`, `FileChanged`, `DirectoryAdded` | paths (`d.ts:712`, `861`, `755`) | `watchPaths` | no |
| `MessageDisplay` | streamed display lines (`d.ts:1518`) | `displayContent` (display only) | no |
| `PreSkillShellCommand` (new) | §1 item 3 | `permissionDecision` | no |

**HTTP hooks** (settings files only): `{type:'http', url, headers, allowedEnvVars, onFailure}`; POST of the event JSON;
2xx JSON body parsed like a command hook's output; non-2xx = non-blocking error; gated by `allowedHttpHookUrls` and
`httpHookAllowedEnvVars` when defined [docs:hooks]. **Broski:** the terminal path installs a `PermissionRequest` HTTP
hook into `<CLAUDE_CONFIG_DIR|~/.claude>/settings.json` (`cc/terminal/hook-install.ts:65`, file mode `0o600` `:21`,
handler shape `cc/terminal/hook-settings.ts:107-119`, `type: "http"` `:111`), extends `allowedHttpHookUrls` only when the
list exists (`cc/terminal/hook-settings.ts:45-51`), and receives it at `/cc-terminal-hook`.

**`defer`** (PreToolUse): "only with `-p` and a single tool call in the turn; ends the turn with `stop_reason:
'tool_deferred'` and `deferred_tool_use` (`id`, `name`, `input`). Resume with `claude -p --resume <session-id>` plus the
same permission host" [docs:hooks]; [docs:agent-sdk/user-input] recommends it when "the user may respond later than the
process can stay running". `TerminalReason` includes `tool_deferred`, `tool_deferred_unavailable` (`d.ts:10965`);
`SDKDeferredToolUse {id, name, input}` (`d.ts:5916`). Issue #474: with two parallel calls under defer only the last runs
after resume. `CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME` (CC-CL 2.1.328) exists.

### 2.10 Sessions: files, functions, stores, resume and fork

Transcripts live at `~/.claude/projects/<cwd with non-alphanumerics → "-">/<session-id>.jsonl` (or under
`CLAUDE_CONFIG_DIR`; names over 200 chars truncated + hashed; `CLAUDE_CODE_PROJECT_DIR_NAME` overrides, SDK 0.3.234+);
subagent transcripts at `<session-id>/subagents/agent-<id>.jsonl` (`d.ts:1275-1276`); format "internal, breaks across
versions" [docs:sessions]; local files are swept by `cleanupPeriodDays` (default 30).

| Function | d.ts | Notes | Stab. | Broski | Phone |
| --- | --- | --- | --- | --- | --- |
| `listSessions({dir, limit, offset, includeWorktrees, includeProgrammatic, sessionStore})` | 1227 | Sorted by mtime; `includeProgrammatic` (default true) includes SDK/daemon sessions; 0.3.331 stopped opening every transcript at once | stable | wired but no production caller: Broski pages with `readdir` + `getSessionInfo` for keyset paging (`cc/store/list.ts:1-6`) | core |
| `getSessionInfo(id, {dir, sessionStore})` | 959 | One file; `undefined` for sidechains | stable | yes (`cc/store/info.ts:16`) | core |
| `SDKSessionInfo` | 6742 | `sessionId, summary, lastModified, fileSize?, customTitle?, firstPrompt?, gitBranch?, cwd?, tag?, createdAt?, archived?` | stable | rows | core |
| `getSessionMessages(id, {dir, limit, offset, includeSystemMessages, sessionStore})` | 989 | Post-compaction chain | stable | yes (`cc/store/chain-sources.ts:42`) | core |
| `listSubagents(id)` / `getSubagentMessages(id, agentId)` | 1282 / 1026 | 0.3.333 fixed dropped parallel calls | stable | yes (`cc/store/children.ts:42`, `cc/store/chain-sources.ts:29`) | core |
| `forkSession(id, {upToMessageId, title, dir})` | 919 | New UUIDs, no file-history snapshots | stable | yes (`cc/store/mutations.ts:59`) | core |
| `renameSession(id, title)` | 3704 | Appends a custom-title entry | stable | yes (`cc/store/mutations.ts:39`) | core |
| `tagSession(id, tag\|null)` | 10927 | — | stable | not used | maybe |
| `archiveSession` / `unarchiveSession` | 153 / 11094 | Mark kept beside the transcript; a later prompt unarchives; throws with `sessionStore` | stable (0.3.325) | not used | maybe (a soft "hide" instead of delete) |
| `deleteSession(id, {dir, sessionStore})` | 741 | Removes `.jsonl` and the subagent dir | stable | not used: Broski moves files to the OS trash (`cc/store/mutations.ts:106`, `cc/trash.ts`) | core (Broski's way is better for undo) |
| `importSessionToStore`, `foldSessionSummary`, `InMemorySessionStore` | 1102, 901, 1139 | Store helpers | @alpha | not used | no |
| `Query.renameSession` | — (`mjs`) | `rename_session` control request; also in `bridge.d.ts:225` | internal | not used | — |

**Resume, continue, fork, truncate** (Options §2.2): `resume`, `continue`, `forkSession`, `sessionId`, `resumeSessionAt`
+ `resumeDropsTurn`. A resumed session restores model, permission mode, active goal and session cron tasks; not background
Bash/monitors [docs:sessions]. A conversation that is **running as a background session** cannot be resumed by the SDK:
startup fails with `session_held_by_background` (`d.ts:6843`). Two concurrent resumes of one transcript "can lose
messages" [docs:sessions].

**`SessionStore`** (@alpha, `d.ts:7608`): `append(key, entries)` and `load(key)` required; `listSessions`,
`listSessionSummaries`, `delete`, `listSubkeys` optional. Dual write: local disk first, then mirror (3 attempts, then
`mirror_error`); a run resumed from the store deletes its local copy at the end; incompatible with
`persistSession:false` and `enableFileCheckpointing` [docs:agent-sdk/session-storage]. It moves **transcripts**, not
running processes. Broski: not used. Phone: `no` (one Mac, local disk).

### 2.11 Subagents, background tasks and agent teams

- **Definitions:** `agents` option, `.claude/agents/*.md`, built-in `general-purpose` (removed by
  `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1`); fork subagents `subagent_type:"fork"` (CLI 2.1.302+)
  [docs:agent-sdk/subagents]. Tool name `Agent` (`Task` before 2.1.63; init's tool list may still say `Task`).
  Limits: spawn depth 3 (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`), at least 20 concurrent
  (`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`).
- **Attribution:** every subagent message carries `parent_tool_use_id` and `agent_id` (= task-event `task_id`, SDK
  0.3.292+); `forwardSubagentText` adds their text/thinking; token-level deltas are main-thread only
  [docs:agent-sdk/streaming-output]. Broski: subagents are child sessions (D20; `cc/live/child-router.ts`). Phone: core.
- **Background tasks:** shells (`run_in_background`), subagents (`background: true` or auto-backgrounded), Monitor,
  workflows, MCP tasks. Signals: `task_started/progress/updated/notification` and the level signal
  `background_tasks_changed` (`BackgroundTaskSummary` `d.ts:160`). Controls: `stopTask(id)`, `backgroundTasks(toolUseId?)`,
  `perTaskStopAffordance`, `mjs: getTaskOutput(id)`. Without `perTaskStopAffordance` an interrupt **kills** background
  work (`d.ts:1966-1985`); since CLI 2.1.333 an SDK session also ends background commands "once the host is gone and no
  subagent runs" (CC-CL 2.1.333). Broski: maps tasks (`cc/mapping/tasks.ts`); no per-task stop. Phone: core
  (see §6 item 2).
- **`agentProgressSummaries`** → `task_progress.summary` every ~30 s (`d.ts:2274-2291`). Broski: on. Phone: core.
- **Agent teams** (experimental, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`): "In non-interactive mode with the `-p` flag,
  including Agent SDK sessions, Claude doesn't spawn teammates" [docs:agent-teams]. Hook events `TeammateIdle`,
  `TaskCreated`, `TaskCompleted` exist. Broski: n/a. Phone: no.
- **Workflows** (`Workflow` tool, SDK 0.3.149+) and `/batch` run many subagents; they appear as `task_type` workflow.
  Phone: no beyond showing the task.

### 2.12 Models, effort, thinking, fallback, fast mode

| Capability | API (d.ts) | Facts and gotchas | Broski | Phone |
| --- | --- | --- | --- | --- |
| Model list | `initializationResult().models`, `supportedModels()` → `ModelInfo {value, resolvedModel?, displayName, description, supportsEffort?, supportedEffortLevels?, supportsAdaptiveThinking?, supportsFastMode?, supportsAutoMode?}` (1556-1597) | Aliases `default`, `best`, `fable`, `opus`, `sonnet`, `haiku`, `[1m]` variants, `opusplan` [docs:model-config]; `matchDeniedModels()` (@alpha, 1312) checks a managed deny list without spawning | listed, Default row first, duplicates by `resolvedModel` dropped (D12) | core |
| Pick a model | `model` option (2163), `setModel()` (3304), `applyFlagSettings({model})` | Switch invalidates the prompt cache ("next request recomputes uncached") [docs:agent-sdk/configuration]; `PreModelSwitch`/`PostModelSwitch` hooks carry `estimated_cache_write_usd` (2817-2983) | yes | core |
| Effort | `effort` (2091), `applyFlagSettings({effortLevel})`; `EffortLevel` (772) | Defaults per model: `medium` on Fable 5.2/Opus 5.5/Sonnet 5.5/Haiku 5.5, `xhigh` Opus 4.7, `high` otherwise; `CLAUDE_CODE_EFFORT_LEVEL` beats everything [docs:model-config]; `'max'` session-only, downgraded where unsupported (3360-3363); `init.effort` reports the applied level (6939-6942) | thinking axis = effort (D12) | core |
| Ultracode | `applyFlagSettings({ultracode})` (3354-3357); `Settings.ultracode` | Turns on/off without changing effort; an `effortLevel` change without `ultracode` turns it off | not used | maybe |
| Thinking config | `thinking` (2084), `ThinkingConfig` (10978); `setMaxThinkingTokens` deprecated | Adaptive is default on supporting models; `display: 'summarized'\|'omitted'\|'highlights'` | not used | no |
| Fallback | `fallbackModel` (1860) | Comma list, ≤3 [docs:model-config]; refusal fallback emits `model_refusal_fallback` (6232) | not used | maybe |
| Fast mode | settings `fastMode`, `fastModePerSessionOptIn`; `fast_mode_state: 'off'\|'cooldown'\|'on'` and `fast_mode_disabled_reason` (`FastModeDisabledReason` 854, incl. `sdk_opt_in_required`) on init/result | Same model, different API config; separate rate limits; in `-p` only via `--settings '{"fastMode":true}'` (2.1.205+) [docs:fast-mode]; `ModelInfo.supportsFastMode` | catalog schema reads the state (`cc/models/catalog-schema.ts`) | maybe |
| Context window / auto-compact | `Settings.autoCompactWindow`, `modelSettings`; `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | Default near 400K on most 1M models since 2.1.334 (SDK-CL 0.3.334) | not used | no |
| Advisor model | `Settings.advisorModel`, `--advisor` [docs:model-config] | Stronger model consulted at key moments | not used | no |

### 2.13 System prompt, output styles, CLAUDE.md, settings sources

- **System prompt** (`systemPrompt`, `d.ts:2546-2656`): without the option the SDK uses a **minimal** prompt, not
  Claude Code's [docs:agent-sdk/modifying-system-prompts]; `{type:'preset', preset:'claude_code', append}` keeps it and
  adds text. Snapshot recording (default where rolled out) freezes the prompt for the conversation until compaction;
  `snapshot:false` re-renders every request (SDK 0.3.257+). `excludeDynamicSections` moves cwd/memory/git status into the
  first user message for fleet caching. `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` (`d.ts:10919`). Mid-session changes: send them
  in a user message or a hook's `additionalContext`. **Broski:** preset + `append` = `PHONE_WRITING`-style guidance
  (`cc/process/options.ts:52-56`). Phone: core (infra). **Gotcha for Broski:** a session first started outside Broski
  (terminal) keeps its recorded prompt, so Broski's `append` does not apply when the phone resumes it; and a change to the
  append text in a Broski upgrade does not reach existing sessions until they compact.
- **Output styles:** `Settings.outputStyle` (in `settings`, not a top-level option); `init.output_style`,
  `initializationResult().available_output_styles`; `reloadOutputStyles()`; `updateSettings('localSettings',
  {outputStyle})`. Broski: not used. Phone: no.
- **CLAUDE.md / memory:** loaded through setting sources (`'project'` for project files, `'user'` for
  `~/.claude/CLAUDE.md`); additive; nested files load on demand; auto memory under `~/.claude/projects/<p>/memory/` is
  **not** controlled by `settingSources` (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` or `autoMemoryEnabled:false`)
  [docs:agent-sdk/claude-code-features]. `InstructionsLoaded` hook reports each file. Broski: the user's own, by default.
  Phone: no.
- **`settingSources`** (`d.ts:2495`) defaults to user+project+local (CLI parity). Managed policy, `~/.claude.json`,
  claude.ai connectors and auto memory are read regardless [docs:agent-sdk/claude-code-features]. **`settings`**
  (flag layer), **`managedSettings`** (restrictive-only parent policy), **`resolveSettings()`** (@alpha, `d.ts:3806`,
  same merge engine, no spawn; does not run `policyHelper`) and **`filterEscalatingDefaultMode()`** (`d.ts:880`).
  Broski uses the last two for the default mode (`cc/permission-modes.ts:57-59`) and model defaults
  (`cc/models/catalog.ts:141`). Phone: core (infra) for the mode only.
- **`Settings` type** (`d.ts:7755-10575`, generated from the CLI's schema) has ~220 top-level keys. Phone-relevant ones:
  `permissions` (`allow`, `ask`, `deny`, `defaultMode`, `additionalDirectories`, `disableAutoMode`,
  `disableBypassPermissionsMode`, `denyInsteadOfPrompting`, `blockReadsOutsideWorkingDirectories`), `model`,
  `effortLevel`, `fastMode`, `hooks`, `allowedHttpHookUrls`, `disableAllHooks`, `askUserQuestionTimeout`,
  `dialogExpiry`, `autoContinueAtUsageLimit` ("wait for the limit to reset and continue the task automatically",
  `d.ts:10458-10461`), `remoteControlAtStartup`, `disableRemoteControl`, `inputNeededNotifEnabled`,
  `agentPushNotifEnabled` (Remote Control mobile pushes), `autoUploadSessions` ("Mirror local sessions to claude.ai as
  view-only"), `crossSessionInbound`, `cleanupPeriodDays`, `autoCompactWindow`, `autoMode`, `useAutoModeDuringPlan`.

### 2.14 Skills and slash commands

- Skills are files only (`.claude/skills/<name>/SKILL.md`, `~/.claude/skills/`, plugin `skills/`); "The SDK doesn't
  provide a programmatic API for registering them" [docs:agent-sdk/skills]. `skills` option filters what the model sees
  (`d.ts:2518`); typed `/<name>` dispatch works regardless of the filter. MCP servers can ship skills (beta, shown as
  `server:skill`, CC-CL 2.1.332).
- Slash commands come in `initializationResult().commands` and `supportedCommands()` as `SlashCommand {name,
  description, argumentHint, aliases?, builtin?}` (`d.ts:10590`), plus `init.slash_commands` (names) and
  `init.terminal_slash_commands` (hide on phones, `d.ts:6897-6901`); `commands_changed` replaces the list. A prompt that
  starts with `/name args` runs it (unless `client_composed`/`verbatimPrompts`). Unknown names cost a model turn since
  2.1.274; unavailable built-ins answer "isn't available in this environment" without a turn
  [docs:agent-sdk/skills]. `/compact` and `/clear` work over streaming input; `/clear` emits `conversation_reset`.
  `PreSkillShellCommand` gates a skill's inline shell (§1).
- `file_suggestions` (wire, `d.ts:4384`): `@`-mention completion exactly as the TUI shows it; no public method.
- **Broski:** commands from `initializationResult()` and `reloadSkills()` in the probe (`cc/process/probe.ts:67-78`),
  terminal-only commands hidden (`cc/commands.ts:10`), a command sent as `/<name> <args>` (D11). Phone: core.

### 2.15 Plugins

`plugins: [{type:'local', path, skipMcpDiscovery?}]` (`d.ts:2236`, `SdkPluginConfig` `d.ts:6421`); `pluginDelivery`;
`reloadPlugins({addPlugins})` (absolute paths, SDK 0.3.301+); `init.plugins` (with `version`), `init.plugin_errors`;
`system/plugin_install` progress; installed marketplace plugins load through settings (`enabledPlugins`). No tilde
expansion; a missing path is silently skipped [docs:agent-sdk/plugins]. Plugins can now carry "mods" (TUI panes,
`$.…` APIs; CC-CL 2.1.333-2.1.336) — terminal UI, irrelevant to a phone. Broski: not used (the user's enabled plugins
load). Phone: no.

### 2.16 MCP

**Server configs** (`McpServerConfig`, `d.ts:1372`): `McpStdioServerConfig {type?:'stdio', command, args, env, timeout,
alwaysLoad}` (1499), `McpHttpServerConfig {type:'http', url, headers, tools?: McpServerToolPolicy[], timeout,
alwaysLoad}` (1324), `McpSSEServerConfig` (1481), `McpSdkServerConfigWithInstance {type:'sdk', name, instance}`
(1342-1367), status-only `McpClaudeAIProxyServerConfig` (1314). `alwaysLoad:true` exempts tools from tool search and
holds startup up to 5 s for that server. `"streamable-http"` is an alias only in `.mcp.json` [docs:agent-sdk/mcp].

**Runtime:** `mcpServerStatus()` (`connected/failed/needs-auth/pending/disabled`; "`pending` is not a failure"),
`reconnectMcpServer`, `toggleMcpServer`, `setMcpServers`, `setMcpPermissionModeOverride`, `readMcpResource` (@alpha),
wire `mcp_call` (call a tool with no model turn). Timeouts: `MCP_TIMEOUT` (connect, 30 s), `MCP_TOOL_TIMEOUT`,
`CLAUDE_CODE_MCP_STARTUP_WAIT_MS`, `MCP_CONNECTION_NONBLOCKING`; results over 25,000 tokens are written to a file
(`MAX_MCP_OUTPUT_TOKENS`) [docs:agent-sdk/mcp], [docs:env-vars].

**OAuth:** "the SDK doesn't open a browser or run an interactive OAuth flow"; pass a token in `headers` or sign in once
interactively [docs:agent-sdk/mcp]. The runtime has `mjs: mcpAuthenticate/mcpSubmitOAuthCallbackUrl/mcpClearAuth`
(internal, §2.4), which is how a host could drive it.

**Elicitation:** form and URL modes reach `onElicitation` (§2.8). **Tool search:** on by default; `ENABLE_TOOL_SEARCH`
(`true`, `auto`, `auto:N`, `false`); 5 tools per search; up to 10,000 tools [docs:agent-sdk/tool-search].
**Channels:** an MCP server that pushes events into a running session, research preview, needs `--channels` and Bun;
can relay permission prompts to the channel's senders [docs:channels]; SDK: `mjs: enableChannel()` only.
**MCP Apps (SEP-1865):** tools may carry `_meta.ui` (`d.ts:1441`); hosts render `ui://` resources via
`readMcpResource()`.

**Protocol status.** The latest MCP spec is **`2026-07-28`** (previous `2025-11-25`): protocol sessions and
`initialize` removed (stateless, `server/discover`), `subscriptions/listen` replaces the GET stream, tasks moved to the
`io.modelcontextprotocol/tasks` extension, server-initiated requests (`roots/list`, `sampling/createMessage`,
`elicitation/create`) replaced by multi-round-trip `InputRequiredResult`, SSE resumability removed, URL-mode
`elicitationId` and `notifications/elicitation/complete` removed, Roots/Sampling/Logging deprecated, OAuth Dynamic Client
Registration deprecated in favour of Client ID Metadata Documents, `structuredContent` may be any JSON value
(https://modelcontextprotocol.io/specification/latest/changelog). Elicitation still has `form` and `url` modes; clients
must show the full URL and the requesting server, ask consent before opening, and never pre-fetch
(https://modelcontextprotocol.io/specification/latest/client/elicitation). How far Claude Code's client speaks
`2026-07-28` is **UNCONFIRMED**: the only primary hint is CC's own note that "On the v2 MCP client runtime a channel
fails to register if it negotiates protocol revision `2026-07-28`" [docs:channels], and the SDK still exposes
`elicitationId` and `elicitation_complete` (`d.ts:808`, `d.ts:5925`), i.e. the 2025-11-25 shape.

**Broski:** one server, the bridge's own loopback `/mcp` (`broski_ask`, `broski_notify`, `broski_propose_plan`,
`docs/bridge-mcp.md`), passed as `type:'http'` with a bearer header, `alwaysLoad:true`, delivered over `initialize`,
and `mcp__<name>__broski_notify` pre-allowed (`cc/process/options.ts:24-37`). Phone: MCP status is `maybe` (a
"needs auth" line); the rest is `no`.

### 2.17 Custom in-process tools

`tool(name, description, zodShape, handler, {annotations?, _meta?, searchHint?, alwaysLoad?})` (`d.ts:10996`) and
`createSdkMcpServer({name, version?, instructions?, tools, alwaysLoad?, timeout?})` (`d.ts:680-710`) → pass in
`mcpServers`; tools are named `mcp__<server>__<tool>`. Handlers return `CallToolResult` (`text`, `image`, `audio`,
`resource`, `resource_link`, `structuredContent`, `isError`). Annotations: `readOnlyHint` lets calls run in parallel;
`destructiveHint` defaults to `true`. Per-tool `permission_policy: 'always_ask'\|'always_deny'` lives on the returned
config's `tools` array (SDK 0.3.301+) [docs:agent-sdk/custom-tools]. A tool whose schema can't convert is dropped with
warning `CLAUDE_SDK_MCP_TOOL_SCHEMA_UNCONVERTIBLE`.

```ts
const phone = createSdkMcpServer({ name: "phone", tools: [
  tool("notify", "Send the person a push notification", { text: z.string() },
    async ({ text }) => { await push(text); return { content: [{ type: "text", text: "sent" }] }; },
    { annotations: { readOnlyHint: false, destructiveHint: false } }),
]});
query({ prompt, options: { mcpServers: { phone }, allowedTools: ["mcp__phone__notify"] } });
```

Broski: not used; its MCP server is an HTTP server on the bridge's loopback listener so the same tools serve the
terminal `claude` and other agents (`docs/bridge-mcp.md`). An in-process server would be hosted-session only.
Phone: no (the existing HTTP server is the better fit).

### 2.18 Structured output

`outputFormat: {type:'json_schema', schema}` (`d.ts:2176`, `JsonSchemaOutputFormat` `d.ts:1194`) →
`result.structured_output`; JSON Schema draft-07; the CLI injects a `StructuredOutput` tool you will see in `tools` and
as tool calls; failure subtype `error_max_structured_output_retries`; treat `success` without `structured_output` as a
failure [docs:agent-sdk/structured-outputs]. Turns that end on such a tool need `resumeSessionAt` at the
`structured_output` attachment (`d.ts:2327-2339`). Broski: not used. Phone: no.

### 2.19 File checkpointing and rewind

`enableFileCheckpointing: true` (`d.ts:1871`) plus `extraArgs: {'replay-user-messages': null}` (else user message
`uuid`s are missing) [docs:agent-sdk/file-checkpointing]; `rewindFiles(userMessageId, {dryRun})` → `RewindFilesResult
{canRewind, error?, filesChanged?, insertions?, deletions?, skippedLinks?}` (`d.ts:3878-3888`). Tracks Write, Edit,
NotebookEdit only; Bash edits are undone only for files an edit tool had touched; subagent edits are not tracked
(except a foreground `context: fork` skill); symlinks/hard links skipped; files only, the conversation is untouched.
After the stream ended you must resume with an empty prompt and rewind inside the loop. CLI side: `/rewind` keeps the
last 100 checkpoints, ~30-day retention [docs:checkpointing]. A managed `fileCheckpointingEnabled:false` refuses it
(SDK-CL 0.3.331). Broski: not used. Phone: maybe — "undo what Claude just changed" is a real phone need, but Broski's
git view may already serve it; checkpointing also conflicts with `sessionStore`.

### 2.20 Sandbox

`sandbox: SandboxSettings` (`d.ts:2421`; schema `d.ts:3142-3242`): `enabled`, `failIfUnavailable` (defaults `true` when
`enabled` is set here), `autoAllowBashIfSandboxed`, `allowUnsandboxedCommands`, `network` (`allowedDomains`,
`deniedDomains`, `strictAllowlist`, `allowUnixSockets`, `allowLocalBinding`, proxy ports, `tlsTerminate`), `filesystem`
(`allowWrite`, `denyWrite`, `denyRead`, `allowRead`), `credentials` (deny/mask files and env vars, AWS SigV4),
`excludedCommands`, `ripgrep`. macOS uses `sandbox-exec` (Seatbelt), Linux bubblewrap
[docs:agent-sdk/secure-deployment]. Since 0.3.325 sandboxed Bash is no longer auto-approved by default. Broski: not
used (the user's own settings apply). Phone: no.

### 2.21 Cost, usage, rate limits, context

| Signal | Where | Facts | Broski | Phone |
| --- | --- | --- | --- | --- |
| Turn and session cost | `result.total_cost_usd`, `result.modelUsage` (`ModelUsage` `d.ts:1599-1632`: tokens, 5m/1h cache writes, `costUSD`, `contextWindow`, `costBasis`) | **Client-side estimates, not billing**; in streaming mode `usage` = this turn's main loop only, `total_cost_usd`/`modelUsage` = running total incl. subagents and resumed spend; don't sum; dedupe assistant messages by `message.id` [docs:agent-sdk/cost-tracking]; 0.3.277 made resumed totals continue (issue #469 complains) | `usage_updated` from running totals (D14, `cc/mapping/usage.ts`) | core |
| Context fill | `getContextUsage({detail})` (`d.ts:3451`), `SDKContextUsage` (`d.ts:4233`) and the `/context` message's `context_usage` | `percentage`, `raw_max_tokens` (the auto-compact window), categories | after each run (`cc/live/context-after-run.ts:26`) | core |
| Plan limits, live | `rate_limit_event` → `SDKRateLimitInfo` (`d.ts:6465-6506`) | `status` allowed/warning/rejected, `resetsAt`, `rateLimitType` (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, overage), `utilization`, overage fields; re-emitted on repeat 429s (0.3.260) | `rate_limit` extension (`cc/mapping/extension-frames.ts`) | core |
| Plan limits, on demand | `usage_EXPERIMENTAL_…()` / wire `get_usage` (`d.ts:4752-4867`) | `rate_limits.five_hour/seven_day/seven_day_opus/seven_day_sonnet/seven_day_oauth_apps` with `utilization`, `utilization_precise`, `resets_at`; null for API-key/3P | Broski keeps the windows each `rate_limit_event` of a hosted session reports (`cc/mapping/plan-windows.ts`, `bridge/usage/claude-plan.ts`); it reads no OAuth token and calls no Anthropic endpoint | core |
| Usage-limit text | `USAGE_LIMIT_ERROR_PREFIXES`, `USAGE_TRANSITION_PREFIXES`, `USAGE_WARNING_PREFIXES`, `ORG_POLICY_LIMIT_PREFIXES` (`d.ts:11103-11121`, `d.ts:2697`) | Classify limit banners without string guesses | not used | maybe |
| Budget caps | `maxBudgetUsd`, `taskBudget` | — | not used | maybe |
| Account | `accountInfo()`, `init.apiKeySource` | `subscriptionType`, `apiProvider` | not used | maybe |

### 2.22 Observability (OpenTelemetry)

The CLI exports directly; the SDK passes env. `CLAUDE_CODE_ENABLE_TELEMETRY=1` plus `OTEL_METRICS_EXPORTER`,
`OTEL_LOGS_EXPORTER`, `OTEL_TRACES_EXPORTER` (traces need `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`); spans
`claude_code.interaction`, `.llm_request`, `.tool` (with `.tool.blocked_on_user` = permission wait), `.hook`; the SDK
injects `TRACEPARENT` when a span is active; never use the `console` exporter (stdout is the message channel)
[docs:agent-sdk/observability]. `decisionClassification` feeds the `tool_decision` event (`d.ts:2706`). Broski: not
used. Phone: no.

### 2.23 Environment variables that change behaviour for a host

From [docs:env-vars] unless cited otherwise; "Broski" = set in `cc/process/env.ts`.

| Variable | Effect | Broski | Phone |
| --- | --- | --- | --- |
| `CLAUDE_AGENT_SDK_CLIENT_APP` | App id in the User-Agent (`d.ts:1828-1834`) | set (`broski/<version>`) | infra |
| `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1` | Enables `session_state_changed` | set (`:17`) | core |
| `CLAUDE_CODE_STARTUP_FAILURE_RESULTS=1` | Known startup failures arrive as a `result` with `startup_failure_reason` (2.1.274+) | set (`:18`) | core |
| `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` (+ `_MAX_AGE_MS`, `CLAUDE_CODE_RESUME_PROMPT`, `CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS`, `CLAUDE_CODE_RESUME_REASON`) | "automatically resume if the previous session ended mid-turn. Used in SDK mode so the model continues without requiring the SDK to re-send the prompt" (default continuation text `Continue from where you left off.`; cut-off tool calls dropped unless `..._SHOWS_CUT_OFF_CALLS=1`); such turns carry `resume_reason` (`d.ts:4057-4060`) | not set | **core candidate for restart survival (§5)** |
| `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` | How long `-p`/SDK waits for background work at exit; `0` = indefinitely; also opts out of 2.1.333's "end background work when the host is gone" | not set | maybe |
| `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`, `CLAUDE_AUTO_BACKGROUND_TASKS`, `BASH_DEFAULT_BACKGROUND_TIMEOUT_MS` (2.1.336) | Background behaviour | not set | no |
| `CLAUDE_CODE_DISABLE_PERMISSION_PROMPT_NOTIFY_HOOKS=1` | Skip `Notification` hooks for SDK `canUseTool` asks | not set | maybe (avoid double notifications from a user's notify hook) |
| `CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS` | Overrides `dialogExpiry` | not set | maybe (set `0` to disable the deadline; see §5) |
| `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION` | `false` disables suggestions | — | no |
| `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT` | CLI form of `forwardSubagentText` | via option | — |
| `CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES=1` | Turns summaries off even if requested | — | — |
| `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_PROJECT_DIR_NAME` | Config root; projects dir name | tests only (temp homes) | no |
| `CLAUDE_CODE_SKIP_PROMPT_HISTORY` | No transcripts | — | no |
| `MCP_TIMEOUT`, `MCP_TOOL_TIMEOUT`, `CLAUDE_CODE_MCP_STARTUP_WAIT_MS`, `MAX_MCP_OUTPUT_TOKENS` | MCP timing and size | — | no |
| `CLAUDE_CODE_EFFORT_LEVEL`, `MAX_THINKING_TOKENS`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | Override the knobs the phone sets — a user's shell export silently beats the phone | inherited from the login shell | maybe (warn when set) |
| `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `CLAUDE_CODE_DISABLE_FEATURE_FLAGS` | Kill Remote Control, some features | inherited | no |
| `CLAUDE_CLIENT_PRESENCE_FILE` | Skip Remote Control mobile pushes while the marker file exists ([docs:remote-control], [docs:env-vars]) | — | no |
| `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_REMOTE`, `CLAUDE_CODE_REMOTE_SESSION_ID` | Set by Claude Code under Remote Control / cloud | — | no |
| `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS`, `CLAUDE_AGENT_SDK_MCP_NO_PREFIX` | SDK-only switches | — | no |

### 2.24 Built-in tools (`sdk-tools.d.ts`)

`BUILTIN_TOOL_NAMES` (@alpha, `d.ts:234`) lists 54 names: `Agent, Artifact, AskUserQuestion, Bash, ClaudeDesign,
CronCreate, CronDelete, CronList, Edit, EndConversation, EnterPlanMode, EnterWorktree, ExitPlanMode, ExitWorktree, Glob,
Grep, ListAgents, ListMcpResourcesTool, LSP, Monitor, NotebookEdit, OfferChromeSetup, PowerShell, Projects,
propose_skills, PushNotification, Read, ReadMcpResourceDirTool, ReadMcpResourceTool, ReadNotifications, RemoteTrigger,
ReportFindings, ScheduleWakeup, SendFeedback, SendMessage, SendUserFile, SendUserMessage, SetGoal, ShareOnboardingGuide,
ShowOnboardingRolePicker, Skill, SubagentHandback, TaskCreate, TaskGet, TaskList, TaskStop, TaskUpdate, TodoWrite,
ToolSearch, WaitForMcpServers, WebFetch, WebSearch, Workflow, Write` — "The list is not complete ... What a session has is
the `tools` field of its `system/init` message." `LEGACY_TOOL_NAME_ALIASES` maps old names (`d.ts:1206`).
`sdk-tools.d.ts` exports `ToolInputSchemas`/`ToolOutputSchemas` with an Input and an Output per tool (e.g. `AgentInput`
`tools.d.ts:767` with `run_in_background`, `isolation`; `BashInput` `:809` with `run_in_background`,
`dangerouslyDisableSandbox`; `AskUserQuestionInput` `:1135`; `PushNotificationInput` `:3426`; `MonitorInput` `:2976`;
`ScheduleWakeupInput` `:2925`). The structured result of every call arrives as `tool_use_result` on the `user` message
that carries the `tool_result` (`d.ts:7271`). Task tools vs `TodoWrite`: on newer models neither is on by default
(opt in with `allowedTools`, `tools` or `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`) [docs:agent-sdk/todo-tracking].

Phone-relevant tools: **`PushNotification`** (Claude asks to notify the person: Broski's analogue is `broski_notify`),
**`AskUserQuestion`**, **`ExitPlanMode`**, **`TodoWrite`/`Task*`** (progress lists), **`Agent`** (child sessions),
**`Monitor`/background `Bash`** (long tasks), **`ScheduleWakeup`/`Cron*`** (`/loop`), `SetGoal` (`/goal`). Broski
renders tool calls through titles and previews (`cc/mapping/tool-titles.ts`, `cc/mapping/tool-results.ts`).

### 2.25 The `/bridge` export: Claude Code's Remote Control worker API

**What it is.** `bridge.d.ts` is "API surface definition for @anthropic-ai/claude-agent-sdk/bridge", copied from the
CLI's `src/bridge/sessionHandle.ts` (`bridge.d.ts:1-16`). It lets a process that already runs a session attach itself
as the **worker** of a **CCR session** — a session object on Anthropic's servers that claude.ai/code and the Claude
mobile app open — and relay that session's messages and asks through Anthropic. In other words, it is the machinery of
Remote Control, offered to SDK hosts. Everything is `@alpha` and "a separate versioning universe from the main
`query()` surface: breaking changes here do NOT bump the package major" (`bridge.d.ts:256-258`).

**The surface:**

| Function / type | bridge.d.ts | What it does |
| --- | --- | --- |
| `createCodeSession(baseUrl, accessToken, title, timeoutMs, tags?, gitContext?, cwd?, model?, sessionGroupingId?, dropLogDedup?)` | 394-404 | `POST /v1/code/sessions` with **the caller's own OAuth token** ("Callers supply their own OAuth token — this is a thin HTTP wrapper with no implicit auth"); returns a `cse_*` id, a terminal `CreateSessionFailure`, a `CredentialsRejection` (401) or `null` (transient) |
| `fetchRemoteCredentials(sessionId, baseUrl, accessToken, timeoutMs, trustedDeviceToken?)` | 405-419 | `POST /v1/code/sessions/{id}/bridge` → `RemoteCredentials {worker_jwt, api_base_url, expires_in, worker_epoch}` (266-271). "Each call bumps `worker_epoch` server-side — the call IS the worker register." Terminal failures: `untrusted_device`, `session_stale_relogin`, `invalid_session_id`, `session_security_tier_below_org_policy`, `request_rejected` (with `sessionNotBridge`), `malformed_response` (289-316). `X-Trusted-Device-Token` when elevated auth is enforced |
| `attachBridgeSession(opts)` → `BridgeSessionHandle` | 260, 100-248, 31-98 | Opens the v2 transport (SSE reads + `CCRClient` writes) for one session; auth lives in the handle, so many sessions can coexist |
| `AttachBridgeSessionOptions` | 100-248 | `sessionId`, `ingressToken` (worker JWT), `apiBaseUrl`, `epoch?`, `initialSequenceNum?` ("resumes instead of replaying full history"), `heartbeatIntervalMs?` (20 s seed), **`outboundOnly?`** ("mirror-mode attachments where the remote UI should see the session but not be able to drive it"), `claudeCodeVersion?`, callbacks `onInboundMessage` (a user message typed on claude.ai), `onPermissionResponse` (an answer to a forwarded `can_use_tool`), `onInterrupt({source})`, `onStopTask`, `onBackgroundTasks`, `onSetModel`, `onSetMaxThinkingTokens`, `onSetPermissionMode`, `onRenameSession`, `onClose(code)` |
| `BridgeSessionHandle` | 31-98 | `write(SDKMessage)`, `sendResult()` ("claude.ai stops the 'working' spinner"), `sendControlRequest(can_use_tool)`, `sendControlResponse`, `sendControlCancelRequest(requestId)`, `reconnectTransport({ingressToken, apiBaseUrl, epoch?})` (JWT is 4 h; carries the SSE sequence and undelivered writes), `reportState('idle'\|'running'\|'requires_action')`, `reportMetadata` (branch, dir), `reportDelivery(eventId, 'processing'\|'processed')`, `getSequenceNum()`, `getEpoch()`, `flush()`, `close()` |
| Close codes | 232-247 | `401` JWT expired, `4090` epoch superseded (another worker took the session), `4091` init failed, `4092` codeless, `4093` heartbeats failing, `4094` worker credential rejected, `403/404` permanent. "Transient disconnects (503, network blips) retry indefinitely inside SSETransport" |

```ts
import { createCodeSession, fetchRemoteCredentials, attachBridgeSession } from "@anthropic-ai/claude-agent-sdk/bridge";
const id = await createCodeSession(base, claudeAiAccessToken, "Fix tests", 10_000);           // cse_…
const creds = await fetchRemoteCredentials(id as string, base, claudeAiAccessToken, 10_000);   // worker JWT
const h = await attachBridgeSession({ sessionId: id as string, ingressToken: creds.worker_jwt,
  apiBaseUrl: creds.api_base_url, epoch: creds.worker_epoch,
  onInboundMessage: (m) => inbox.push(m as SDKUserMessage),
  onPermissionResponse: (r) => answerPending(r), onInterrupt: () => q.interrupt() });
for await (const m of q) { h.write(m); if (m.type === "result") h.sendResult(); }
```

**How it runs in the product.** [docs:remote-control]: the local session "makes outbound HTTPS requests only ...
registers with the Anthropic API and polls for work ... the server routes messages between the web or mobile client and
your local session over a streaming connection"; "the session transcript ... is stored on Anthropic servers";
"multiple short-lived credentials, each scoped to a single purpose". Requires a claude.ai subscription (Pro, Max,
Ultra, Team, Enterprise), **not** API keys, Bedrock, Vertex, Foundry or a non-Anthropic `ANTHROPIC_BASE_URL`; refused
for ZDR and HIPAA organisations; turned off by `disableRemoteControl`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` or
`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` [docs:remote-control]. The SDK-host entry point is the internal
`Query.enableRemoteControl()` (§2.4); issue #460 asks for it to be declared and documented. Community write-ups describe
the same `/v1/code/sessions` + `/bridge` + SSE + epoch design (claude-code-from-source.com ch. 16, dev.to "Anatomy of
Claude Code's Remote Control") — secondary, consistent with `bridge.d.ts`.

**How it relates to Broski.** It is the same job — a local process relays one Claude Code session to a phone and back —
with different trust and reach:

| | Remote Control (`/bridge`, Claude app) | Broski |
| --- | --- | --- |
| Relay | Anthropic API; **transcript stored on Anthropic servers** [docs:remote-control] | Broski relay is blind; Noise end-to-end (hybrid X25519 + ML-KEM-768) (AGENTS.md) |
| Auth | claude.ai OAuth sign-in, trusted-device token, 18-hour sign-in for Trusted Devices [docs:remote-control] | QR pairing, pinned machine fingerprint, per-device revocation |
| Accounts | claude.ai plans only; no API key, no Bedrock/Vertex/Foundry/gateway | whatever the user's `claude` uses |
| Agents | Claude Code only | Claude Code, Pi, Antigravity behind one contract |
| Asks | permission prompts and AskUserQuestion stay open; other dialogs expire at `dialogExpiry` (5 m) | no automatic answers at all (AGENTS.md core rules) |
| Pushes | built into the Claude app ("Push when Claude decides", "Push when actions required") | Broski's own APNs/FCM with lock-screen Approve/Deny |
| Survives the local process dying | **No**: "If you ... stop the `claude` process, the session goes offline until you bring it back"; resume within ~4 h via `--continue`/`--session-id` [docs:remote-control] | same gap today (open item §1) |
| Extras | share links, forks from the browser, file attachments into `~/.claude/uploads/`, cross-machine messaging, cloud sessions in the same list | files, git, terminal, Live Activity, Pi/Antigravity |

**Verdict.** Not for Broski to call: it needs the person's claude.ai access token inside Broski (Anthropic says third
parties may not "offer claude.ai login ... including agents built on the Claude Agent SDK", [docs:agent-sdk/overview],
line 45 of the `.md`), it sends the transcript through Anthropic, and the client end is Claude's app, not Broski's. It
is the direct competitor, and a design reference worth copying: worker **epochs** that make a second attach supersede
the first (`4090`), an SSE **sequence number** persisted for resume without replay, **`reportState`** with
`requires_action`, re-delivery of in-flight asks on re-attach, and `outboundOnly` mirroring for watch-only views.
Phone relevance: `no` to use; `core` to understand.

### 2.26 The `/browser` export

`query({prompt: AsyncIterable<SDKUserMessage>, websocket? | sse?, canUseTool?, hooks?, mcpServers?, jsonSchema?,
onElicitation?, onUserDialog?, promptSuggestions?, supportedDialogKinds?, abortController?})` (`browser.d.ts:77-133`):
drive a remote CLI (a CCR session) from a browser. `sse` ("the v1alpha2 path and is preferred") takes `streamUrl`
(`…/v1/code/sessions/{id}/events/stream`), `sendUrl` (`…/events`), `sessionId`, `headers` (set `Authorization` and
`anthropic-client-platform` "web / iOS / Android / desktop"), `fromSequenceNum`, `onCatchUpTruncated`,
`onDeliveryUpdate` (`DELIVERY_STATUS_RECEIVED/PROCESSING/PROCESSED`) (`browser.d.ts:27-75`). Helpers
`getSseDropCounts`, `getSseLastSequenceNum`, `getCcrEvent` (`sequence_num`, `created_at`, `processing_at`, `source`),
`suspendSseStream`, `resumeSseStream` (`browser.d.ts:148-210`). It is the client half of §2.25 and the closest thing to
Anthropic's own remote client contract. Whether the Claude mobile apps use this exact package is **UNCONFIRMED** (the
header comment names iOS and Android as platforms). Broski: not used. Phone: no (Broski's phone speaks its own
contract to its own bridge).

### 2.27 Claude Code features around the SDK that matter to a phone remote

| Feature | What it is | Process model | SDK reach | Phone |
| --- | --- | --- | --- | --- |
| **Remote Control** | Local session driven from claude.ai/code or the Claude app (§2.25). `claude remote-control` (server mode: `--spawn same-dir\|worktree\|session`, `--capacity` default 32), `claude --rc`, `/rc`; `remoteControlAtStartup` | Local `claude` + Anthropic relay | internal `enableRemoteControl()` | competitor |
| **Claude Code on mobile** | Claude app Code tab: cloud sessions, Remote Control sessions, Dispatch ("being retired and not available to new users") [docs:mobile] | client only | — | competitor |
| **Cloud sessions** | `claude --cloud "<task>"`, `--teleport`, `claude -p "msg" --cloud <id>` to post one message; runs on an Anthropic VM; survives closing the laptop [docs:claude-code-on-the-web] | cloud | — | no |
| **Background sessions / agent view** | `claude --bg`, `claude agents` (`--json` fields `id, state, status, waitingFor, sessionId, pid, …`), `claude attach <id>`, `claude stop`, `claude respawn`; each session its own process under a **supervisor background service**; survives closing the terminal and sleep, not shutdown; after shutdown restarts from the saved conversation within 48 h; state files are "explicitly not a stable interface" [docs:agent-view]. `claude --resume <id>` on a running background session attaches; `claude -p --resume <id> "prompt"` **sends the prompt to the running background session** [docs:sessions]. The SDK cannot resume a conversation a background session holds (`session_held_by_background`) | supervisor daemon | none (feature request #113388 asks for `query({ attach: sessionId })`) | **relevant to restart survival, §5** |
| **Cross-session messaging** | `ListAgents`, `SendMessage` tools, `/peers`; per-session Unix socket, `CLAUDE_CODE_MESSAGING_SOCKET`/`_TOKEN`; `crossSessionInbound: accept\|hold\|refuse`; ~1 M chars per message [docs:cross-session-messaging]; origins arrive as `SDKMessageOrigin` (`d.ts:6140`) | local sockets | `mjs: decideHeldPeerMessage` | no |
| **Channels** | MCP server pushing events into a running session; permission relay to senders; research preview; `--channels plugin:…` [docs:channels] | in-session MCP | `mjs: enableChannel` | no (Broski is the channel) |
| **`/goal`** | Session-scoped completion condition judged each turn by a small model (a prompt-based Stop hook); `active_goal` frames [docs:goal] | in-session | via prompt `/goal …` | maybe (show it) |
| **`/loop`, Cron tools, `ScheduleWakeup`** | Session-scoped schedules, max 50, recurring expire after 30 days (7 before 2.1.330); fire between turns only [docs:scheduled-tasks] | in-session | via prompt | maybe |
| **Checkpointing `/rewind`** | §2.19 | — | `rewindFiles` | maybe |
| **Deep links** | `claude-cli://open?q=&cwd=&repo=` opens a terminal session with a prefilled prompt [docs:deep-links] | local | — | no |
| **Share sessions** | Read-only links for cloud/Remote Control sessions [docs:share-sessions] | Anthropic | — | no |
| **Agent teams** | Lead + teammates with mailbox; not in SDK sessions [docs:agent-teams] | — | — | no |
| **Desktop app** | Code tab bundles its own Claude Code; SSH environments run a helper under `~/.claude/remote/` with a Unix socket `rpc.sock` whose "task survives disconnect via the helper" [docs:desktop] | helper per host | — | design reference for §5 |

### 2.28 Everything else exported

`AbortError` (`d.ts:19`); `EXIT_REASONS`/`ExitReason` (`clear, resume, logout, prompt_input_exit, other`, `d.ts:847`);
`HOOK_EVENTS` (`d.ts:1046`); `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` (`d.ts:10919`); `BUILTIN_TOOL_NAMES`,
`LEGACY_TOOL_NAME_ALIASES` (@alpha); the usage-prefix constants (§2.21); `Transport` (`d.ts:11028`: `write`, `close`,
`isReady`, `readMessages`, `expectControlResponse?`, `markDelivered?`, `endInput`, `waitForExit?`) — an interface with
no `Options` field to plug one in; the only public transport seam is `spawnClaudeCodeProcess` returning a
`SpawnedProcess` (`d.ts:10709`: `stdin`, `stdout`, `killed`, `exitCode`, `kill()`, `on('exit'|'error')`).
`SDKMessageOrigin` (`d.ts:6140`): "A host wrapping keyboard input must stamp `{kind:'human'}` explicitly — absent origin
is treated as unattributed and fails closed at strict isHuman() trust gates" — Broski stamps it (D10).

---

## 3. Broski's footprint at a glance

What the adapter uses today, counted from the code (all paths under `cc/` = `packages/bridge/src/backends/claude-code/`):

- **Spawn:** the SDK spawns the user's `claude` (`pathToClaudeCodeExecutable`, `cc/process/options.ts:46`) as a child of
  the bridge with stdio pipes; no `spawnClaudeCodeProcess`. One `query()` per open session whose prompt is an inbox that
  stays open between runs (D1), closed after 30 s idle and detached (`cc/live/shutdown.ts:3`).
- **17 `Options` fields on hosts:** `cwd`, `env`, `pathToClaudeCodeExecutable`, `permissionMode`,
  `allowDangerouslySkipPermissions`, `includePartialMessages`, `forwardSubagentText`, `agentProgressSummaries`,
  `systemPrompt` (preset + append), `canUseTool`, `onElicitation`, `sessionId` or `resume`, `model`, `effort`,
  `mcpServers`, `mcpServersDelivery`, `allowedTools` (`cc/process/options.ts:24-61`); the probe adds `persistSession:false`
  and `settings:{disableAllHooks:true}` (`cc/process/probe.ts:40-41`). Tests assert the others are absent
  (`src/__tests__/claude-code/live/options.test.ts:55-72`, per the code search).
- **8 `Query` methods:** `interrupt` (with the undeclared `cancelQueued`), `setModel`, `applyFlagSettings`,
  `setPermissionMode`, `initializationResult`, `getContextUsage`, `reloadSkills`, `close`.
- **8 functions:** `getSessionInfo`, `getSessionMessages`, `getSubagentMessages`, `listSubagents`, `forkSession`,
  `renameSession`, `resolveSettings`, `filterEscalatingDefaultMode` (`cc/sdk/claude-sdk.ts:10-51`); `listSessions` is wired
  but has no production caller.
- **Frames:** every `SDKMessage` type is dispatched (`cc/mapping/mapper.ts:21-49`); unknown types show nothing; two
  internal frame kinds are relied on (`command_lifecycle`, `tool_result_meta`).
- **Outside the SDK:** the terminal route (watch the JSONL, `~/.claude/sessions/<pid>.json` process register in
  `cc/terminal/cli-processes.ts`, and a `PermissionRequest` HTTP hook in the user's `settings.json`); plan usage from the
  hosted sessions' `rate_limit_event`s (`bridge/usage/claude-plan.ts`); deletion to the OS trash.

## 4. The long tail: what is deliberately not for the phone

Grouped, with the one reason each group stays off a phone remote:

- **Fleet and isolation** (`settingSources: []`, `managedSettings`, `sessionStore` and its helpers, `projectConfigRoot`,
  `CLAUDE_CODE_PROJECT_DIR_NAME`, `/core`, `prewarm` multi-tenant use, `taskBudget`, OTel): Broski drives one person's own
  `claude` on their own Mac, with their own settings on purpose.
- **Authoring the agent** (`agents`, `agent`, `tools`, `toolAliases`, `disallowedTools`, `plugins`, `skills` filter,
  `systemPrompt` variants beyond append, `planModeInstructions`, `outputFormat`, custom in-process tools, `betas`,
  `thinking` budgets): the person configures Claude Code on the Mac; the phone should not be a second config editor.
- **Permission machinery that answers without a person** (`permissionPrompts:'none'`, `dontAsk` as a default,
  `Elicitation`/`ElicitationResult`/`PermissionRequest` callback hooks that decide, `askUserQuestionTimeout`, a
  `dialogExpiry` deadline, `autoContinueAtUsageLimit` where it chooses for the person, `decisionClassification:'config'`):
  contradicts "No automatic answers" (AGENTS.md, bridge core).
- **Terminal and desktop UI plumbing** (`MessageDisplay`, `setColor`, `seedReadState`, `readFile`, `updateSettings`,
  `reloadOutputStyles`, mods, Chrome dialogs, dictation, feedback, `file_suggestions`): there is either a phone-native
  equivalent (Broski's files view, its own dictation) or no phone use.
- **Anthropic-hosted surfaces** (`/bridge`, `/browser`, `enableRemoteControl`, cloud sessions, share links, channels,
  cross-machine messaging): they route through Anthropic, which Broski's end-to-end design avoids.
- **MCP administration** (`setMcpServers`, `toggleMcpServer`, `setMcpPermissionModeOverride`, `readMcpResource`/MCP Apps
  widgets, `mcp_call`, tool search tuning): rare, desktop-side; only a "server needs sign-in" notice is worth a line.
- **Most hook events** (35 exist; the phone needs none of them as programmatic callbacks; the terminal path needs only
  `PermissionRequest`, and maybe `Notification`/`Stop`/`Interrupt` for status).

## 5. Best-practice notes for an app like Broski

Broski is a long-lived host per session, driving the user's own CLI, relaying to a phone. What Anthropic's docs and
types say about each concern, and what follows for Broski.

### 5.1 Hosting

- "One session = one subprocess"; the subprocess owns the shell, cwd and the JSONL transcript; long-running sessions
  use streaming input (`streamInput()`/an iterable prompt), with `startup()` or `prewarm()` to pre-warm
  [docs:agent-sdk/hosting]. Broski matches this (D1).
- The SDK normally runs its **own bundled** binary "pinned to the SDK package version — updating the SDK is how you
  update the CLI" [docs:agent-sdk/hosting]. Broski runs the user's `claude` instead, so the SDK and the CLI drift: the
  user is on 2.1.336 while Broski pins 0.3.330 (built for 2.1.330). Every new control field is feature-detected by the
  CLI and the SDK tolerates unknown frames ("ignore types and subtypes they do not recognize", `d.ts:6135`), but
  options the SDK sends to an **older** CLI can fail at startup (`mcpServersDelivery:'initialize'` needs 2.1.326+,
  `d.ts:2141-2151`). Keep the "different version is a status warning" (AGENTS.md) and turn "older than the pin" into an
  error. Gate behaviour on `system/init.capabilities`, not version strings.
- `env` replaces the child environment; spread what you need (`d.ts:1820-1836`). Broski builds it from the login shell
  (`cc/process/env.ts`), which also means a user's exported `CLAUDE_CODE_EFFORT_LEVEL` or `MAX_THINKING_TOKENS` beats the
  phone's choice [docs:model-config]; worth a status line.
- The SDK ends its child with stdin EOF and a ~2 s grace before a force-kill (`d.ts:2680-2682`, said of the `signal` it passes to a custom spawn); `close()` ends everything in flight (`d.ts:3683-3690`). `SIGTERM` to a `-p` CLI "in-progress turn left
  unfinished, no result recorded"; "Send SIGINT or SDK `interrupt()` to end the turn first" [docs:headless].

### 5.2 Streaming input and steering

- Send each prompt as an `SDKUserMessage` with a `uuid` and `origin: {kind:'human'}`; bind replies by
  `user_message_uuid(s)` on assistant/stream/result frames (`d.ts:4050-4056`) [docs:agent-sdk/streaming-vs-single-mode].
  Broski does (D10).
- `priority` decides when a mid-turn message is read: `'next'`/absent = after the running tool calls, in the same turn;
  `'later'` = held to a new turn; `'now'` with `origin:{kind:'human'}` (2.1.286+) moves backgroundable work to the
  background and reads the message in the same turn; `'now'` without that origin interrupts [docs:agent-sdk/typescript].
  Broski's steer uses `'next'` (D9). `shouldQuery:false` appends context without a turn.
- Mark text the person did not type `isSynthetic: true`: mid-turn user messages "count as the user's" for auto mode
  where flags aren't fetched (SDK-CL 0.3.332).

### 5.3 Interrupt

- `interrupt()` ends the turn; unread messages sent before it "still reach Claude afterwards"
  [docs:agent-sdk/streaming-vs-single-mode] unless `cancel_queued` (capability `interrupt_cancel_queued_v1`), in which
  case the receipt lists `cancelled` uuids (`d.ts:5258-5292`). Broski sends `cancelQueued:true` and returns the input to
  the person (D9) — the documented, intended use.
- Without `perTaskStopAffordance` the interrupt also kills background agents/workflows (`d.ts:1966-1985`); with it, the
  host must offer a per-task stop (`stopTask`). Pick one deliberately; Broski today has the first.
- Interrupting during a pending hook/ask cancels the pending tool call (since 2.1.208) [docs:agent-sdk/hooks]; the CLI
  withdraws its own ask with `control_cancel_request`, which the SDK surfaces as the callback's `signal` (D16 relies on
  this).

### 5.4 Approvals UI

- Show the CLI's own words: `title` ("Use this as the primary prompt text"), `displayName`, `description`; open on No
  when `defaultToNo`; hide "always" when `suppressAlwaysAllowRule`; "always" = echo `suggestions` as
  `updatedPermissions`; report `decisionClassification` (`d.ts:246-349`, `d.ts:2705`). Broski does all of these.
- `requires_user_interaction` means "one-tap Approve/Deny must not be offered ... the user has to open the session to
  answer" (`d.ts:5537`): a lock-screen push must open the app for these. Broski maps it to `deliberate`
  (`cc/ui/permission.ts:45`); the phone side must honour it on push actions too.
- `canUseTool` has no deadline (`d.ts:240-245`); do not add one. But a few CLI-side deadlines exist and answer for the
  person: `dialogExpiry` (5 m default, user dialogs and held messages; `CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS=0` disables
  it), `askUserQuestionTimeout` (terminal/desktop), auto mode's 2-minute critical-path countdown [docs:permission-modes].
  If Broski ever wires `onUserDialog`, it should set `CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS=0` in the child env.
- A callback that throws is an automatic denial; never throw (D16 already says so).
- Tool-search and MCP: `acceptEdits` does not approve MCP tools [docs:agent-sdk/mcp] — expect asks for MCP calls even in
  that mode.

### 5.5 Session persistence and multi-session

- Use `resume` with the id, never `continue`, when there are several sessions ("Required when you have multiple
  sessions") [docs:agent-sdk/sessions]. Broski passes its own UUID as `sessionId` for new sessions (D2).
- Two processes resuming one transcript "can lose messages" [docs:sessions]: Broski must keep "one host per session"
  and treat a terminal `claude` on the same session as watch-only (D28 does).
- A conversation running as a Claude **background session** (`claude --bg`/agent view) refuses an SDK resume with
  `session_held_by_background` (`d.ts:6843`): the phone should say "this session is running in Claude's background
  service" rather than a generic failure.
- The system prompt (with Broski's `append`) is recorded at the first request and reused on resume until compaction
  (`d.ts:2602-2629`): Broski's phone-writing guidance only reaches sessions that started under Broski, or after a
  compaction.

### 5.6 Restart survival (open item §1): what the SDK and CLI offer today

Question: when the bridge dies (SIGKILL by the supervisor), can a hosted Claude Code run go on, or be picked up? What
exists, with sources:

| Route | What exists | Does it solve open item §1? | Effort / risk |
| --- | --- | --- | --- |
| **A. Resume + automatic continuation of the interrupted turn** | `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`: "automatically resume if the previous session ended mid-turn. Used in SDK mode so the model continues without requiring the SDK to re-send the prompt" ([docs:env-vars]); `_MAX_AGE_MS` bounds it; continuation text `CLAUDE_CODE_RESUME_PROMPT`; cut-off tool calls dropped unless `CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS=1`; the continuing turn's frames carry `resume_reason` (default `'interrupted_turn'`, or the host's `CLAUDE_CODE_RESUME_REASON`) and `user_message_uuid` naming the interrupted prompt (`d.ts:4050-4060`). Anthropic's own remote workers use exactly this for "a worker restart" (`d.ts:4057-4059`) | **Partly.** The run is not kept alive; it is re-run from the transcript after the new bridge resumes the session. The running Bash command, background tasks and any pending ask are lost and re-asked by the model. A crash also loses the last unsaved messages on some providers (fixed for first-party in 2.1.336: "a resumed conversation sometimes missing its last messages after a crash or kill", CC-CL 2.1.336) | **Small** (set the env var, resume sessions that the owner journal shows were mid-run, map `resume_reason` to a new RunId). Risk medium: behaviour after a SIGKILLed host is **UNCONFIRMED** until a real-CLI test |
| **B. A holder owns the CLI's stdio; a new bridge rejoins** | Public seam: `spawnClaudeCodeProcess` returning any `SpawnedProcess` (`d.ts:2687`, `d.ts:10709`). Rejoin support in the CLI: the `initialize` response lists `pending_permission_requests` "so a client joining an already-initialized session learns about in-flight prompts" (`d.ts:445-455`, `d.ts:472-482`); a repeated `initialize` is followed by a `background_tasks_changed` snapshot (`d.ts:4141`, SDK-CL 0.3.239); `Query.reinitialize()` exists "after a transport gap (e.g. reattaching to a daemon whose ring buffer evicted frames ...)" and redelivers asks to `canUseTool` (`d.ts:3390-3415`). Desktop's SSH helper does the same job: "task survives disconnect via the helper" [docs:desktop] | **Yes, if it works:** the CLI never sees the bridge die (the holder keeps stdin open, so 2.1.333's "end background work once the host is gone" never fires), and a new bridge's `query()` reconnects through the holder, re-initializes and gets the pending ask back. The holder must buffer frames while no bridge is attached (the CLI keeps no replay), as Pi's holder does | **Large** (a second holder kind, a stream-json relay, replay buffer, adoption at start). Risk high: a *fresh* `query()` sending `initialize` to an already-running CLI is described for multi-client remote sessions, not documented for this case (**UNCONFIRMED**); the SDK also passes per-launch flags (`--output-format stream-json --verbose --input-format stream-json`, `--await-initialize` when options ride the initialize request, seen in `sdk.mjs`) that a holder would have to swallow |
| **C. Run phone sessions as Claude background sessions** | `claude --bg` sessions live under Claude's supervisor service, survive the terminal and sleep, restart from the saved conversation after shutdown within 48 h [docs:agent-view]; `claude -p --resume <id> "prompt"` sends a prompt to a running background session [docs:sessions]; Broski already watches terminal sessions and answers their asks through the `PermissionRequest` hook (D28, D29) | **Yes for survival, at a cost:** no SDK attach (`session_held_by_background`; feature request #113388 open), so no live deltas, no `canUseTool`, no `interrupt`/`setModel`/`setPermissionMode` (an attach with `--permission-mode`/`--model` is refused [docs:sessions]); agent view is a research preview with "not a stable interface" state files | Medium; risk medium-high (preview feature, loses most live controls) |
| D. Remote Control re-attach | internal `enableRemoteControl({reattachSessionId, keepSessionOnExit, workSecret})` (`mjs`) | Only through Anthropic's relay; and RC itself does not survive the local process dying [docs:remote-control] | Not acceptable for Broski |
| E. `PreToolUse` `defer` | ends the turn on one tool call, resume later with `-p` [docs:hooks] | Only for a parked ask in `-p` with one tool call per turn; not for live runs | No |
| F. `SessionStore` | moves transcripts between hosts | Transcripts only, no process | No |

**Recommendation.** Do **A** first: it is supported, small, and is what Anthropic does for its own worker restarts. Then
measure, with the real CLI, a SIGKILLed bridge mid-tool: does the resumed turn finish the task, what does the person see,
does a pending ask come back once. If the re-run is not good enough (lost Bash output, repeated side effects), spike
**B** with a throwaway holder before committing, because its key behaviour (a fresh SDK `initialize` rejoining a live
CLI) is not documented. Also make the supervisor stop the bridge with SIGINT/SIGTERM and a grace period before SIGKILL,
so `close()`/`interrupt()` can land a clean turn end for runs that are not in the middle of a tool call.

### 5.7 Smaller notes

- Do not break the `for await` loop on `result`: `prompt_suggestion`, task notifications and `session_state_changed`
  follow it (`d.ts:6602-6606`, [docs:agent-sdk/agent-loop]).
- `session_state_changed: idle` is "the authoritative turn-over signal" (`d.ts:6790`), stronger than `result` when
  background agents are still running. Broski uses it (D8).
- Reset any "background work running" indicator when the CLI process restarts; `background_tasks_changed` is
  per-process (`d.ts:4141`).
- `assistant` messages arrive one per content block with a shared `message.id`; dedupe usage by id; `supersedes` tells
  you to remove earlier messages after a refusal fallback (`d.ts:4032-4068`).
- A cut stream always ends with `message_stop` since CLI 2.1.290; an open tool block at `message_stop` is incomplete
  [docs:agent-sdk/streaming-output].
- Cost fields are estimates; never bill from them [docs:agent-sdk/cost-tracking].

## 6. Short list for the phone, and what Broski does by hand

At most ten, each small enough to judge on its own; none is a commitment.

| # | Feature | Why a phone user wants it | Effort | Risk |
| --- | --- | --- | --- | --- |
| 1 | **Resume interrupted turns after a bridge restart** (`CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`, `resume_reason`) | A run started from the phone keeps going after a daemon restart instead of ending with "say continue" (open item §1) | S | M: needs a real SIGKILL test; possible repeated side effects of the cut tool call |
| 2 | **Stop one background task** (`stopTask`, `perTaskStopAffordance`, from `background_tasks_changed` rows) | Kill a runaway dev server or stuck subagent without stopping the whole turn | S-M | M: declaring the affordance changes Stop's meaning (D9); first attached client wins |
| 3 | **Plan limits from the CLI** (`rate_limit_event` live, `usage_EXPERIMENTAL_…()` on demand) instead of calling `/api/oauth/usage` with the user's token | Same numbers, no direct use of the person's OAuth token, works on whatever the CLI is signed in to | S | M: the method is named EXPERIMENTAL and needs a live host. Done with `rate_limit_event` alone (`bridge/usage/claude-plan.ts`), with no HTTP fallback |
| 4 | **Truthful mode after a change** (record `setPermissionMode()`'s returned `mode`, 0.3.332) | The phone shows the mode actually in force (auto can fall back to default) | XS | L |
| 5 | **Richer questions**: `toolConfig.askUserQuestion.previewFormat:'markdown'`, and send `annotations[q].unanswered:'skipped'` when the person skips (capability-gated) | Option previews (code, layouts) render with Broski's formatter; Claude learns a skip was a skip | S | L |
| 6 | **"What is running now" on reopen**: `tool_progress.description` (0.3.333), `thinking_tokens`, `task_progress.summary` | A phone that opens mid-call can say "Running `npm test`" or "thinking (2.1k tokens)" at once | S | L |
| 7 | **Prompt suggestions** (`promptSuggestions:true`, `prompt_suggestion`) | One-tap next prompt; "nearly free" (rides the prompt cache) | S | L: suppressed near limits and in plan mode; arrives after `result` |
| 8 | **Faster first reply** (`startup()` WarmQuery for the next new session; `prewarm()` later) | New-session-from-phone latency is felt most | M | M: `prewarm` is @alpha with many refusals; a warm spare costs ~250 MB |
| 9 | **Session hygiene**: `title` for phone-started sessions, `archiveSession()` as a soft hide, `tagSession()` | Lists stay readable without deleting | S | L |
| 10 | **MCP needs-auth notice** (`mcpServerStatus()` `needs-auth`/`failed`) | Explains why a tool silently isn't there | S | L (sign-in itself stays on the Mac) |

**Things Broski does by hand that the SDK now provides** (each with whether to switch):

| Broski by hand | SDK native | Switch? |
| --- | --- | --- |
| Plan usage via `GET https://api.anthropic.com/api/oauth/usage` with the user's OAuth token (removed: the meter now takes `rate_limit_event`, `bridge/usage/claude-plan.ts`) | `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` (`d.ts:3471`), `rate_limit_event` (`d.ts:6465`) | Yes when a host is live (item 3) |
| Session pages from `readdir` + `getSessionInfo` for keyset paging (`cc/store/list.ts:1-6`) | `listSessions({dir, limit, offset})` (`d.ts:1227`), no longer opens every file (0.3.331) | No: offset paging shifts under new sessions; Broski's reason stands |
| Delete = move to OS trash (`cc/store/mutations.ts:106`) | `deleteSession()` (`d.ts:741`), `archiveSession()` (`d.ts:153`) | Keep trash for delete (undo); consider archive (item 9) |
| Own prompt queue, one item per run (`cc/live/queue.ts`, D9) | CLI `priority:'later'` queue + internal `cancelAsyncMessage`/`updateQueuedMessage`/`sendQueuedNow` | No: the CLI batches `later` sends into one turn and the per-item controls are internal |
| `interrupt({cancelQueued})` typed locally (`cc/sdk/interrupt.ts`) | Runtime supports it; d.ts does not declare it (issue #516) | Keep; drop the local type when the SDK declares it |
| Discovering terminal `claude` processes from `~/.claude/sessions/<pid>.json` (`cc/terminal/cli-processes.ts:2`) | `claude agents --json` lists background and interactive sessions with `status`/`waitingFor` [docs:agent-view] (CLI, not SDK; covers agent-view sessions) | Maybe: richer state ("waiting for permission prompt"), but a CLI call, not an API |
| Catalogue probe = a throwaway `query()` (`cc/process/probe.ts`) | `startup()` returns the same `initializationResult()` and keeps the process for the next session (`d.ts:10801`) | Maybe (item 8) |
| Denial wording copied from the binary (D18) | `decisionClassification:'user_reject'` + `tool_result_meta` (internal) | No: the words are what the model reads |
| Installing the terminal hook by writing `settings.json` (`cc/terminal/hook-install.ts`) | `updateSettings()` allows only `outputStyle`/`effortLevel` (`d.ts:3369-3380`) | No alternative |

## 7. Open questions

| # | Question | What would settle it |
| --- | --- | --- |
| 1 | After a SIGKILLed bridge, does `resume` + `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` continue the cut turn sensibly (cut Bash call, pending ask, background tasks), and within what `_MAX_AGE_MS`? | A real-CLI test: start a run with a long Bash call and a pending ask, SIGKILL the bridge, resume with the env var, record the frames (`resume_reason`, re-asked tool) |
| 2 | Will a fresh `query()` whose `spawnClaudeCodeProcess` hands back a holder's pipes be accepted by an already-initialized CLI (second `initialize`), with pending asks redelivered? | A spike: holder keeps `claude` alive; second SDK instance connects; check `pending_permission_requests` and that the CLI does not exit on `--await-initialize` or argument mismatch |
| 3 | Does Anthropic's "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK" ([docs:agent-sdk/overview]) cover a personal tool that drives the user's **own installed, already signed-in** `claude`? And is reading the user's OAuth token to call `/api/oauth/usage` acceptable? | Anthropic's written answer, or the Consumer/Commercial Terms text; until then item 3 of §6 reduces exposure |
| 4 | Do `askUserQuestionTimeout` or `dialogExpiry` in a user's settings ever settle an ask that reached Broski through `canUseTool`/`onElicitation`? Types say permission prompts have no park deadline (`d.ts:240-245`); `askUserQuestionTimeout` text names "the Claude desktop and web apps" | A test with `askUserQuestionTimeout:'60s'` and `dialogExpiry:'1m'` in a temp user settings file, an unanswered AskUserQuestion and an MCP elicitation |
| 5 | Will `enableRemoteControl`, `command_lifecycle`, `tool_result_meta` and `interrupt({cancelQueued})` become public, or change? | Issues #460 and #516; each SDK bump's `sdk.d.ts` diff; Broski's frame-fixture re-record (`CC_SPIKE_RECORD=1`) |
| 6 | Status of #470 (canUseTool control channel after a timeout), #493 (Write/Edit auto-approved inside cwd), #515 (missing `decision_reason_type`), #465 (SessionStart with streaming input) | Read the issue threads with comments (the reader saw only bodies) |
| 7 | Which MCP protocol revision does Claude Code 2.1.336 negotiate by default, and does elicitation follow the `2026-07-28` MRTR shape internally? | `claude --debug` against a test server that offers both revisions; or a changelog line |
| 8 | Do the Claude mobile apps use the `/browser` SSE transport? Remote Control's announcement date and plan rollout | A primary Anthropic post (X search was unavailable in this session; secondary sources give 2026-02-24 for the announcement, UNCONFIRMED) |
| 9 | With `perTaskStopAffordance` declared, does Broski's Stop still end subagents that the person thinks of as part of the turn? | A test with a foreground subagent, a background subagent and a background shell, then `interrupt()` |
| 10 | Is `claude agents --json` (or the supervisor) stable enough to be Broski's terminal-session discovery, and does `claude -p --resume <id> "prompt"` to a background session give back a turn id Broski can track? | Agent view leaving research preview; a test of the command's stream-json output |
