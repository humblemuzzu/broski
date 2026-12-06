# The Broski bridge core

Status: the core of the rebuild. It speaks the [contract](../contract/README.md) (protocol **1.0**) to phones and the `AgentBackend` interface to adapters. Production registers Pi, Claude Code and Antigravity (`server/contract-backends.ts`); the contract is the only protocol.

Code: `packages/bridge/src/core/` (one concept per file), wired into the existing connection layer by `packages/bridge/src/server/contract-seam.ts`.

**Contents.** [1 What it owns](#1-what-the-core-owns) · [2 Layout](#2-layout) · [3 Data flow](#3-data-flow) · [4 The seam](#4-the-seam-into-the-running-bridge) · [5 Sessions](#5-session-lifecycle) · [6 Streams](#6-streams-seq-epoch-replay) · [7 Interactions](#7-interactions) · [8 Prompts](#8-prompts) · [9 Fitting the link](#9-fitting-every-message-to-the-link) · [10 Backpressure](#10-backpressure-and-the-rate-limit) · [11 Trust](#11-what-the-core-does-not-trust) · [12 Versioning](#12-versioning) · [13 Layers](#13-layers) · [14 Numbers](#14-numbers) · [15 Client core](#15-how-the-client-core-plugs-in) · [16 Adding a backend](#16-adding-a-backend) · [17 Tests](#17-tests) · [18 Limits](#18-limits-and-open-risks) · [19 Observing](#19-observing-sessions-and-answering-from-outside) · [20 Holding](#20-holding-a-session-open-with-no-client) · [21 Answering without control](#21-answering-a-session-without-control) · [22 The workspace](#22-the-workspace) · [23 Bridge-raised asks](#23-asks-and-notices-the-bridge-raises) · [24 Fallbacks](#24-fallbacks-for-what-a-backend-lacks) · [25 Clocks](#25-the-run-clock-and-the-cache-clock)

## 1. What the core owns

What no backend provides (contract README §5, §8, §9, §10, §12):

- the **backend registry**: the only way to reach an adapter; backends start beside the listeners, never before them;
- one **live stream per open session**: the `OpenSession`, the live state built with the contract's own `applyEvent`, the `seq` of every event, the **epoch** of the stream, and a bounded **replay log**;
- **viewers and fan-out**: live events go only to the clients attached to the session, catalog news to every client that said `hello`;
- **attach and reattach**: a replay from the log when it reaches back in the same epoch, else a snapshot;
- the **keep-open rule**: a session with work in flight stays open, viewed or not;
- the **interactions desk**: every answer checked by `answerProblem`, first answer wins, no automatic answers;
- **prompt idempotency** across what an adapter cannot see: a session closed and reopened, and a bridge restart;
- **one answer per request**, whatever the adapter does, within a deadline;
- **every wire message within the link's cap**, never cut mid-JSON;
- the **wire boundary**: every inbound frame bounded and checked against the contract's zod schemas, every outbound message checked too;
- the **workspace requests**' answers and the **terminal viewers**: which clients a terminal's output goes to (§22);
- **asks and notices the bridge raises itself** (`BridgeCore.raiseExternalInteraction`, `emitExternalNotice`), for a tool an agent calls that no adapter knows of (§23);
- **fallbacks** for a backend without a native queue, steer or fork, each on only when the bridge asks for it (§24);
- each session's **run start** and **prompt cache window**, across every backend (§25).

What it does not do: anything backend-specific. For an adapter's runs, blocks, tools, asks and queue it never mints ids (adapters do, README §4) and never synthesizes `interaction_resolved` (adapters do, README §9); it mints ids and resolves only the asks it raised and the prompts it queued itself (§23, §24). It never branches on the backend id.

## 2. Layout

| File | Concept |
|---|---|
| `core.ts` | `BridgeCore`: assembles the parts; `addBackend`, `connect`, `dispose`; announces a backend that lands. |
| `ports.ts` | What the core needs from the bridge around it: `ClientLink`, `CoreLog`, `CoreClock`, `DirectoryPolicy`, `PromptJournal`, `WorkspaceHost` (with its `TerminalSink`). |
| `backend-registry.ts` | Backends by id, their start and the wait for it, capability descriptors, status with fault containment, dispose. |
| `catalog-feed.ts` | Catalog news to every negotiated client; a deleted session's stream ends here. |
| `session-hub.ts` | Open on first use, at most one `OpenSession` per session, idle close, `session_replaced`, removal, the open and close deadlines, shutdown. |
| `keep-open.ts` | `holdsOpen(snapshot)` and the idle-close delay. |
| `holds.ts` | The holds of §20, counted per session key, moved with a replaced session. |
| `live-session.ts` | One stream: checks adapter records, applies them, numbers them, logs them, fans them out; `sync` for attach; `reconcile` with the adapter's snapshot. |
| `session-sink.ts` | The sink an adapter gets: never throws, holds early records, follows a replacement. |
| `event-log.ts` | The bounded replay window. |
| `client.ts` | One connected app: `hello` state, attached sessions and the places reserved for attaches under way, per-session ordering of attach/detach, a send that never throws. |
| `interaction-desk.ts` | Answers: validation, first-answer-wins, stale vs not found. |
| `prompt-ledger.ts` | Prompt idempotency: accepted results by `(session, clientRequestId)`, in-flight sharing, journal. |
| `protocol-server.ts` | Inbound frame → `ClientMessage`: size bound, shape walk, schema; the `hello` gate; the rate-limit answer; one answer per request within the request deadline; outbound check and fit. |
| `message-shape.ts` | The bounded walk that runs before the schema. |
| `deadline.ts` | `within` (work or a fallback at a deadline), `settled` (a call's outcome, throws included). |
| `request-routes.ts`, `workspace-routes.ts` | Every request type to its handler, the workspace's in the second (exhaustive: a missing one does not compile). |
| `context.ts`, `controlled.ts` | The handler context, `onBackend` (the backend a request names, waited for while it starts), `viewed` (the session the client views, for a request that acts on it) and `controlled` (that session's control too, for the eight control requests). |
| `answering.ts` | `interaction.answer`: the viewed session's answerer (its control, or its `answer` without control), then the desk (§21). |
| `requests-catalog.ts`, `requests-sessions.ts`, `requests-live.ts` | The handlers: backend-wide reads; session mutations and reads; attach, detach and session control. |
| `results.ts`, `directories.ts`, `secure-path.ts`, `paged-read.ts`, `session-key.ts`, `same-state.ts` | Result and error builders; the directory policy and the path policy's refusals; re-reading a page that is too large; session keys and log labels; snapshot equality. |
| `replacements.ts`, `attach-redirect.ts` | Which stream replaced which, bounded and kept across restarts; answering an attach to a replaced session with the session that continues it. |
| `frame.ts`, `well-formed-json.ts` | The `{"type":"contract","message":…}` frame, and the prefix every frame begins with; `wellFormedJson` writes it (and the daemon feed's frames) with every lone UTF-16 surrogate as U+FFFD, which serde_json would otherwise refuse, losing the whole frame. |
| `observer.ts` | `CoreObserver`, `ObservedEvent` (an event with the state before and after it, and `describe()`), and the `Observation` that hands every published event to the observer (§19). |
| `bridge-answer.ts` | `answerFromBridge`: a person's answer from outside the attached phones, through the interaction desk (§19). |
| `wire-fit.ts`, `snapshot-fit.ts`, `text-elision.ts` | Fitting a message to the link: run items, free text, the event fallbacks. |
| `workspace-handler.ts`, `requests-workspace.ts`, `requests-terminal.ts` | The workspace requests: `served` and `fitted` (an answer read again smaller to fit), the files, git and terminal handlers (§22). |
| `terminal-viewers.ts` | The clients attached to each terminal, and the sink the workspace's terminals publish to (§22). |
| `requests-usage.ts` | `plan.usage`: the `UsageReader` port's answer, `unsupported` when the bridge has none. |
| `session-extras.ts` | `SessionExtras`: what the bridge keeps on an open session beside the adapter's state (its asks, its queue, a start or steer under way, who waits for the run to end); a replacing stream takes it over. |
| `bridge-layer.ts` | `BridgeLayer`: the bridge's asks, its queue and the cache window laid onto every snapshot phones get, the attach's reconcile included, so an adapter that knows nothing of them is never resynced for leaving them out. |
| `external-interactions.ts` | `ExternalInteractions`: the asks and notices the bridge raises on a session itself (§23). |
| `fallbacks.ts` | `CoreFallbacks`: routes a prompt, a queue cancel or a fork to a fallback when it is on and the backend lacks the capability, and describes the backend with what the fallbacks add (§24). |
| `bridge-queue.ts`, `steer-fallback.ts`, `portable-fork.ts` | The three fallbacks: a queue, stop-and-start steering, a fork with a context handoff (§24). |
| `run-clock.ts`, `cache-clock.ts` | `RunClock` (each active session's `runStartedAt`) and `CacheClock` (each session's `Usage.cache`) (§25). |
| `locate.ts`, `handoff.ts` | Which session a terminal's program runs (§26); a session let go to a terminal (§27). |

Outside `core/`: `server/contract-seam.ts` (the seam, §4; it installs the observer and exposes `answer`, §19, and gives the core the workspace, §22), `server/json-lines-journal.ts` (a journal file) with `contract-prompt-journal.ts` and `contract-replacement-journal.ts` (the two it keeps), and `workspace/workspace-host.ts` (the `WorkspaceHost` the seam passes).

## 3. Data flow

```
phone ──link──▶ server/connections.ts ──{"type":"contract"}──▶ seam ──▶ ProtocolServer ──▶ handler ──▶ AgentBackend / SessionControl
                                                                                                    │
phone ◀──send queue (sendPayload)◀── CoreClient ◀── LiveSession.publish ◀── SessionSinkRouter ◀─── adapter sink.emit
phone ◀──send queue ◀── CoreClient ◀── CatalogFeed ◀── registry host ◀───────────────────────────── adapter catalog.emit
```

An adapter record goes: sink (never throws) → `SinkRecord` schema check → `applyEvent` → `seq` → envelope → fitted frame, encoded **once** → replay log → every viewer → the hub (`interaction_resolved`, `session_replaced`, keep-open review). Everything on that path is synchronous, so no viewer can see events out of order and an attach is atomic (§6). A viewer's link that throws costs that viewer the frame and nothing else: `CoreClient.send` contains it.

## 4. The seam into the running bridge

The contract is the only protocol on a client socket. Every message travels in one frame type in both directions:

```
{"type":"contract","message":<ClientMessage | ServerMessage>}
```

The rest of the bridge knows the core only through `server/contract-seam.ts` (`ContractSeam`):

| Call | Where it comes from |
|---|---|
| `receive(ws, raw)` | `server/connections.ts`, for every frame of a client socket after the socket cap (`BROSKI_MAX_WS_MESSAGE_MB`, 15 MiB, which closes the socket) and the per-socket rate limit. The core serves a `contract` frame and answers anything else, unparsable text included, `invalid_message`. |
| `refuse(ws, raw)` | `server/connections.ts`, when the rate limit refuses a frame: answered `error{rate_limited}`, not served. |
| `disconnect(ws)` | A client socket closed. |
| `answer(session, answer)` | The daemon's feed relays a lock-screen decision (§19). |
| `hold(session)`, `release(session)` | The Claude Code hook receiver (§20). |
| `locate(facts)`, `handoff(session)` | The daemon's feed: `link_locate` (§26) and `link_handoff` (§27). |
| `raiseExternalInteraction(session, spec, signal)`, `emitExternalNotice(session, notice)` | The bridge's MCP server (`src/mcp/`, through its `McpBridgeSink`) (§23). Nothing mounts that server on a listener yet. |
| `start()`, `stop()` | `server.ts` starts the backends once the listeners are bound, and stops the core among the shutdown's disposals, inside the teardown budget. |

The frame is not run through any prototype-poison or depth guard of the connection layer on purpose: legal contract data names keys (form field keys, free JSON in `editedInput`) such a guard refuses, and nesting it refuses, while the contract's strict schemas never merge an object into another. A contract frame inside a JSON array or batch is not served (the contract has no batch). Replies go through the send queue (§10).

## 5. Session lifecycle

- **Open on first use**: an attach (`acquire`) or a `session.create` (`open({kind:"new"})`). Concurrent attaches share one open. A session closing is not opened again until its `close()` has finished: at most one `OpenSession` per session at a time (README §5 rule 12).
- **Deadlines on the adapter.** An `open` that has not resolved within 30 s fails `backend_error` (an attach answers `internal` with that code); an `OpenSession` it hands over later is closed at once, and the next open of that session waits for that close. A `close` waited for more than 30 s is logged and waited for no longer. An adapter that does not answer has broken its liveness, and without these one wedged call would keep a session from ever opening again; rule 12 holds for every adapter that answers.
- **The sink holds early records.** `open` resolves with the snapshot; records the adapter emits after that moment but before the hub's continuation runs are held and published in order, on top of that snapshot (README §5 rule 1).
- **Keep-open rule** (README §5 rule 3). `holdsOpen(snapshot)`: an active run, a pending interaction, a compaction or retry under way, accepted input still queued, or a background task running. While it holds, the session stays open with or without viewers, so no ask is raised to nobody and no event is lost from the log. The queue is included because closing would strand accepted input an adapter may hold in its own memory.
- **Idle close**: once a session is idle and unviewed, it closes after `idleCloseMs` (60 s). Any viewer change and every event passes through `reviewIdle`, which schedules or cancels the timer. A created session nobody attaches to closes the same way.
- **Replacement**: `session_replaced{session}` is the old stream's last event. A new stream (new epoch, `seq` from 1) takes over the same `OpenSession`, sink and in-flight answers (one shared set of claims) under the new id. Viewers of the old stream are let go and attach to the new one. The core records which stream replaced which (`Replacements`: the old stream's epoch to the new session and its epoch, so a chain is followed from the first epoch alone): at most 4,096 records, none older than 30 days, appended to `replacements.jsonl` beside the prompt journal and loaded at start. A client that attaches with a `resume` of one of those epochs, or whose attach was under way when its session was replaced, is answered `replaced{epoch, session}` with the successor's own capabilities, opened for the purpose and kept for the attach that follows (README §12.2). A session replaced and then reopened under its old id is a new stream with a new epoch, which no record names.
- **Removal**: a catalog `session_removed` ends the session's stream and lets its viewers go.
- **Shutdown** is the one time busy sessions close: `dispose` retires every stream and disposes every backend, whose pending asks expire (README §9). An open or a backend that lands after it is closed or disposed as it lands.

## 6. Streams, seq, epoch, replay

- `seq` is 1, 2, 3… per stream, without gaps (README §7). The epoch is a UUID per stream: a reopened session, a replaced one and a restarted bridge each start a new one.
- The replay log keeps the newest 4,096 events or 4 MiB of their frames, whichever is less (always the newest event). It is meant for a phone that drops off for a moment: past that window one snapshot is cheaper to send than the events it replaces.
- `session.attach{resume}` answers `replay{afterSeq}` when the epoch matches and the log still holds every event after `resume.seq`; otherwise `snapshot{lastSeq}` (README §12.2). A `resume.seq` beyond the stream's newest is a snapshot too.
- **Atomic attach.** From the reconcile to joining the viewers nothing awaits: the core checks the adapter's snapshot (below), computes the sync, sends the answer, sends the replayed frames, then adds the client. No event can fall between the sync and the first live event. An answer that could not go out as given (it did not fit the link) leaves the client viewing nothing.
- **Reconcile** (README §5 rule 2). At every attach the core compares its live state with `OpenSession.snapshot()`, as JSON with keys in any order. They differ only when the adapter broke the rule; then the adapter's state wins, published as `resynced`.
- Per client, attach and detach of one session run in arrival order, and a control request waits for the attaches and detaches sent before it, so `attach; prompt; detach` sent back to back act in that order without serializing unrelated requests.

## 7. Interactions

- **Every answer is checked by `answerProblem` before any adapter sees it** (README §2 rule 6). A faulted answer is `invalid_input` and changes nothing.
- **First answer wins** across phones (README §9, §12.3). An answer on its way to the adapter claims the interaction; another is `stale`. If the adapter refuses the first, or throws, the claim is released and the next answer may go. A resolved interaction is remembered, so a late answer is `stale`, not `not_found`.
- The other phones see the end as the adapter's `interaction_resolved`, or the core's for an ask the bridge raised itself (§23).
- **Two kinds of ask, one desk.** An adapter's ask is answered through its session's answerer (§21); an ask the bridge raised is answered through the waiting caller (`ExternalInteractions.answerer`, tried first). Both pass the same `answerProblem` check, first-answer-wins and `stale` memory, from a phone (`answering.ts`) or the lock screen (`bridge-answer.ts`).
- **Re-delivery**: pending interactions are in every attach's snapshot and in replayed `interaction_requested` events.
- **No timeout policy.** The core never answers on anyone's behalf: an interaction ends only when a human answers or cancels it, or the backend withdraws it or lets it expire. A phone may come back hours later and the ask is still there. `Interaction.expiresAt` is the backend's own deadline, shown, never acted on. (The request deadline of §11 answers a *request* the adapter never answered; it answers no interaction.)
- A session that can only be watched (`controllable: false`) answers every control request `unsupported`. An answer is refused too, unless the session takes answers without control (`OpenSession.answer`, §21).

## 8. Prompts

- `PromptInput` is checked by the contract schema at the wire (text 1 MiB, images 4 MiB of base64 together, lists 1,000).
- **Idempotency** (README §10): a repeat of an **accepted** `clientRequestId` gets the first result and reaches no backend; a rejection is not remembered; a repeat that arrives while the first is on its way shares its result. The ledger keeps 10,000 accepted prompts by `(session, clientRequestId)`, across a close and reopen of the session.
- **Across bridge restarts**: the prompt journal, a JSON-lines file (`prompts.jsonl` in the journal directory, `~/.broski/core` once backends are served, `0600` in a `0700` directory; the replacement journal is `replacements.jsonl` beside it, written the same way, README §5), loaded at start, appended per accepted prompt, compacted to the newest 10,000 past 20,000 lines. Unparsable lines are skipped and rewritten away at the next start; after an append that failed part-way the next one starts on a line of its own. An I/O failure is logged; the in-memory ledger goes on. Under test isolation, a journal path inside the real home throws before anything is written.
- The adapter still de-duplicates within an open session and passes the id to backends that persist it (README §10); the ledger covers what it cannot see.

## 9. Fitting every message to the link

The link carries one message of at most `linkMessageLimitBytes` (8 MiB by default, `BROSKI_LINK_MESSAGE_MB` 1–8). The core fits every frame to it, measured in UTF-8 bytes of the whole `{"type":"contract",…}` frame, and never cuts JSON:

1. **As it is**, when it fits.
2. **A snapshot sheds its run's oldest items** (attach answers and `resynced` events) when that alone makes it fit, counted in `run.droppedItems`, the contract's own mechanism for a run past its bound; the transcript has them once the run ends. The newest items stay whole.
3. **Otherwise the rest of the message is over the cap by itself, so free text is cut** (`text-elision.ts`) with every item kept: every string longer than a common length is cut to it, the longest that fits, never below 1,024 units, with `…` where it was cut. The length is measured, not guessed: an estimate from each string's bytes per unit, corrected by each measured overshoot, finds a length that fits, and interpolation between it and the nearest that does not (a bisection after any step that did not halve the gap) finds the longest; a typical message takes five to eight encodings. Only strings longer than `MAX_PATH_CHARS` are free text: every id, name, option value, path and URL the contract carries is bounded at or below it. An open block's text and a running tool's output keep their newest part, since the deltas that follow extend them; everything else keeps its start. Never cut: a form field's `when` condition values (they decide what the phone shows), cursors and image bytes (outside the scopes). An interaction whose editable input or plan is cut is sent as not editable, so a phone never sends a cut copy back as an edit. The result is checked against `ServerMessage`.
4. **When even text at its floor does not fit beside every item**, the snapshot sheds items as in step 2 and its text is cut again.
5. **Paged reads** (`sessions.list`, `transcript.read`) are read again with a smaller page first: a shorter page is still a page, and the adapter mints the cursor for what it returned. The workspace's sized answers (§22) shrink the same way; a file's content, a diff's lines and terminal output are never cut as free text.
6. **When nothing fits**: an event becomes `resynced` with the live state after it (which can shed run items), and when not even that fits, an `error` event saying what was left out (code `unknown`, not retryable). An answer becomes `error{internal}` with the sizes. A catalog event is dropped and logged.

Each event is fitted once, at publish, and every viewer and the replay log get that same frame.

## 10. Backpressure and the rate limit

Every contract frame goes through the send queue's `sendPayload` (`transport/send-queue.ts`), per socket, never blocking another: a link socket may hold its own window (`BROSKI_LINK_BACKPRESSURE_MB`, 32 MiB) in the socket plus as much again in the queue; past that it is closed with 4013, the daemon redials, and the phone reattaches with its last `{epoch, seq}` and gets a replay or a snapshot. A network (loopback) socket is shed at 4 MiB with 1013. Memory per client is therefore bounded by the queue's windows; memory per session by the replay window; sessions per client by 32 viewed at once, counting attaches still under way.

Inbound, a socket has one token bucket (`BROSKI_RATE_LIMIT_*`: 60 a second, bursts of 150, then 10 s refused). A frame it refuses is answered by the core, `error{rate_limited}` with the frame's `requestId` when it is readable, and not served. Answering means parsing the refused frame, which costs far less than the link takes to deliver it.

## 11. What the core does not trust

"Don't trust even our own code":

- **Inbound**, in order, each failure `invalid_message` with the `requestId` when it is readable: the frame must be exactly `{type, message}`; at most `MAX_MESSAGE_BYTES` (8 MiB, the contract's whole-message bound); within the shape walk (`message-shape.ts`: at most `MAX_CLIENT_MESSAGE_VALUES` 50,000 JSON values, no list or object over `MAX_LIST_ITEMS` 1,000 entries, nothing nested 67 deep), whose bounds are exactly what `ClientMessage` allows (a test derives them from the generated JSON Schema); then `ClientMessage` (strict objects, bounded values). The walk exists because the schema's cost grows with every value it checks and every issue it reports: a prompt with two million attachments cost 1 s and 1.8 GB before it, a bounded walk after. Nothing but `hello` is served before a `hello` with the same major. No prototype-poison guard runs on contract frames (§4), so free JSON (`editedInput`) reaches an adapter with whatever keys the phone sent, `__proto__` and `constructor` included: an adapter copies such a value (spread, `structuredClone`) and never merges it into another object (`Object.assign`, a deep merge). Records zod parses (form values) drop a `__proto__` key.
- **Workspace paths**: every path a workspace request names goes through the bridge's path policy in the workspace host (`resolveSecurePath`), which says why it refuses one: outside the allowed bases or led out of them by a link (`forbidden`), missing (`ENOENT`/`ENOTDIR`: `not_found`), unusable (a control character, a name too long: `invalid_input`), a link loop (`invalid_input`), shut by the system (`EACCES`/`EPERM`: `forbidden`), or failing otherwise (`backend_error`) (contract README §20.4). `core/secure-path.ts` holds the verdict type and the one mapping from a refusal to a `Rejected`. The bases are home, then `/` (`getDefaultAllowedPaths`): the phone browses and starts sessions anywhere on the machine, as a paired phone already runs any command in a terminal. A bridge from source narrows them through `BROSKI_ALLOWED_BASE_PATHS` (the tests do); a compiled one ignores it.
- **Directories**: every `cwd` a request names (`models.list`, `commands.list`, `modes.list`, `sessions.list`, `session.create`) goes through the same policy (`DirectoryPolicy` is `resolveSecurePath`: allowed bases, realpath, symlinks) and reaches the adapter canonical, or is refused with the code the workspace gives the same path (`forbidden` outside the bases, `not_found` when missing, and so on). Paths inside a prompt (`attachments[].uri`) reach the adapter as sent: the agent reads files anyway, and each adapter owns how its backend resolves them.
- **Adapter records**: each is checked as a `SinkRecord`; an invalid one never reaches a phone, and the adapter's own snapshot replaces it (`resynced`) when that snapshot is valid. Records arriving after a close are dropped.
- **Adapter snapshots**: checked at open (an invalid one fails the open, and the session is closed), and reconciled at every attach.
- **Adapter answers**: every response is checked as a `ServerMessage` before it leaves; an invalid one is replaced by `error{internal}`.
- **Adapter faults**: a method that throws, at once or later, answers its request `error{internal}` and is logged; a thrown or invalid `status()` becomes an unusable status with an `error` issue (README §11.4); a failed `dispose` is logged and the rest go on; a factory that fails leaves the bridge running without that backend and says why to every request that names it. Neither sink ever throws into the adapter (README §2 rule 7).
- **Adapter liveness**: every request is answered within `REQUEST_DEADLINE_MS` (120 s, longer than any wait of the core's own); one the adapter never finishes is answered `error{internal}` and its late result is dropped. Opens and closes have their own deadlines (§5).
- **Log lines** quote every string a phone chose (request ids, session ids), so a phone cannot write a line of its own into the bridge's log.

## 12. Versioning

`hello` is mandatory. Bridge and app talk only when `major` is equal (README §12.4); another major is `unsupported_version` and ends the talk: the client's sessions are let go, and an attach already under way is refused rather than completed. The minor the client names is not kept: 1.0 has no per-minor view, no stand-in frame for an older client and nothing the core cuts for one. The answer carries the bridge's protocol and version.

## 13. Layers

`bun run check:layers` (CI) judges `src/core/` too (`scripts/contract-gen/layers.ts`):

- `src/core/` may import only itself, the contract (not `contract/testing/`), `zod`, and `CORE_INFRASTRUCTURE`: `state/bounded-map` and `transport/send-limits` (`frameBytes`).
- Those infrastructure modules are judged as well: they may import only `zod` and each other, so the core reaches nothing through them.
- So the core never imports `connectors/`, `handlers/`, `runtime/`, `server/`, `types/`, `logging/`, `adapter-kit/`, `backends/<id>/` or a `node:` module.
- `src/adapter-kit/` is what adapters share (`ask-desk.ts`, `cursor.ts`, `image-cache.ts`, `image-read.ts`, `phone-text.ts`, `safe-trash.ts`, `jsonl.ts`, `stdio-child.ts`, `cli-version.ts`, `bounded-json.ts`, `rejections.ts`, `unified-diff.ts`, `live-state.ts`, `promotable-view.ts`, `ports.ts`): it may import only itself, the contract (not `contract/testing/`), `zod` and `node:` built-ins (not `node:module`), never the core, the server or a backend's SDK. `src/backends/<id>/` may import it; the core may not.
- Adapters still may not import the core; they reach it only through the `AgentBackend` they hand the registry.

## 14. Numbers

| What | Value | Where |
|---|---|---|
| Idle close delay | 60 s | `keep-open.ts` |
| Replay window | 4,096 events or 4 MiB | `event-log.ts` |
| Sessions one client views at once | 32, attaches under way included | `requests-live.ts` |
| Accepted prompts remembered | 10,000 (journal compacts past 20,000 lines) | `prompt-ledger.ts` |
| Replaced streams remembered | 4,096, none older than 30 days (journal compacts past 8,192 lines) | `replacements.ts` |
| Resolved interactions remembered | 10,000 | `interaction-desk.ts` |
| Shortened text keeps at least | 1,024 UTF-16 units | `text-elision.ts` |
| Frame cap, outbound | `linkMessageLimitBytes`, 8 MiB | `server/limits.ts` |
| Frame cap, inbound | `MAX_MESSAGE_BYTES`, 8 MiB | `contract/limits.ts` |
| JSON values in a client message | `MAX_CLIENT_MESSAGE_VALUES`, 50,000 | `contract/limits.ts` |
| Nesting of a client message | 67 (`MAX_JSON_DEPTH` + 3) | `message-shape.ts` |
| A request waits for a backend still starting | 30 s from its start | `backend-registry.ts` |
| An adapter's open, or a close waited for | 30 s | `deadline.ts` |
| A request, start to answer | 120 s | `protocol-server.ts` |
| Prompts the bridge queues per session | 32 | `bridge-queue.ts` |
| A fallback steer waits for the run to stop | 10 s | `steer-fallback.ts` |
| A handoff, offer to release (§27) | 8 s; the backend's release 5 s of it | `handoff.ts`, `contract/backend.ts` |
| A portable fork's handoff | 65,536 UTF-16 units, tags included; 50 transcript pages read at most | `portable-fork.ts` |
| Handoffs waiting for a first prompt | 256, for 24 h | `portable-fork.ts` |
| Run starts and cache windows remembered | 512 each, for 24 h | `run-clock.ts`, `cache-clock.ts` |

## 15. How the client core plugs in

- Wrap every request in `{"type":"contract","message":…}` and read the `message` of every `contract` frame with the generated models of `ServerMessage`; the contract has no keepalive of its own, so the client keeps the socket alive as its transport does.
- Send `hello` first. Keep `{epoch, seq}` per attached session from every `event`, and reattach with it after any reconnect; apply a `snapshot` sync by replacing the session's state, a `replay` by applying what follows.
- `backends.list` gives the backends ready now. A `catalog{backend, status_changed}` for a backend the app has not listed means it has just landed: list again.
- `error{rate_limited}` means the request was not served: wait a few seconds and send it again.
- Mirror `applyEvent`; treat `resynced` as a replacement; expect `droppedItems > 0` on a long run; expect `…` in very long text; re-read the transcript's newest page at `run_finished` (README §8).
- After `session_replaced`, attach to the new id. An attach whose answer is `replaced{session}` (a phone that was away) says the same: attach to `session` instead, without `resume`. After `session_removed`, drop the session.

The shared Rust client core ([mobile-core.md](../mobile-core.md)) does all of this.

## 16. Adding a backend

- Write `backends/<id>/`, export a `BackendFactory`, and register it in `server/contract-backends.ts` (`contractOptions`: `backends: [[id, factory]]`). Nothing in the core changes.
- Take what `adapter-kit/` already has (an asks ledger, page cursors, phone-safe text, a trash move, an image cache) rather than writing it again (Pi uses its `phone-text` directly; Claude Code keeps its own copies).
- Leave out a queue, steering or fork the backend cannot do natively: the bridge serves them (§24).
- Factories start once the bridge listens (`contract.start()`), all at once and in the background: a request that names a backend still starting waits for it up to 30 s from the start, then is answered `unknown_backend` saying it is still starting; a backend that lands later is announced to every client (`status_changed`). A factory may take as long as its backend needs, but report an unreachable service through `status()` rather than failing.
- Pass the conformance suite.
- Once backends are registered the journals (`prompts.jsonl`, `replacements.jsonl`) default to `~/.broski/core`; pass another `journalDirectory` to move them.

## 17. Tests

- Unit, in process (`__tests__/helpers/core-rig.ts`: the core, the fake backend, in-memory clients that check every frame against `ServerMessage`, a manual clock): `core_protocol`, `core_streams`, `core_session_lifecycle`, `core_control`, `core_interactions`, `core_wire_fit`, `core_text_elision`, `core_wire_guards`, `core_adapter_guards`, `core_backend_start`, `core_backend_registry`, `core_event_log`, `core_keep_open`, `core_session_keys`, `core_prompt_journal`, `core_replacement_journal`, `core_session_replacement` (a phone away, a chain, the memory's bounds, a successor not yet open), `core_seam`, `core_observer` (what the observer sees, `describe`, a failing observer), `core_bridge_answer` (an answer from outside the phones), `core_session_hold` (§20), `core_watched_answers` (§21), `core_external_interactions` (§23), `core_bridge_queue`, `core_steer_fallback` and `core_portable_fork` (§24), `core_run_clock` and `core_cache_clock` (§25), `core_plan_usage`, `core_well_formed_json`; the layer rules in `contract_layers`. The adapter kit is tested on its own in `adapter_kit`.
- Adapters that differ from the fake in one way live in `__tests__/helpers/core-adapters.ts` (`wrappingSessions`, `changedSession`, `Gate` for a call that waits for the test); faults are made by wrapping the fake (`adapt`), never by mocking the core.
- End to end over the real link path (`__tests__/helpers/core-bridge.ts`: a real bridge with the fake registered, phones on its unix socket through `link/unix-ws.ts`): `core_e2e_link` (hello, broken frames and frames that are not contract frames, two phones, steer and queue, catalog, interactions across phones), `core_e2e_resilience` (replay and stale-epoch snapshot, a slow phone, a burst of large answers to a phone that is not reading, a phone cut off at its link window, a loopback client shed at its own window with 1013, keep-open, the snapshot of a long run at a 1 MiB cap), `core_e2e_seam` (a closed socket's sessions, stop, keys an object merge would misread, the rate limit, an oversized frame, backends starting after the bridge listens) and `core_e2e_replacement` (a replaced session told to the phone that comes back, also after a bridge restart). The queue under them is tested on its own in `send_queue.test.ts`.
- No sleeps: the fake works in microtasks, so `setImmediate` is its quiescence; timers run on the manual clock (`whenPending` waits for another process to schedule one); e2e waits on frames.
- Workspace, with the real workspace host (path policy, git, the native PTY helper, built from `native/pty/` when missing by `helpers/native-pty-library.ts`): `core_workspace` (no workspace, the bounds before the schema, answers read again smaller, the viewer rule, `term_exited`, a replay that does not fit, an event that breaks the contract) and `core_e2e_workspace` (files, git and a terminal over the real link, shutdown ending terminals); the behaviour of each part in `workspace_files`, `workspace_git` and `workspace_terminal`.
- **Mutation check**: `bun run mutate:core` (`scripts/mutate-core.ts`, mutants in `scripts/mutate-core/`) applies each of 283 mutants (one guard changed or removed) of the core, the seam, the journals, the reducer, the layer rules, the field-key rule, the contract's `sessionAnswerer`, the workspace rules, and the bridge's asks, fallbacks and cache clock (`smarts-mutants.ts`, 54 of them) to a copy of the bridge and runs these tests; `--check` only verifies that every mutant still matches its file. Every mutant is killed except the ones listed with the reason they change nothing a test can see (memory only, speed only, or a guard no input can reach).

## 18. Limits and open risks

- **Fitting has a floor.** A message whose non-text part alone (ids, names, lists of short strings, deep tool input JSON) exceeds the cap cannot fit; it then falls to the §9 fallbacks. No real backend produces one; a 1 MiB cap (`BROSKI_LINK_MESSAGE_MB=1`) makes a 4 MiB image unreadable (`error{internal}`), and a session whose pending ask cannot fit cannot be attached until the ask ends.
- **Cut text is lossy.** A phone that edits a prefilled `text` interaction cut by §9 sees the `…` where it was cut; so does a form field's `defaultValue` longer than the cut length, which the phone would send back as the field's value if untouched. Only defaults past 4,096 characters can be cut.
- **Held-open sessions are not counted.** A session with a run, an ask, a compaction, a retry or queued input stays open with no viewer and no limit on how many, each with its replay window: that is the keep-open rule and "no automatic answers" taken together.
- **A wedged adapter call is answered, not cancelled.** The contract has no cancellation, so the request deadline answers the phone while the core still awaits the adapter's promise; each such call holds its continuation until the adapter settles it.
- **The live state is only as legal as the adapter's events.** `applyEvent` bounds text but not how many blocks, tools or asks are open at once; an adapter that opens more than 1,000 makes the live state break the contract, and attaches answer `error{internal}` until they close.
- **The adapter's `session_replaced` id must be fresh.** The hub does not merge two streams under one id.
- **A replacement is remembered by stream, for 30 days.** A phone away longer, or whose record fell out of the 4,096, attaches to the old session as it was left. Reading the old session's transcript is never redirected (the history is still there); only an attach that resumes the ended stream is.
- **An idle socket is closed.** Bun's `idleTimeout` (`BROSKI_WS_IDLE_TIMEOUT_SECONDS`, 120 s by default) closes a client socket that stays silent.
- **A watch-only session** shows asks it cannot answer, and the terminal that owns it answers them, unless its adapter offers `OpenSession.answer` (§21).
- `session.attach.result` has no `Rejected` member, so an open the adapter refuses for a reason other than `not_found` is `error{internal}` carrying the rejection's code and message. Giving the answer a result union would change its shape, a major change; the error carries everything meanwhile.

## 19. Observing sessions and answering from outside

Something outside the core needs two things the phones' protocol does not give it: to know what every open session does whether or not a phone views it, and to relay a person's answer that was given somewhere other than on an attached phone. In the bridge that is the daemon's feed (a push when a run ends or an approval waits, and an allow/deny tapped on a lock screen: [bridge-feed.md](../connectivity-v2/bridge-feed.md)). The core stays within its layer rules by exposing two small things and importing nothing from `server/`:

- **`CoreOptions.observer?: CoreObserver`** (`observer.ts`). `observe(observed)` is called once for every event of every open session, after the event reached every viewer and the desk's bookkeeping, in the order the events were published, the `resynced` the core makes itself included. `ObservedEvent` carries the session, the time, the event, the live state **before** and **after** it (the state before is what a run's finished items are read from: the run is gone from the state after `run_finished`), and `describe()`, which reads the session's row from its backend (`getSession`): title, cwd. `describe()` never throws and gives `undefined` when the backend rejects, answers a row that breaks the contract, throws, does not answer within 30 s (`SESSION_CALL_DEADLINE_MS`) or is gone. The observer only watches: it holds no handle to a session, and an observer that throws costs it that event, is logged, and never reaches the adapter or the phones.
- **`BridgeCore.answer(session, answer)`** (`bridge-answer.ts`). A person's answer from outside the attached phones. It goes where a phone's answer goes (`InteractionDesk.answer`): `answerProblem` against the live interaction before any adapter sees it (`invalid_input`), first answer wins (`stale`), a rejection or a throw releases the claim. The session must be open: a pending interaction keeps it open (keep-open), so a session that is not has nothing to answer (`not_found`); a session that can only be watched answers `unsupported` unless it takes answers without control (§21); an adapter that throws or does not answer within 120 s (`REQUEST_DEADLINE_MS`) is `backend_error`. Nothing here answers on anyone's behalf; the caller relays a decision a person made.

The seam wires both: `createContractSeam` passes `contractFeedObserver` (`server/link-feed/feed.ts`) as the observer and exposes `answer` on the `ContractSeam`; `server.ts` hands that to the feed's decision path. To get the state before an event, `LiveSession.publish` keeps it and `LiveSessionDeps.published` / `HubDeps.onEvent` carry it (`record`, `before`).

## 20. Holding a session open with no client

Something outside the core may need a session open that no phone views: a Claude Code permission prompt raised by a `claude` in a terminal, which the bridge's hook receiver hands to the adapter to raise on that session ([Claude Code adapter README](../backends/claude-code/README.md) D29). Only an open session's asks get keep-open, the observer feed (the push, the lock-screen answer) and the snapshot a phone attaching later is sent. The core gives it one pair of calls, reached from `server/` only through the seam (`ContractSeam.hold`, `release`):

1. **`BridgeCore.hold(ref)`** opens the session if it is not open, by the path an attach takes (`SessionHub.acquire`: concurrent opens shared, the previous close awaited, the 30 s open deadline, an invalid snapshot refused), and counts one holder of it. It resolves `{status:"accepted"}` once the session is open, or the open's `Rejected` (`not_found` for a session the backend does not have, `backend_error` for an open that failed or timed out); a backend the bridge does not serve is `not_found`; it never throws. An open that fails takes its hold back.
2. **Holds are counted per session**: each `hold` needs its own `release`, and a release of a session nobody holds does nothing. While at least one hold stands the session is not idle (`reviewIdle`), viewed or not, with or without work in flight.
3. **`BridgeCore.release(ref)`** drops one hold. With none left the session follows the rule every session follows: it stays open while it has work in flight (a pending ask among it) and closes once idle and unviewed, after `idleCloseMs`.
4. **A hold is not an answer.** Nothing about holding answers, withdraws or expires an interaction, and no timer comes with it: an ask raised on a held session ends only as any ask does (§7). A holder that wants it answered from outside the phones relays a person's decision through `BridgeCore.answer` (§19).
5. **A hold follows its session.** When the backend replaces a held session (`session_replaced`), its holds move to the new stream (`holds.ts`), so the successor stays open; the holder releases the id it named, and the release follows the move however many replacements later.
6. **Bridge shutdown closes held sessions** like every other (§5): `dispose` retires every stream, and a hold after it is refused.

## 21. Answering a session without control

A session the phone may only watch can still raise an ask a person should answer: the terminal permission prompt of §20 is raised on a session a terminal `claude` writes, which opens without `control` (Claude Code adapter README D28, D29). Giving it a `control` would let a phone prompt, steer and stop a session a terminal owns. So an adapter offers `OpenSession.answer` on such a session instead (contract README §5 rule 14), and the core routes answers to it, nothing else:

1. **What answers a session** is `sessionAnswerer(open)` (contract): its `control`, or the session itself when it has `answer` and no `control`, or nothing. A session with both answers through `control`, as the conformance rule on watched sessions requires of every adapter anyway.
2. **`interaction.answer` from a phone** (`answering.ts`) keeps the rule of every request that acts on a session (`viewed`): the client must view the session, once its earlier attaches and detaches have run, or it is `not_attached`. Then it goes to the session's answerer through `InteractionDesk.answer`, the same `answerProblem` check, first-answer-wins, claim and `stale` memory as an answer to a controllable session. A session with no answerer is `unsupported`, as before.
3. **`BridgeCore.answer`** (§19, the lock screen) keeps its own rule: no client and no attach, the session must be open (a pending ask or a hold keeps it so), and it reaches the answerer through the same desk.
4. **Every other control request** on a session without `control` (`prompt`, `abort`, `queue.cancel`, `task.stop`, `model.set`, `thinking.set`, `mode.set`, `compact`) is `unsupported` whether or not it takes answers (`controlled`); so are `compact` and `task.stop` on a session whose control lacks the method.
5. **Nothing new waits or answers.** No timer comes with it, nothing answers on anyone's behalf, and keep-open applies as to any ask: the pending ask keeps the session open with no viewer, and a holder (§20) keeps it open before the ask is raised.
6. **An answer is the ask's own.** A reply the ask offers that ends its run (`cancel{stopRun: true}`, a permission option that `stopsRun`) passes the desk like any reply and reaches the adapter, which decides what its backend can do with it on a session it does not run (Claude Code: the hook decision's `interrupt`). There is no `abort` here: the phone can stop nothing the ask does not offer.

The app shows an ask's Answer by `SessionCapabilities.answer` and the composer by `controllable` alone.

## 22. The workspace

The phone's files, git and terminals (contract README §20) are served by the bridge, not by an agent backend. The core reaches them through one port, as it reaches adapters through `AgentBackend`, and imports nothing from `src/workspace/` or `src/server/` (§13).

1. **The port.** `CoreOptions.workspace?: WorkspaceFactory`, `(sink: TerminalSink) => WorkspaceHost` (`ports.ts`). The host has `info`, `files` (`list`, `read`, `search`), `git` (`status`, `diff`, `stage`, `unstage`, `commit`, `branches`, `checkout`, `log`), `terminals` (`list`, `open`, `attach`, `input`, `resize`, `close`) and `dispose`. Every method answers a contract value, `Rejected` for what it could not do, and checks every path against the bridge's path policy itself. `attach`, `input` and `resize` are synchronous. The seam passes `workspaceFactory` (`workspace/workspace-host.ts`) with the production policy; a core without one answers every workspace request `unsupported` (the core tests' rig, unless a test gives it the real host).
2. **One answer each.** Workspace requests are routed in `request-routes.ts` like every other: after `hello`, under the request deadline and the connection's rate limit, their frames bounded by the shape walk and checked by the schema first. A host that throws answers `internal`, as an adapter does.
3. **Sized answers.** A listing, a file read, a search, a status, a diff, the branches and the log are read with a size (entries, bytes, characters) starting from the request's own or the contract's bound; while the answer does not fit the link, `fitted` reads it again smaller (`pageWithinFrame`). A shorter page keeps its cursor and a shorter read says `truncated`, so nothing is lost; file content, diff lines and terminal output are never cut as free text (`wire-fit.ts`).
4. **The viewer rule for terminals.** `term.attach` asks the host for the replay and adds the client to the terminal's viewers (`TerminalViewers`) with nothing awaited in between, so the replay ends exactly where its first live output begins. The host publishes each `term_output` and `term_exited` to the sink; the core checks it against the contract (one that breaks it is dropped and logged), fits it once and sends that frame to the terminal's viewers only, through each client's ordered send. A client that is not attached gets nothing.
5. **Where viewing ends.** `term.detach`; a client that disconnects or says `hello` in another major; `term_exited`, after which nothing follows, so an exited terminal has no viewers and no client views more terminals than run (at most `MAX_TERMINALS`). Attaching to an exited terminal answers its replay and adds no viewer, and an answer that did not reach the client (it did not fit the link) adds none either.
6. **Input in order.** `term.input` and `term.resize` need the client attached (`not_attached` otherwise) and reach the host before anything awaits, so keystrokes arrive in the order they were sent.
7. **Shutdown.** `BridgeCore.dispose` disposes the workspace beside the backends: every terminal ends.

## 23. Asks and notices the bridge raises

An agent may call a tool the bridge serves itself rather than its adapter (a bridge MCP tool such as `broski_ask`). Its question has no adapter to raise it or take its answer, so the core raises it on the session's stream beside the adapter's asks (`external-interactions.ts`), reached from outside the core only through the seam (§4):

1. **`BridgeCore.raiseExternalInteraction(session, spec, signal)`** holds the session (§20), mints the interaction's id, and publishes an `interaction_requested` on the session's stream. Every viewer, every attach's snapshot (`BridgeLayer`) and the observer (§19, so the lock-screen push) get it as they get an adapter's ask. The title and body are clipped to the contract's bounds; an interaction that still breaks the contract is logged and withdrawn without being raised.
2. **It blocks the run** when the session has one, unless `spec.blocksRun` is false; an ask that does not block names no run.
3. **It ends once**, and the promise resolves with how: `answered` with the person's reply; `withdrawn` when `signal` aborts, the hold is refused, or the run it blocks ends (withdrawn before that run's `run_finished` is published); `expired` when the session's stream ends without a successor. The core publishes the `interaction_resolved` and releases the hold.
4. **Its answer passes the desk** (§7): a phone's `interaction.answer` and a lock-screen decision (`BridgeCore.answer`) reach the waiting caller, not the adapter. A reply that ends the run (`cancel{stopRun: true}`, a permission option that `stopsRun`) also aborts the session's run.
5. **A replaced session keeps its asks**: the replacing stream takes over the session's `SessionExtras`.
6. **`BridgeCore.emitExternalNotice(session, notice)`** publishes a `notice` event on an open session (`not_found` when it is not open). `urgent` is accepted but not acted on: the daemon's feed has no alert for a notice.

Nothing here answers on anyone's behalf (§7): only the person, the caller's `signal` or the stream's end ends a bridge ask.

## 24. Fallbacks for what a backend lacks

`CoreOptions.fallbacks` (`fallbacks.ts`) turns on three things the core does for a backend that cannot; the seam turns on all three (`server/contract-seam.ts`). Each applies only when the backend lacks the capability natively, so a backend that queues, steers or forks itself never meets it (Claude Code and Pi do all three; Antigravity forks natively via ACP `session/fork`). Nothing else in the core writes prompt or system text: a compaction's instructions and every answer are the person's. What a fallback adds is in the backend's descriptor (`backends.list`) and the session's capabilities, so a phone offers exactly what the bridge serves.

- **Queue** (`bridge-queue.ts`), for a backend whose `promptModes` lack `queue`. A `queue` prompt that arrives while a run is active, or while a start is still on its way, is held by the bridge: at most 32 per session (`busy` past that), published as the session's queue after the adapter's own items (`queue_changed`), each cancellable (`queue.cancel`, `SessionCapabilities.cancelQueued`). The queue keeps the session open (§5). When the run finishes the head starts as a `start` prompt; when the run was aborted, or the head could not start, the queue is handed back to the composer (`input_returned`). A queue prompt to an idle session starts at once.
- **Steer** (`steer-fallback.ts`), for a backend whose `promptModes` lack `steer`. The steer aborts the active run, waits up to 10 s for its `run_finished`, then starts as the next run; what the bridge queued stays queued behind it. A run that does not stop in time, or a second steer while one is stopping the run, is answered `busy`.
- **Fork** (`portable-fork.ts`), for a backend with no `fork` method. The core creates a new session in the source session's working directory (through the directory policy, §11) and keeps a `<broski_context_handoff>` of the conversation's newest finished items up to the fork point (at most 65,536 UTF-16 units, from at most 50 transcript pages). The handoff is put before the text of the new session's first prompt that is not a command and fits within the prompt bound, and is dropped once that prompt is accepted. It is kept in memory only: at most 256, for 24 h, lost on bridge restart.

## 25. The run clock and the cache clock

Two bridge-wide clocks fill in what an adapter need not track itself:

- **`RunClock`** (`run-clock.ts`) keeps each active session's `runStartedAt` on its rows (`SessionSummary`): the start the open session's snapshot carries, else the one the adapter's row gives (a terminal run already under way when the bridge saw it), else the moment the bridge first saw the row active. At most 512 sessions, for 24 h.
- **`CacheClock`** (`cache-clock.ts`) keeps each session's `Usage.cache`, the prompt cache window the latest model request left. An adapter that knows the cache's lifetime reports `ttlMs` and `confidence`; the clock keeps that window, stamps `lastTouchAt` when the adapter gave none, and takes the latest request's `cachedTokens` and `promptTokens` from the growth of the session's totals when it gave none. An adapter that reports only cache read and write totals gets a window from them when they move, with no `ttlMs`, since none is known. Windows outlive the session's close (512, for 24 h), so a phone that reattaches to a warm session still sees its countdown and hit ratio. The phone counts down from `lastTouchAt + ttlMs`; the bridge sends no ticks.

## 26. Which session a terminal's program runs

The daemon links each terminal on the Mac to the conversation its program runs (plan §7.1,
[bridge-feed.md](../connectivity-v2/bridge-feed.md#terminals)). Only a backend can recognise its own programs, so the
question goes through the contract: `AgentBackend.locate?(facts)` (`contract/backend.ts`), with the terminal's
foreground process group and, when its provider knows them, its folder and agent.

1. **`BridgeCore.locate(facts)`** (`locate.ts`) asks every registered backend that has `locate` at once and answers the
   first session in the registry's order. It opens nothing, holds nothing and answers nothing.
2. **A backend's own sessions only.** An answer that is not a `SessionRef` of the backend that gave it is refused and
   logged, as is a throw; so is a backend that does not answer within 5 s (`LOCATE_DEADLINE_MS`). None of these costs
   another backend's answer.
3. **Unknown is not none.** A backend that could not tell answers `"unknown"` (`Located`), and a refused, thrown or late
   answer counts as one. When no backend names a session, the core answers `"unknown"` if any could not tell, and
   none only when every backend recognised nothing, so the daemon never unlinks a terminal because a listing failed.
4. **The seam** exposes it as `ContractSeam.locate`, which `server.ts` hands to the feed's `link_locate` path.

## 27. A session let go to a terminal

The person may continue a conversation the bridge hosts in a terminal on the Mac (plan §7.3,
[bridge-feed.md](../connectivity-v2/bridge-feed.md#handoff)). The terminal runs the agent's own CLI on the session, so
the bridge must first stop running it itself: two processes writing one conversation would split it. Only a backend
knows how its process of a session ends and how its CLI resumes one, so the question goes through the contract:
`AgentBackend.handoff?(ref)` (contract README §5 rule 16).

1. **`BridgeCore.handoff(ref)`** (`handoff.ts`) reaches the backend (`not_found` when the bridge serves none of that id,
   `unsupported` when it has no `handoff`).
2. **Keep-open first.** The hub refuses `busy` while the session holds open (a run, an ask, a compaction, a retry, queued
   input, a task in the background), while a holder pins it (§20), or while an open of it is under way
   (`SessionHub.endable`); the backend is not asked. Nothing is aborted to make room: the person waits for the run to
   end, or stops it themselves.
3. **Then the backend decides, with nothing changed.** `handoff` answers a `HandoffOffer` (`{resume: {cwd, argv},
   release}`) or refuses: `busy` while another process runs the session, `not_found`, `unsupported` for a subagent's
   conversation, `backend_error` without the user's CLI. A refusal passes through, and so does a throw or an offer with
   no runnable command (an empty `argv`, a word past the path bound, more than 64 words) as `backend_error`, logged:
   the session's stream, its `OpenSession` and its viewers stay as they were, and nobody reads a notice.
4. **Only an offer closes the session** (`SessionHub.end`, which checks keep-open again). Its stream leaves the hub, so
   nothing opens the session again until the handoff is over; its `OpenSession` closes, and only then is `release`
   called, so no prompt through the `OpenSession` can start the backend's process again while it ends.
   `release` ends the process with no grace and resolves once it is gone. Then the stream's last event is a `notice`
   (info) saying how that went: "goes on in a terminal on the Mac" when it was released in time, else "stays here: it
   could not move to a terminal on the Mac" (a release refused `busy` because the session was taken since the offer or
   its process outlived the backend's bound, a throw, the deadline); then its viewers are let go. A viewer acting on it
   afterwards is answered `not_attached` and attaches again, which opens the session again by its backend's own rule. A
   session that was not open has nothing to close and no stream to tell.
5. **Deadlines nest.** A backend's `release` keeps every wait within `HANDOFF_RELEASE_MS` (5 s, contract README rule
   16); the core gives the whole handoff — offer, close and release — `HANDOFF_DEADLINE_MS` (8 s), after which it answers
   `backend_error`, calls no `release` it has not called and lets a stream it closed end with the "stays here" notice;
   the daemon waits 10 s for the feed's answer, inside its 15 s for the phone's request, inside the phone's own 15 s and
   the link's grace. A close the hub's close deadline gives up on (§5) is never followed by `release`.
6. **Nothing answers for anyone.** No ask is answered, withdrawn or expired by a handoff; a session with one is `busy`.
7. **The seam** exposes it as `ContractSeam.handoff`, which `server.ts` hands to the feed's `link_handoff` path. A phone
   that attaches to the session afterwards opens it again by its backend's own rule for a session another process runs
   (watch-only while that process works: Claude Code D28, Pi §11, Antigravity §10).
