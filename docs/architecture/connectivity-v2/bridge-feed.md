# bridge-feed — the daemon's activity feed on the link socket

The Rust `broski-link` daemon must know what the machine's agents are doing while no phone is
attached: to push when one needs approval or finishes, and to keep the machine awake (`watch`).
What the bridge may send on this socket, and how far behind it may let the daemon fall, is in
[link-transport.md](link-transport.md).

## Connection

Upgrade the link unix socket with `x-broski-role: link-daemon` and the key the daemon wrote to
`~/.broski/link/bridge.key` in `x-broski-link-key`; no device id is required and a present one is
ignored.

The key is what a unix socket file cannot be: the socket is owner-only, but any process running as
the same user can still reach it. The daemon rewrites 32 random bytes, hex, mode `0600`, at every
start and passes `--link-key-file` to the bridge it supervises; the bridge re-reads that file on
every upgrade (so a bridge that outlives a daemon restart follows the new key without one of its
own) and answers **403** for a missing or wrong key, logging the rejection and never the key. A
bridge started without a key file is the dev case: it keeps the old unkeyed behaviour and says so
once. The feed is no device — out of `state.sockets`, no broadcasts, not counted
against `linkMaxClients`, no bridge requests — and everything it writes is ignored except
`{"type":"link_feed_ping"}` → `{"type":"link_feed_pong"}`, `link_decision`, `link_locate` (Terminals, below) and
`link_handoff` (Handoff, below), none of them longer than 1024 bytes. One at a time: a new feed closes the old with **4001**.

## Messages

```json
{"type":"link_busy","busy":true}
{"type":"link_event","kind":"approval","backend":"pi","session":"<id>","cwd":"<basename>","title":"<≤80>","body":"<≤200>","at":<unix ms>,"request":"<id>"}
{"type":"link_resolved","backend":"pi","session":"<id>","request":"<id>","at":<unix ms>}
```

A frame the feed cannot take is never held: Bun reports a dropped send (`0`) or one over the
socket's `backpressureLimit` (`-1`), and the bridge closes the feed with **4013** instead, so the
daemon redials a clean one rather than losing an alert in silence.

A feed that attaches is told everything it missed that is still true: `link_busy` with the current
value, then — byte for byte as they first went out — every `link_event` whose request is still
outstanding. An approval the phone may not have seen before the socket dropped reaches the daemon
again instead of being forgotten; one that was answered is not repeated.

`link_busy` goes out on connect with the current value, then on every change: `true` immediately,
`false` after a 3 s debounce so a handover between sessions does not flap. `kind` is `approval` (a
tool permission a lock screen can answer: it has a plain Allow and a plain Deny), `attention` (anything else that needs
the person, answered in the app: a question, a plan, a form, a permission that must be looked at closely), `done` (busy →
idle for 5 s, body = the first line of the final answer, as plain text) or `failed` (the run ended with an error or at a
limit). Once per request id; `cwd` is the basename, title and body are single-line, truncated, with no secrets or file
contents. `request` is on `approval` and `attention` only: it is the id a decision on this alert must echo.

`link_resolved` follows an `approval` or `attention` whose interaction ended without a decision from the feed (answered
in the app or on the Mac, taken back, expired): the daemon tells the phones that can drop a notification quietly to
take it down. An interaction a feed decision answered sends none — that phone already cleared it.

## Busy

A session is working while its run is active (`after.run` of an observed event); the machine is `busy` while any session
is. A session that never finishes is forgotten by the 30 min session TTL. Both backends reach the feed through the
core's observer (below), so nothing is parsed per backend.

## Contract sessions

The core (`src/core/`, [core README](../core/README.md) §19) tells an observer of every event of every session it has open,
with the live state before and after the event and a way to read the session's row from its backend (`describe()`: title,
cwd; nothing when the backend gives none or does not answer in time). The seam installs
`server/link-feed/feed.ts`'s `contractFeedObserver`; `contract-tap.ts` turns what it sees into the feed's messages, and
the same `LinkFeedTracker` and `LinkFeedRequests` carry them, so debounce, once-per-id and the 30 min TTL are the ones above.
`backend` is the session's backend id (`pi`) and `session` its session id; both reach the phone in the push, which is how a
tap finds the conversation.

| What the core observed | The feed says |
|---|---|
| a run is active (`after.run`) | `link_busy true` (idempotent per event, so a session whose track was forgotten, or whose snapshot was replaced by a `resynced`, is busy again) |
| `run_finished` with outcome `completed` | busy clears (3 s debounce); after 5 s idle one `done`, body = the first line that says something in the newest top-level `text` block of the run, as plain text (an open block is newer than a finished one; thinking and subagent blocks never; headings, bullets, emphasis, links, inline code and fenced code are stripped, prose is preferred to a heading); a run with no text is told by its newest top-level call (`Ran: npm test`, `Ran: make (exit code 2)`, `read: README.md`); `The run finished` when there is neither. The alert's `at` is the time the core observed the run end |
| `run_finished` `error` / `limit` | `failed`, title `<name> — failed` / `<name> — stopped at a limit`, body a sentence for the error code (`Sign-in was refused. Check the agent's login on your Mac.`) or limit (`It used all the turns it was allowed.`) — the backend's message is never quoted |
| `run_finished` `aborted` / `deferred`, or a `resynced` that drops the run | busy clears, no `done`: the person stopped it, or it will resume |
| a new run within the 5 s | no `done` (the timer is cleared by the run) |
| a pending interaction of kind `tool_permission` with a plain Allow and Deny | `approval`, `request` = the interaction id; body = `<agent> wants to <what the call does>`: `run <command>` (the command from the preview, or the `command`, `cmd` or `script` of the input, first line only), `edit`/`create`/`delete`/`rename` `<paths>` for file changes, `read`/`edit`/`access` `<paths>` (paths inside the session's folder shown relative to it), `open <host>`, else `use <tool>: <the input's quotable keys>` with an MCP tool as `<server> <tool>`. Never any file content or diff |
| a `tool_permission` with no plain Allow (`deliberate`, or only wider grants) | `attention` with the same words: the app shows it, a lock screen offers no verdict |
| any other pending interaction | `attention`, `request` = the interaction id; body = a `questions` ask's first question and the choices it offers (never a secret question's), a `plan_approval`'s heading and first line, a `choice`'s title and options, a `form` MCP server's name, else the ask's title or body |
| the interaction ends for any reason (`answered`, `withdrawn`, `expired`, `cancelled`), seen as `interaction_resolved` or as a `resynced` that no longer holds it | the alert's record is closed: no decision reaches it (`no longer pending`), a redialing feed is not told of it again, and unless a feed decision ended it, a `link_resolved` goes out |

`title` is `<session title, else its folder's name, else the backend's name> — <what happened>` (`finished`, `failed`,
`stopped at a limit`, `needs approval`, `has a question`, `plan ready`, `needs a choice`, `needs confirmation`,
`needs input`), the name cut to 50 characters; `cwd` is the basename of the session's cwd. The daemon's push carries
`title`, `body`, `backend`, `session` and `request` but not `cwd`, so the title is what tells two sessions of one backend
apart.

A new interaction is announced once its session's row has been read (`describe()` is asynchronous); one that ends in that
time is never announced.

**Only sessions the core has open are seen.** A session is open while a phone views it and while it has work in flight
(a run, an ask, a compaction, a retry, queued input — the keep-open rule), so a run started from a phone or a pending
approval is always seen; a session nobody attached to since the bridge started, whose run a terminal `pi` began, is not
until the core opens it.

## Decisions

The feed is the one connection allowed to answer a pending request; a device socket's
`link_decision` is an unknown message like any other. The answer goes to the core as a person's answer (`ContractSeam.answer`, core README §19), so
no per-backend decision logic exists here.

```json
{"type":"link_decision","backend":"claude-code","session":"<id>","request":"<id>","decision":"allow"|"deny"}
{"type":"link_decision_result","request":"<id>","ok":true|false,"error":"<short>"|null}
```

`allow` is allow-once — the grant a single tap gives on the phone, never an always-allow.

`request` is the interaction id; the answer goes to the core's interaction desk, the same check, first-answer-wins and
`stale` memory as a phone's answer.

The record the alert left in
`LinkFeedRequests` carries the session, the interaction and the two replies the verdicts stand for, built when the alert
was made (`contract-replies.ts`):

- **allow** is the option with `effect: allow`, `scope: once`, that does not stop the run and needs no message — never a
  `turn`, `session` or `always` grant. It grants every item of a requested permission profile, since an allow must grant
  a non-empty subset. It is not given at all when the request is `deliberate` (the contract: the UI must not offer a
  one-tap answer) or has no such option.
- **deny** is the `deny`, `once` option that does not stop the run and needs no message.
- A verdict without a reply is `unsupported`.

The reply goes to `BridgeCore.answer(session, answer)`: a person's answer from outside the phones attached to the session.
It meets the checks a phone's meets — `answerProblem` against the live interaction before any adapter sees it, first answer
wins, a rejected answer releases the claim — and a deadline (120 s, then `backend_error`). The feed never answers by
itself: a verdict is the daemon relaying a person's tap. The feed's own record closes at the first decision (as above), so a
repeat tap is `already answered` before it reaches the core; it opens again when the core could not apply the verdict
for a passing reason (`busy`, `backend_error`, any rejection but the three below), so the next tap can answer.

| the core's answer | `error` |
|---|---|
| accepted | `null` (`ok: true`) |
| `stale`, `not_found`, `closed` (answered on a phone meanwhile, withdrawn, the session closed) | `no longer pending`, and the record stays closed |
| `invalid_input` (`answerProblem` refused it) and any other rejection | the rejection's message |

For a contract record the checks run in this order: `already answered`, `no longer pending` (taken back by the backend or
answered elsewhere), `unsupported` (an `attention` alert, or a verdict without a reply). A backend the contract names but
the feed was never told of a request for is `unknown request`.

A request is answerable only while its alert is outstanding: the feed holds one record per announced
id (24 h, 512 ids; a person may be hours from a lock screen) and closes it on the first decision, so a repeated tap can never answer twice.
`error` is `unknown backend`, `unknown request`, `already answered`, `unsupported`, `no longer
pending` (the backend had already dropped it), or the handler's own message.

**Unsupported.** A backend the feed does not know is refused with `unknown backend`; `unsupported` is
a request that needs an *answer* rather than a decision — an `attention` alert, such as a question.

## Terminals

The daemon asks which conversation the program in front of one of the Mac's terminals runs, so it can link the
terminal to its chat (`docs/architecture/shared-terminals-architecture-plan.md` §7.1):

```json
{"type":"link_locate","request":"l-7","group":4242,"cwd":"/Users/me/src","agent":"claude"}
{"type":"link_locate_result","request":"l-7","session":{"backend":"claude-code","sessionId":"<id>"}}
{"type":"link_locate_result","request":"l-8","unknown":true}
```

`group` is the terminal's foreground process group (a positive `pid_t`): the daemon reads the group of the pid the
terminal's provider names in front, so the question is the same whether the provider names the group's leader (Broski
terminals, tmux) or a member of it (herdr-core and Rex may), and a backend matches any process of its own in that group,
an agent a launcher (`npx`, a wrapper script, a shell function) started as a child included. `request` is the daemon's
own id (at most 64 characters), echoed by the answer, which it matches as it matches a `link_decision_result`. `cwd` and
`agent` are what the terminal's provider knows; the daemon cuts the agent to 64 characters and leaves the folder out
when the frame would pass 1024 bytes. A frame that is no such question is not answered.

The answer names a `session`, or has none when no backend recognises the program, or says `unknown: true` when none
named a session and at least one could not tell: it said so (a process listing that failed or ran out of time), threw,
took longer than 5 s, or named what is no session of its own. The daemon unlinks a terminal only on a definite none; an
unknown answer, like no answer, leaves the link it has. The question goes to `ContractSeam.locate` (`BridgeCore.locate`,
core README §26), which asks every backend's `AgentBackend.locate` at once and opens nothing: a backend recognises its
own programs (Claude Code by the CLI's register, Pi by its terminal link, Antigravity by the presence lock a process
holds, never the bridge's own).

Every `link_runs` entry says whether the core has the session open (`observed: true`), so the feed itself alerts about
its asks and its end, or knows its run only from the catalog (a terminal's run nobody opened, `observed: false`), which
the feed pushes nothing for. The daemon keeps a terminal's own alert quiet only for a session `observed` now or within
the last moments, never for one the list names from its catalog alone.

## Handoff

The person asks, from the phone, to continue a conversation the bridge hosts in one of the Mac's terminals
(`mux.handoff`, `docs/architecture/terminals.md` §7, plan §7.3). The daemon asks the bridge to let the session go:

```json
{"type":"link_handoff","request":"h-3","backend":"claude-code","session":"<id>"}
{"type":"link_handoff_result","request":"h-3","cwd":"/Users/me/src","argv":["/Users/me/.local/bin/claude","--resume","<id>"]}
{"type":"link_handoff_result","request":"h-3","error":"busy"}
```

`request` is the daemon's own id (at most 64 characters), echoed by the answer, which it matches as it matches a
`link_decision_result`; `backend` and `session` are a `SessionRef` (a frame whose pair is not one is not answered). The
request goes to `ContractSeam.handoff` (`BridgeCore.handoff`, core README §27), which refuses a session with work in
flight or a holder before anything ends, has the backend decide with nothing changed, and only once it accepts closes
the open session, has the backend end its own process of it, and ends the stream with a notice that says whether the
conversation moved. `error` is `busy` (work in flight, a process that has not ended, another process running the
session), `not_found` (no such session or backend), `unsupported` (a backend without `handoff`, a subagent's
conversation) or `failed` (anything else: a backend that threw, or a handoff not over within the core's 8 s, of which the
backend's release has 5 s). The bridge reads and answers the frame in `server/link-feed/handoff.ts`. The daemon waits
10 s for the answer, then
opens `argv` in `cwd` as a new terminal (`daemon/src/session/mux/handoff.rs`); no answer is `provider_offline` on the
phone. Nothing is answered or aborted on anyone's behalf.

## Tap points

Contract sessions: `contractFeedObserver` (`server/link-feed/feed.ts`), handed to `BridgeCore` by
`server/contract-seam.ts` as its `observer`; the core calls it from the hub, after an event has reached every viewer
(core README §19). The seam's `answer` is passed to `attachLinkDecisionPath` and its `locate` to `attachLinkLocatePath`
by `server.ts`, and its `handoff` to `attachLinkHandoffPath`.

## Known gaps

- **A session no phone has opened, and none the keep-open rule holds, is not observed.** A run that a terminal `pi` starts on
  a session the bridge has not opened produces no alert until the core opens the session.
- **A replaced session's open alerts are not followed.** After `session_replaced` the pending interactions live on under the
  new session id, but the feed's records name the old one: a decision on them is `no longer pending`.
- **An iPhone's alert is not taken down by the Mac.** `link_resolved` reaches Android through a data message that drops the
  notification silently; the relay has no background push for APNs and an alert push always shows, so the app takes an
  iPhone's alert down itself when it next reads the session as no longer waiting. Until then a lock-screen Allow on it
  gets `no longer pending`.
