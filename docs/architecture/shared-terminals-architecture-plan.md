# Shared terminals: the plan

**Status:** the build plan, corrected against the code and the live servers (RFC v3).
**Scope:** the terminals already open on the Mac in herdr-core (the Herdr desktop app's runtime), Rex and tmux, plus
Broski's own, reach the phone over Broski Link and can be watched, typed into and resized from the phone, without
touching Broski's chat GUI.

This file replaces RFC v2. RFC v2 was written from documentation and memory; three read-only audits (the link
transport, today's terminal stack, the external servers) and live probes of the servers running on the maintainer's
Mac found about forty wrong or missing facts. §2 lists what changed and why, so nobody reintroduces them.

---

## 1. What we are building, in one page

Today Broski is a native GUI over agents it hosts itself (Pi over RPC, Claude Code over the Agent SDK, Antigravity
over ACP). A conversation the person runs in a terminal on the Mac is a second brain beside Broski's: Antigravity
opens watch-only, Claude Code opens watch-only while busy, and the terminals Broski itself can open are Bun children
that die with the bridge, buried behind a chat's Files button, fed one request at a time as base64 inside JSON.

The fix is not to build a multiplexer. People already run their shells and agents inside one (herdr-core under the
Herdr app, Rex, tmux) and those already keep terminals alive, run a VT on the server, report agent state by OSC 7501
and know how to share one terminal between several screens. Broski becomes one more screen on them:

- **Plane 1, structured (kept as it is):** the bridge, the contract, the three adapters, the chat, the inbox, pushes,
  Live Activities, files and git. Nothing in this plan changes how a hosted session works.
- **Plane 2, terminals (new):** a terminal hub inside the `broski-link` daemon (Rust) talks to herdr-core, Rex and
  tmux over their local sockets, plus Broski's own daemon-owned PTYs for a Mac that runs none of them. Terminal bytes
  travel daemon → phone on two new link streams, binary, never through Bun, JSON or base64. Keystrokes are pipelined:
  no request waits for the one before it.
- **Fusion (later phases):** terminal agent status (OSC 7501, which herdr-core and Rex already parse) feeds the inbox
  and pushes; a terminal running a conversation Broski knows links to that conversation's chat (Reader) and back; the
  watch-only bar offers "Open live terminal" instead of a dead end.

Non-goals: no Broski multiplexer, VT server, holder processes, Mac CLI multiplexer or Mac app; no theme work; no SSH or
Tailscale dependency; no writing of any agent's settings or hooks; never an automatic answer to a prompt.

---

## 2. What the audits corrected (do not reintroduce)

### 2.1 Link transport

| RFC v2 said | The code says | Consequence |
|---|---|---|
| Capabilities are negotiated through `Hello.caps`/`Welcome.caps` | The fields exist (`proto/src/hello.rs:19-32`) but every production site sends `0` (`core/src/link.rs:79-80, 98-104, 305-310, 324-329`), the responder drops the peer's value (`Accepted`, `core/src/link.rs:54-62, 287-292`) and the client never reads `welcome.caps` (`:242-266`) | Phase 1 builds negotiation: carry caps through `Accepted`, set them on both `Welcome` sites (fresh and resume) and read them in the client handshake; expose the negotiated value on `Link`. Never bump `PROTOCOL_VERSION` (hard equality, `hello.rs:102-108`). |
| Unknown streams break old peers | Both ends drop an unknown stream silently (`daemon/src/session/wire.rs:86-101`, `session/src/engine/wire.rs:121`) | Old/new mixes do not break, but the daemon must not send mux traffic unless `CAP_MUX` was negotiated, or an old phone wastes bandwidth on frames it discards. |
| Priority preempts bulk "in microseconds" | Fragments of one message are emitted back to back (`proto/src/session.rs:108-125`) and may not interleave (`reassembly.rs:32-38`); only ACK/PING frames jump the queue | Priority is decided only when a whole message is handed to the link. Mux data messages stay ≤ 16 KiB. A large `STREAM_BRIDGE` message already encoded still delays everything behind it; that is a documented limit, not something Phase 1 claims to fix. |
| Daemon gates "MUX_CTRL up to 14 MiB of 16 MiB", `pending_mux_ctrl` exists | No such constant or slot; real gates are `gate_open`/`screen_gate_open` on the one global `link.unacked_bytes()` (`daemon/src/session/flow.rs:15-41`), real slots `pending_control`, `pending_device`, `pending_screen` (`actor.rs:128-139`), drained control → bridge → screen (`flow.rs:68-85`) | Phase 1 adds the `pending_mux_ctrl` backlog, drained right after control, and per-stream unacked accounting in `proto::Session` (first used by the phone's queue). `pending_mux_data` and the daemon's mux data gate come in Phase 2 with the first producer of mux output (§4.2). |
| `supervisor.rs:155` SIGKILLs the bridge | Line 155 is the `wait()` error arm; stop is SIGTERM then `start_kill()` after `STOP_GRACE = 10 s` (`supervisor.rs:175-187`) | Terminals still die on a bridge restart, because the bridge's own teardown deletes its PTYs (`core.ts:217-226`, `native-pty.ts:233-259`). |
| A quiet `Resolved` push dismisses the alert on iOS and Android | `Resolved` goes to FCM devices only (`push/policy.rs:43-55`); iOS shows it as "Answered" | Terminal pushes follow the same rule. |
| The daemon's feed tracks sessions (`feed/client.rs`) | Session tracking is in the bridge (`server/link-feed/tracker.ts`, `runs.ts`); the daemon keeps only pending answers | Push dedup between a terminal and a hosted session needs the bridge's knowledge (§7). |
| Reconnect events `Connected{resumed}` / `SessionReset` on the phone | The phone sees `LinkState::Connected { resumed, session_reset }` (`session/src/status.rs:29-35`); the daemon tears pumps down only on a fresh session (`actor.rs:353-391`) | Mux channels survive a resume untouched and are torn down (and re-opened by the phone) on a fresh session. |
| New-stream file list | Missing: `session/src/events.rs:81,131` backlog byte accounting, `session/tests/common/watch.rs:59`, `client/src/machine/state.rs`, `daemon/src/session/mod.rs` (`Input`, `Actor` fields) | All are in Phase 1/4's lists below. |
| Flood test in `broski-link-testkit` | testkit is not a dev-dependency of the daemon; `daemon/tests` has the right harness (`common::phone::Phone`, `scenario::pair_lan_phone`, `scripted::ScriptedBridge`, `fairness.rs`, `flow_control.rs`) | Phase 1's latency test lives in `daemon/tests`. |
| A per-stream CREDIT window between phone and daemon | The link already has acked, retransmitted, backpressured flow control (16 MiB unacked window, `proto/src/config.rs:22-23`); `STREAM_SCREEN` proves the pattern with no credit at all | No CREDIT frame crosses the link. The daemon credits herdr-core locally as it hands bytes to the link; when the phone falls behind, the daemon stops reading and the provider's own catch-up (herdr-core's repaint, Rex's reconnect) does the rest. |

### 2.2 Today's terminal stack and the apps

| RFC v2 said | The code says |
|---|---|
| iOS/Android send one request per keystroke | One request in flight; keystrokes that arrive meanwhile are coalesced into the next one (`TerminalPump.swift:57-103`, `TerminalViewModel.kt:209-229`). Paste and Enter from the prompt bar go as two requests (`TerminalScreen.swift:97-103`), so there is no atomic submit. |
| ~1,800 LOC deleted | ≈ 2,340 (pty 983, `native/pty` 148, requests-terminal 85, terminal-viewers 74, workspace-terminal 98, `client/src/terminal` 877, `TerminalOutbox` 54, Android send/deliver 22) plus edits in `bootstrap.ts:17,29-31` and `scripts/build.sh` (the PTY sidecar is on the compiled binary's boot path), `core/workspace-routes.ts`, `core.ts`, `core/context.ts`, `core/ports.ts`, `core/client.ts`, `scripts/mutate-core/workspace-mutants.ts`, and the Claude Code test harness `__tests__/claude-code/helpers/terminal-repl.ts:10-11`, which runs a real `claude` REPL on `workspace/pty/native-pty`. |
| `term.*` is a leaf file | `term.*` is part of the `ClientMessage`/`ServerMessage` unions (`protocol-workspace.ts:90-111`, `protocol.ts:69`, `schema-registry.ts`, `limits.ts:15-22` → Rust `constants.rs:29-34`, generated `workspace_terminal.rs`, fixtures). Deleting it is a contract change done with `contract:gen`. |
| `FloatingTabBar.kt` | Does not exist; `FloatingTabBar` is a composable in `app/TabBar.kt:60`. `TopLevel` lives in `app/Routes.kt:109-118`; `Navigator` and the tab bar iterate `TopLevel.entries`. |
| The watch-only hook goes in `ChatScreen` | The banner is `WatchingBar` in `Features/Chat/ChatBottomBar.swift:29,44-49,97-113` and `WatchOnly` in `feature/chat/ChatBottom.kt:130-131`, shown when `!capabilities.controllable` (derived in `contract/backend.ts:165-173`). |
| New `Route.muxTerminal` | iOS terminal screens hang off `Route.workspace(machineId:place:)` with `WorkspacePlace.terminal(id:)` / `.newTerminal(cwd:)` (`WorkspaceRoutes.swift:5-15`); a Terminals tab is a new `AppTab` case like `.usage` (`AppTabs.swift:5-47`). |
| Inbox fusion adds `target`/`live_terminal` to `InboxRow` | `InboxRow.session: SessionRef` is mandatory and is the key of the cache (`CachedRow`, `version: 1`), of `Seen`, of `KeptSession` (pin/mute), of navigation and of filters on both apps. A terminal-only row cannot be an `InboxRow`; it is its own row type merged at presentation (§7.2). "Pinned" is a phone-side section, not an `InboxState` (`NeedsYou < Working < Done < Idle`). |
| `SizeControl` "just works" on the phone | iOS: GhosttyKit 2.2.2026111701 derives the grid from the view's frame (`TerminalSurfaceOptions` has no grid size); a host-set size means sizing the view to `cols × cellWidth` by `rows × cellHeight` and fitting it to the screen. Android: `VtTerminal.resize(cols, rows, cellW, cellH)` is explicit, but the canvas measures its own box (`TerminalCanvas.kt:82-87`). Both need a deliberate host-size mode (§6.3). |
| Garbled bytes on reconnect today | A gap is answered with `reset` + RIS first (`TerminalModel.swift:188-195`) and `safe_trim_offset` never cuts inside a sequence (`terminal/state.rs:240-258`); the old path's real costs are one RTT per batch, a 64 KiB JSON ceiling and base64's 33 %. |
| `FilesScreen` untouched | "Open Terminal Here" lives in `FolderScreen.swift:143-148`, `FilesScreen.kt:69,79`, `FilesParts.kt:210`; they change to open a Plane 2 terminal. |

### 2.3 herdr-core, Rex, tmux (verified against source, the live servers and their own docs)

**herdr-core** (Apache-2.0, `github.com/herdrdev/herdr-core`; live `hc 0.1.23`; schema `schema/hc.openrpc.json`
version 0.1.23, `hc schema` prints it):

- It is "an agent-neutral terminal runtime, not a multiplexer": flat terminals (`terminal.list`, `terminal.run`) plus
  opaque versioned documents. **There is no spaces/tabs/panes API and no undo-close.** The Herdr app's layout is the
  document `herdr-app` (`spaces[].{id, folder, name, tabs[].{id, name, root}}`, `root` a row/column tree whose leaves
  are `{type:"block", content:{terminal:"t1fs"}}`), written by the app with `doc.set` (CAS on `version`). Broski reads
  it for grouping and never writes it.
- Terminal records (`address` like `t1fs`, `name?`, `labels`, `argv`, `cwd`, `state` live|finished, `pid?`,
  `exit_code?`, `cols`, `rows`, `status?` {state, kind?, progress?, app, title, msg}, `title`, `parent?`,
  `foreground?` {pid, name, argv, cwd}) carry **no `agent` field**: `hc ls` derives it. Broski derives `agent` from
  `status.app`, else `foreground.name`. Status for agy already reaches herdr-core today with no Broski hook.
  `terminal.list` merges other machines' terminals (addresses containing `/`, up to 3 s per unreachable machine):
  the connector ignores them and keeps `terminal.list` off any hot path. Herdr-app terminals also carry
  `labels.herdr.space` / `labels.herdr.tab`, which give grouping even before the document is read.
- The state directory also holds `<session>.holder.<hex>.sock` files that speak a different protocol: discovery dials
  only `<session>.sock`.
- Socket: `$XDG_RUNTIME_DIR/herdr-core/<session>.sock` when set, else `<state>/<session>/<session>.sock` with state
  `$XDG_STATE_HOME/herdr-core` or `~/.local/state/herdr-core`; `HC_SOCKET` overrides. Directory `0700`, socket
  `0755`. No auth: same-user is the boundary.
- Plain mode is one JSON-RPC 2.0 object per line; `hello {framed:true}` switches to frames
  `[channel u32 LE][kind u8][len u32 LE][payload]`, payload ≤ 16 MiB, channel 0 = JSON-RPC. Capabilities come back in
  `HelloResult.features`.
- Frame kinds (`crates/herdr-core/src/wire.rs:7-33`): 0 DATA, 1 CREDIT (`u32 LE`, window 256 KiB), 2 CLOSE,
  3 RESIZE (`u16 cols, u16 rows`), 4 FOCUS (`u8`), 5 FACTS (Display JSON + optional `size`), 6 AUTOMATIC_INPUT,
  7 SIZE_CONTROL (`u16 cols, u16 rows, u8 flags`). A viewer more than 4 MiB behind gets a fresh paint starting with
  `0x18`. **SIZE_CONTROL and the `size_control` attach param are newer than the 0.1.23 release**: they are on
  herdr-core's main branch, and the installed 0.1.23 advertises no `size_control` feature (live `hello` features:
  `framed, attach, events, status, shell, resize_notifications, automatic_input, restart_environment,
  put_chunks`), so a connector must work without them (terminals.md §4: the size is then told from `size` events).
- `terminal.attach` params: `terminal, cols, rows, display, history, observe, resize_notifications, resumed,
  caller`, plus `size_control` on a core that advertises it — **no `automatic_input` param** (it is a hello feature
  and an `AttachResult` field). In 0.1.23 the leader is the typing viewer with the latest activity; a `resumed`
  viewer has none until it acts, but when no other typing viewer has any (or there is none), herdr-core gives it the
  size anyway, so a passive attach joins at the terminal's own grid.
  Leadership is activity, not a message: the non-observe viewer that most recently sent DATA, RESIZE or FOCUS(1)
  leads. `resumed: true` only defers the claim at attach (`viewers.rs:125`); `observe: true` never sizes and never
  types. There is no release: the Mac takes the size back the moment the person types or focuses there.
- Plain mode has no line limit; the switch to frames happens right after the newline ending the hello reply.
  `events.subscribe` answers `{seq, terminals, channel}` and events arrive as JSON lines on that channel, split
  anywhere across DATA frames; the subscription channel needs its own CREDIT (herdr-app grants 1 MiB at once) or it
  stalls silently after 256 KiB. Attach channels are numbered per connection from 1; the first paint is `0x18` + the
  screen + the 7501 records, preceded by SIZE_CONTROL where negotiated; CREDIT counts DATA payload bytes only. Errors
  carry `data.kind` (`not_found`, `finished`, `blocked`, `status_mismatch`, `conflict`, …). Check `generation` (1),
  then `version`, then `methods` from the hello result.
- `events.subscribe {}` gives a terminal snapshot then `event`/`heartbeat`(15 s)/`missed` notifications; a
  subscription that names only `docs` gets an empty terminal list, while one that names nothing hears every terminal
  and every document — so `{}` is the one subscription. Subscribe before `doc.get` (`schema/README.md:242`). The
  snapshot includes finished terminals (on the maintainer's Mac most of them), which `terminal.list` and `hc ls` hide
  by default.
- `terminal.send {terminal, text, force?, if?}` = paste + Enter honouring the human-typing gate (`PASTE_GAP 200 ms`,
  `OUTPUT_SETTLE 800 ms`, `SETTLE_MAX 5 s`, quiet 3 s, draft wait 60 s) and refusing a blocked program unless `force`;
  the gate **holds** the send rather than refusing it, and `$/cancelRequest {id}` gives up a send still held
  (`cancelled`); it always presses Enter. `terminal.keys`, `terminal.interrupt` (the program's stop key: Esc for one
  that reports status, else Ctrl+C), `terminal.read {terminal, lines}` (plain text), `terminal.put {terminal, name,
  data ≤ 8 MB base64}` (prints where the file landed). `terminal.open` does not exist.
- Close reasons: `exited, killed, server_stop, host_shutdown, holder_lost, stopped_by_restart, signaled`.

**Rex** (closed beta; live server 0.1.0, build 2181; it serves its complete protocol docs at `GET /llms.txt` and
`GET /api/help` on its socket, and `rex api list --json` / `rex api describe <method>` print every method's schema —
the connector is written against those, captured from the installed server, not from memory):

- Socket `~/Library/Application Support/rex/server.sock` (`0600`, directory `0700`); `REX_SERVER` / `-S` choose
  another. The control connection is a **WebSocket at `GET /api/control` over that Unix socket, subprotocol
  `rex.control.v1`**; every message is one JSON object: the client sends `{"type":"hello", …}` within 5 s, gets a
  welcome with a `reconnect_token`, then `{"type":"request","id","method","payload"}`; events arrive on the same
  connection with a gapless `seq`; more than 8 MiB behind closes the connection.
- 77 methods live, including `session.bootstrap`, `session.attach`, `session.list`, `session.view`,
  `session.list_blocks`, `session.own_block {mode: request|take}`, `session.disown_block`, `session.detach`,
  `session.new_window`, `session.new_split`, `session.new_block`, the `set_*_label` methods, `block.event`,
  `block.method`, `block.close {undoable: bool}` (held about a minute), `client.undo_close {}` (no arguments: reopens
  the caller's newest undoable close), `client.key`, `data.connect`. No idempotency keys. Ordered on a connection:
  `block.event`, `client.key`, `block.close`, `session.own_block`, layout methods, `client.undo_close`; block methods
  such as `com.superlogical.terminal.write` are **not** ordered across calls (`llms.txt:354-358`).
- `session.attach`/`session.bootstrap` make the connection one of the session's clients (needed for `data.connect`
  and ownership; `attach_all` is not enough). A view block carries only `block_id, label, creator_name, flavor,
  host_id, owner`; terminals are `creator_name == "com.superlogical.terminal"`; title, cwd, foreground, size and OSC
  7501 records are block methods (`title`, `pwd`, `process`, `size`, `program_status`). Event payload schemas are
  read at runtime (`block_creator.list` / `session.describe_block`).
- Block output: `data.connect {session_id, block_id, data_ref_id:"terminal", subprotocol:"rex.data.terminal.v1"}` →
  one-time 60 s ticket → WebSocket `GET /api/data` (same subprotocol) → binary HELLO `0x01 + 16 ticket bytes` →
  WELCOME (32 bytes: `0x81`, 16-byte reconnect token, 3 zero bytes, u32 keep-ms, u64 nonce) → stream bytes. The
  stream **starts with a snapshot in Ghostty's private snapshot format** (no public spec), then the program's bytes
  with Rex's records as APCs `ESC _ rex1;<nonce decimal>;<json> ESC \` (records ≤ 64 KiB; `resize {cols, rows,
  cell_width_px, cell_height_px, owner}` right after the snapshot and on every size change, `theme`, `child_exited`;
  skip unknown types and APCs whose nonce does not match). RESUME (`0x02` + token + exact bytes used) continues within
  60 s; close 1013 means start over with a new ticket; 4000 means the block closed.
- Typing goes on the control connection (`com.superlogical.terminal.write {data}`, `block.event` key/paste/focus,
  `client.key`). There is **no `block.method input parts`**. (Corrected in Phase 3: a submit is `block.event paste`,
  which Rex brackets when the program asked, then `write "\r"`; a `\n` reaches a program reading keys as Ctrl+J, not
  the carriage return Enter sends.)
  Size follows ownership: `session.own_block {mode:"take"}` makes this client the owner at once (`"request"` would
  take every unowned block and queue for the rest — never used), then `com.superlogical.terminal.resize {columns,
  rows, cell_width_px, cell_height_px}` applies; `session.disown_block` hands the block to the next client in line
  (the Mac app). Screen text is `com.superlogical.terminal.format {format: text|vt, max_bytes}` + `blob_read`;
  clipboard: `selection_copied` → `blob_read {id}`, `clipboard_written` → `clipboard_read {id}`; uploads are native
  (`com.superlogical.terminal.upload_begin` + a `rex.data.bytes.v1` data stream of the raw file; the terminal types
  the paths itself); create = `session.new_window` with flavor `com.superlogical.terminal.shell` and `options.cwd`;
  the flavor also takes `options.command`, an argv run through the person's shell (corrected in Phase 3 from
  `block_creator.list`; RFC v3 said there was no argv). Rex's server answers the program's terminal queries itself.
- Events include `terminal.program_status_changed/removed` (OSC 7501), `terminal.clipboard_written`,
  `terminal.selection_copied`, `terminal.size_changed`, `terminal.process_changed`, `terminal.pwd_changed`,
  `block_owner_changed`, and the session/window/block structure events.

**tmux** (3.8 installed): control mode is `tmux -C attach -t <session>` (plain `-C` needs no tty; `-CC` does). One
control client per session (it only receives `%output` for that session's panes). `%begin/%end/%error` blocks answer
each command line; notifications never fall inside a block. `%output %<pane> <value>`: bytes < 0x20 and `\` arrive as
`\ooo` (three octal digits), everything else raw, and one write may span two lines (join per pane before decoding).
Without `pause-after` a stalled control client makes tmux keep what the pane prints for it while another client keeps
the pane read (measured with 3.8: 51 MB printed held 68 to 73 MB in the server, 32 to 36 MB with it), so the connector
always attaches with `-f pause-after=<s>` and repaints after `%continue`; a pane whose every client is a stalled control
client is no longer read and can freeze whatever `pause-after` says. A control client that never sent `refresh-client -C` is
ignored by window sizing (`resize.c:109-113`): passive is free; active is `refresh-client -C <cols>x<rows>`, but under
`window-size latest` (the default) only the window's latest client sizes it, and a client becomes that only for its
session's current window (`switch-client` to its own session does it); giving the size back is `refresh-client -f
ignore-size`, which resizes nothing until sizes are recalculated (another `-C` does it). Input bytes: `send-keys -H
<hex>...`; paste with newlines via `set-buffer` + `paste-buffer -p` (`load-buffer -` reads the client's stdin, which in
control mode is the command channel). tmux is its panes' terminal and answers their queries itself, so emulator replies
from a phone must not reach the pane. Every command gets its own `%begin` block, also when several share a line, which
tmux runs without reading a pane in between; a line it cannot parse gets one. Structure: `list-panes -a -F` with
`#{session_id}`, `#{window_id}`, `#{pane_id}`, `#{pane_current_path}`, `#{pane_current_command}`, `#{pane_pid}`,
`#{pane_width}`, `#{pane_height}`, `#{pane_title}` (the host name until the program sets one). Replay: `capture-pane -p
-e -J` (no cursor or modes; `-a` gives the main screen behind an alternate one, and a stale one when none is up). tmux
never repaints a control client: repaint on `%layout-change` for the window. No status protocol (OSC 7501 only from
attached bytes), no undo-close; the human-typing signal is a client's last key press (`#{client_activity}`, whole
seconds). Tests use a private server: `tmux -S <path> -f /dev/null new-session -d`.

**Agents:** Claude Code emits OSC 7501 natively (installed 2.1.337; no OSC 7577). Pi 1.8.0 emits both
(`dist/modes/interactive/program-status-reporter.js`, `program-resume-reporter.js`). agy emits neither, and Broski
never writes agy's hooks (`docs/architecture/backends/antigravity/README.md:811`); herdr-core still shows agy's state.

### 2.4 Dropped from RFC v2, with the reason

- **Herdr TUI connector:** its attach controller prints rendered frame records over stdio, not terminal bytes, and
  needs a spawned `herdr` per attach; the Herdr desktop app (the one in use) runs on herdr-core, which is covered.
- **`broski agents setup` hooks:** Claude Code and Pi already emit OSC 7501; agy's hooks are off limits by an existing
  invariant, and herdr-core already reports agy's state.
- **herdr-core spaces/tabs mutation:** no API; writing the app's private document risks the person's layout. Phones
  group herdr-core terminals by the `herdr-app` document read-only and create terminals with `terminal.run`.
- **Styled ≤ 2 KiB previews:** neither server offers styled cells (herdr-core `terminal.read` and Rex `format` give
  text). Cards show the last lines as text.
- **Polling the Mac pasteboard:** needs AppKit from the daemon and a privacy filter; the clipboard feature carries
  terminal copies (OSC 52) Mac → phone and phone → Mac text only.
- **Undo-close on herdr-core / tmux / Broski terminals:** only Rex has it; the phone offers it where the provider does.

---

## 3. Architecture

```
iOS / Android ── BroskiCore (broski-client: MuxWorkspace, MuxTerminalView; broski-mux-proto models + frames)
        │  Broski Link (Noise IK hybrid, LAN or relay)
        │   0 CONTROL   1 BRIDGE (contract JSON)   2 SCREEN   3 MUX_CTRL   4 MUX_DATA      (3/4 only with CAP_MUX)
        ▼
broski-link daemon ── session Actor: BridgePump · ScreenPump · MuxPump (per device session)
        │              └─ MuxHub (process-wide, broski-mux crate)
        │                    ├─ herdr-core connector ─ ~/.local/state/herdr-core/<s>/<s>.sock (framed JSON-RPC)
        │                    ├─ Rex connector ─────── rex/server.sock (WebSocket rex.control.v1 + /api/data)
        │                    ├─ tmux connector ────── tmux -C
        │                    └─ Broski terminals ──── daemon-owned PTYs (openpty, login-shell env)
        ▼ bridge.sock
broski-bridge (Bun) ── Plane 1, unchanged; later: session correlation and handoff for fusion
```

### 3.1 Crates

- **`packages/link/mux-proto` (`broski-mux-proto`)** — sans-IO, no tokio: the mux frame codec, the control
  request/response/event types (serde JSON), the normalized model (providers, groups, terminals, status), limits.
  Used by the daemon side and the phone core. Optional `uniffi` feature like `broski-contract`'s, so the facade can
  restate its records.
- **`packages/link/mux` (`broski-mux`)** — tokio, Unix only: `MuxHub`, the `Connector` trait, discovery, the four
  connectors, uploads, OSC 52 scanning. The daemon depends on it; the phone never does.

Keep files under 400 lines and functions under 50 (AGENTS.md). No new dependency without saying why; prefer what the
link workspace already uses (tokio, serde, serde_json, tokio-tungstenite if already present, libc).

### 3.2 The `Connector` trait (in `broski-mux`)

One small interface every provider implements; the hub and the phone never branch on the provider except through
declared capabilities. Settled in Phase 2 (`mux/src/connector.rs`; [terminals.md §2](terminals.md#2-the-provider-interface)):

- A trait object (`Arc<dyn Connector>`, async methods returning a boxed future): each connector is its own module,
  registered by one line in `broski_mux::sources()`, where a closed enum would make every new provider edit shared
  match arms. A `Discovery` returns the connectors it finds now (`Always` for a provider that is always there).
- identity: `id()` (`herdr-core:default`, `rex:default`, `tmux:default`, `broski`; never containing `/`), `kind()`,
  `label()`.
- `ProviderCaps` (`passive_attach`, `size_control`, `size_release` (Phase 5 review: `claim(false)` hands
  the size back; herdr-core has none, so phones offer no Give Size Back there), `automatic_input`, `atomic_send`, `undo_close`,
  `native_upload`, `status` (OSC 7501), `groups` (has spaces/sessions), `create`, `read_screen` (Phase 4:
  `mux.read` and previews), `clipboard` (Phase 7: tells of what its programs copy, §7.3)) travel only in
  `ProviderEvent::State {state, detail, caps}`: a provider can do nothing until it first reports, and a connector
  that finds a method missing reports its state again without that capability. There is no `caps()` to call: the
  hub never calls into a connector while holding its own lock (it reads `id`, `kind` and `label` before it locks),
  so a connector may report from inside any call and while holding any lock of its own.
- `start(ProviderSink)`, `stop()`, `shutdown()` instead of a pulled snapshot: the connector reports its state, what
  it has (`ProviderEvent::Snapshot`, or one `Upserted` per terminal), then every change (upserted, removed, status,
  groups), always with its own ids; the hub scopes them as `<provider>/<native>`. `stop` ends every channel attached
  through it. A sink reports only while it is current: every registration and every switch hands out a new epoch
  from one counter.
- `attach(terminal, AttachRequest {mode: Active|Passive|Observe, size, facts})` → `Attached {cols, rows, leads,
  feed, input}`: `Feed::poll_next` yields `Downstream { Output(≤ 16 KiB), SizeControl, Reset(history_bytes), Closed }`
  in byte order, and `UpstreamHandle::send` takes
  `Upstream { Input, AutomaticInput, Resize, Focus, Facts, Claim(take) }`; dropping it detaches. Flow control is by the reader: the pump polls a feed only while the device's mux data gate is open; a
  connector that must credit its upstream (herdr-core) does so as items are taken.
- `send(terminal, SendRequest {text, submit, gate: RespectHuman|RequireIdle})` → `Sent | HumanTyping | Busy | Blocked |
  Unsupported`.
- `read_screen(terminal, lines)` → text, `lines` 0 being the screen alone (what previews read: herdr-core
  fulfils a history read of a full-screen program by scrolling it); `interrupt`; `create(cwd, argv?,
  group?)` → the new terminal's id, `cwd` always an absolute folder (the hub puts the person's home in
  place of none); `close(terminal, undo_secs)`; `undo_close`; `upload(terminal, {name, size})` → an
  `Upload` written as the bytes arrive, whose `finish` answers the host path (pasted or not), called only
  for a provider whose caps say `native_upload` (Phase 7, §7.3).

### 3.3 Discovery

At start and on `mux.rescan`, plus a 5 s watch of the socket paths: herdr-core (`HC_SOCKET` and every `<session>.sock`
under the runtime/state dirs; one whose core does not answer `hello` within 500 ms is `not_running`), Rex
(`REX_SERVER` or the default socket, answering the control hello), tmux (the `tmux` binary found on the login shell's
PATH, resolved once by running the login shell, and a running server). Broski terminals are always available. Each
provider can be switched off per Mac from the phone; the choice is stored in `<daemon home>/mux.json` (the ids
switched off), written with the daemon's `fsx` helpers behind the hub's `Settings` port (`config.json` is read-only
and hand-edited). Before dialing any socket the hub checks it is owned by the daemon's uid and its directory is its
own (or root's) and not group/world-writable (`mux/src/socket.rs`, `check_owned`). Phase 2 ships the sources,
`mux.rescan`, the 5 s re-scan and the switches with Broski terminals as the only source. Settled with herdr-core in
Phase 3: a socket found is a provider whether or not it answers (a core that does not is `not_running`, and the
connector dials it again with backoff), so a core restarting never makes its provider vanish between scans; the socket
check runs before every dial and a refusal is the provider's `error` state.

---

## 4. Wire

### 4.1 Negotiation

`CAP_MUX: u32 = 1 << 0` (in `broski-link-core`) in `Hello.caps` and `Welcome.caps`. Each side sends its own bits from
`proto::Config.caps` (`core::CONFIG` carries `CAP_MUX`; `Config::default()` keeps 0) and computes `own & peer` on every
handshake: fresh, resume and LAN migration (`Link::migrate` must send its caps too, or a migration silently downgrades
a live session). The result is stored on `Link` (`negotiated_caps()`), set before `LinkEvent::Connected` is queued, and
read by the daemon session and by the phone (`Session::caps()`, and `Machine::caps()` from Phase 4; not a `Status`
field, which would change the UniFFI restatement). Without it neither side sends on streams 3/4, and the phone shows
"Update Broski on this Mac" instead of the Terminals content.

### 4.2 Streams and priority

`STREAM_MUX_CTRL = 3` (control JSON on channel 0, keystrokes, resize, focus, facts, small events) and
`STREAM_MUX_DATA = 4` (terminal output Mac → phone, upload chunks phone → Mac).

- Phone (`session/src/outbound.rs`): three tiers — control (stream 0), interactive (stream 3), bulk (1, 4, 2) — each
  FIFO; `pump` tries control, then interactive, then bulk, skipping a tier whose head the link refuses for now, and
  stops only when none can move. Bulk keeps its 8 MiB budget (`OUTBOUND_QUEUE_MAX`); control and interactive share
  1 MiB of their own, so a bulk backlog never makes a keystroke `QueueFull`. What delays a keystroke is what the link
  already holds: everything sent before it and not yet acked crosses first, in seq order. So the bound lives at the
  link's unacked window, counted on the bulk streams alone: bulk enters the link only while streams 1, 2 and 4 hold
  under `BULK_WINDOW` = 1 MiB unacked (`Link::unacked_bytes_on`; a larger bulk message goes alone once no bulk is in
  flight) and otherwise stays queued, unreported, until acks arrive. That bounds the bulk a keystroke waits behind to
  1 MiB, leaves the rest of the 16 MiB window to control and keystrokes, and caps bulk at 1 MiB per round trip.
  Control and keystrokes in flight never hold bulk back: typing over a slow route always leaves one unacked, so a gate
  on the whole window kept a bulk message larger than 1 MiB (an image on the bridge) queued for as long as the typing
  went on (`session/tests/mux.rs`, a 200 ms round trip). Measured in a debug build with the bulk tier kept full of
  16 KiB mux data frames
  (`session/tests/mux.rs`): mux answers in at most 0.41 s; a single FIFO 3.3 s; bulk allowed up to
  `max_unacked_bytes − 256 KiB` (the design this replaced) 6.1 s, because ~15 MiB already in the link sat ahead of
  every keystroke. `reset` still returns every tag in a defined order (control, interactive, bulk); `push_front` keeps
  `ready_outbound`'s order inside the control tier. Order within a stream never changes. A resume retransmits the
  unacked window in seq order, so priority is a first-send ordering only (documented limit).
- Daemon, Phase 1: `retry_pending` drains `pending_control` → `pending_mux_ctrl` (a backlog of up to 64 answers) →
  `pending_device` (bridge) → `pending_screen`. Nothing preempts what the daemon's link already took: a mux answer
  can wait behind up to the bridge read gate's 8 MiB (measured slowest 0.24 s against a 16 MiB bridge flood in a
  debug build, `daemon/tests/mux.rs`). Phase 2's mux data gate bounds what stream 4 adds; a gate on bridge bytes
  in flight is the lever if keystroke echo behind a bridge flood ever needs more.
- Per-stream unacked accounting ships in Phase 1: `proto::Session` counts its retransmit buffer per stream as well as
  in total, maintained on send, ack and resume through one drop path, and `Link::unacked_bytes_on(stream)` exposes it.
  Its first consumer is the phone's bulk gate above; the daemon's mux data gate reuses it in Phase 2.
- Daemon, Phase 2 (shipped with the hub, the first producer of output): `pending_mux_data` after the bridge; a mux data
  gate on the unacked bytes of stream 4 alone (`Link::unacked_bytes_on(STREAM_MUX_DATA)`) with
  `MUX_DATA_READ_HIGH = 512 KiB`, `MUX_DATA_READ_LOW = 256 KiB`, also closed while the whole window is
  above `BRIDGE_READ_HIGH`. Each mux data message carries at most 16 KiB of payload, and the pump round-robins attached
  channels so one busy terminal cannot starve another. Task answers, events and CLOSEs are read only while the mux
  control backlog is empty. Measured in a debug build (`daemon/tests/terminals.rs`): behind a terminal printing without end, a neighbour's
  echo took at most 0.3 s, and a phone acknowledging nothing was sent about 525 KiB of stream 4, not the 16 MiB window.
- Phone backlog accounting (`session/src/events.rs`) counts mux events like bridge and screen events.

### 4.3 Mux frames

Every message on streams 3 and 4 is one mux frame: `[channel u32 LE][kind u8][payload…]` — the link already delimits
messages, so there is no length field. Channel 0 is control JSON; channels ≥ 1 are attached terminals, allocated by
the daemon per device session.

| kind | name | stream | direction | payload |
|---:|---|---|---|---|
| 0 | DATA | 3 (ch 0, and phone keystrokes) / 4 (output) | both | ch 0: one JSON control message; ch ≥ 1: raw terminal bytes |
| 2 | CLOSE | 3 | both | phone → Mac empty (detach); Mac → phone JSON `{reason, exit_code?, signal?}` |
| 3 | RESIZE | 3 | phone → Mac | `u16 cols, u16 rows, u16 cell_w_px, u16 cell_h_px` LE; claims size unless the channel is passive/observe |
| 4 | FOCUS | 3 | phone → Mac | `u8` 1 focused / 0 blurred |
| 5 | FACTS | 3 | phone → Mac | JSON display facts `{fg, bg, cursor, cell:[w,h], size?:{cols,rows}}` — never claims |
| 6 | AUTOMATIC_INPUT | 3 | phone → Mac | emulator-generated query replies; never claims, never counts as human typing |
| 7 | SIZE_CONTROL | 4 (inline, in byte order) | Mac → phone | `u16 cols, u16 rows, u8 flags` (bit 0 phone leads, bit 1 a repaint follows) |
| 8 | RESET | 4 | Mac → phone | `u32 history_bytes` LE: what follows is a full repaint; the phone resets its emulator first, and the first `history_bytes` of DATA after it are history |
| 9 | UPLOAD_DATA | 4 | phone → Mac | the next bytes (≤ 64 KiB) of the upload the channel field names (`mux.upload_begin`'s number, never a terminal channel's); never terminal input |

**History is never answered.** A repaint replays what the program printed before the phone was there, and any
terminal query inside it (DA1, DSR, mode 2048, color queries) was asked long ago: answered now, the reply would
reach the live program as stray input. So the phone feeds exactly `history_bytes` bytes of the DATA after a RESET
(SIZE_CONTROL frames between them apply as usual and are not counted) into its emulator without answering anything
(iOS's `receiveReplay` path), then everything after them normally; a new RESET starts a new count. What a provider
counts: Broski terminals replay the program's raw output and count all of it; a provider whose repaint is a screen it
renders rather than the program's output (herdr-core's paint, Rex's `format vt`, tmux's `capture-pane`) counts its
paint, or sends 0 when the paint carries no queries. The daemon forwards what the phone sends upstream as it comes;
deciding which replies to send is the phone's.

Kind 1 is reserved (herdr-core's CREDIT never crosses the link). A frame shorter than its 5-byte header, a reserved or
unknown kind, a kind other than DATA on channel 0, a payload past its bound (64 KiB for DATA, AUTOMATIC_INPUT and UPLOAD_DATA,
`MAX_CONTROL_BYTES` for CLOSE and FACTS), or a fixed kind of any other length (RESIZE 8, FOCUS 1, SIZE_CONTROL 5,
RESET 4) is a decode error and the frame is dropped. Channel 0 is bounded by the link alone at this layer: its message
is bounded when it is read (§4.4), which knows the direction and can still answer a request past its bound. CLOSE is bounded rather than fixed because one
decoder reads both directions; the Mac treats any CLOSE from the phone as a detach. DATA, RESIZE, FOCUS, FACTS or
AUTOMATIC_INPUT for a channel that is not open is answered with a CLOSE `{reason: "unsupported"}`; a CLOSE for one, or
a kind only the Mac sends, is dropped.

### 4.4 Control messages (channel 0, JSON)

Requests `{"id": u64, "method": "...", "params": {...}}`, answers `{"id", "result"}` or `{"id", "error":{"kind",
"message"}}` with `kind` from: `not_found, provider_offline, finished, human_typing, agent_busy, agent_blocked,
unsupported, invalid, capacity, conflict`, and events `{"event": "...", "data": {...}}`. Every request gets exactly
one answer, within a deadline the daemon owns (15 s; at most 64 in flight per device, across its link sessions; a change the Mac started finishes even if the
session that asked ends, and only its answer is dropped); a request whose `id` can
be read but whose shape is wrong, whose depth is past its bound or whose size is past its bound is answered `invalid`,
and only a message with no readable `id` is dropped. A request is at most `MAX_CONTROL_BYTES` (64 KiB); an answer or
event from the Mac at most `MAX_MACHINE_CONTROL_BYTES` (1 MiB), because a full state travels as one message: the hub
admits groups and terminals only while the whole state still fits it, keeping 64 KiB for the providers and the envelope
([terminals.md §1](terminals.md#1-the-hub)). The frame decoder leaves channel 0 to the link's bound;
`Request::decode` and `FromMachine::decode` apply their own. Past its bound a request is never parsed, but its
top-level `id` is still read in one pass that skips the rest without recursing or copying it, so a `mux.send` with a
prompt too long for one request is answered `invalid` (not `capacity`: sending it again cannot help) instead of
waiting out the phone's deadline. A message nests at most `MAX_JSON_DEPTH` (32) objects and arrays, the
outermost counted, checked by a bracket scan before the JSON parser runs (whose own limit of 128 would fail the
message before its `id` is read); a deeper message that is valid JSON with an object outermost still has its top-level
`id` read and is answered `invalid`.

- `mux.hello {client, features}` → `{instance_id, providers, features}` (a new `instance_id` means a new daemon: drop
  every channel; `features` names what this daemon serves beside terminals: `upload`, `handoff`, and `clipboard` when
  it has a pasteboard to write).
- `mux.subscribe {previews}` → full state `{seq, providers, groups, terminals}`; then events `providers_changed
  {seq, providers}`, `groups_changed {seq, provider, groups}`, `terminal_upserted {seq, terminal}`, `terminal_removed
  {seq, terminal}`, `terminal_status {seq, terminal, status?}`, `previews {previews: [{terminal, text}]}` (text,
  throttled ≤ 1/s per terminal, only while asked for), `clipboard {terminal, text}` (a copy, only to a phone with a
  channel attached to the terminal; Phase 7), `resync` (full state, sent by the Mac when the
  phone fell behind). Each change carries the `seq` it brings the state to: one more than the last applied is the
  next, anything else is a gap the phone closes with `mux.subscribe`. `previews` change no state and carry no `seq`
  (Phase 4, [terminals.md §1](terminals.md#1-the-hub)).
- `mux.provider_set {provider, enabled}`, `mux.rescan`.
- `mux.attach {terminal, mode: active|passive|observe, cols, rows, cell_w, cell_h, facts?}` → `{channel, cols, rows,
  leads}`; `mux.detach {channel}`; `mux.claim {channel, take}`.
- `mux.send {terminal, text, submit, gate: respect_human|require_idle}` → `{}`, or an error `human_typing`,
  `agent_busy`, `agent_blocked` or `unsupported` saying why it was not sent; an empty `text` is `invalid` for every
  provider (Enter alone is a keystroke, typed through a channel).
- `mux.create` → `{terminal}`; `mux.read` → `{text}`; `mux.detach`, `mux.claim`, `mux.interrupt`, `mux.close`,
  `mux.undo_close`, `mux.provider_set`, `mux.rescan` → `{}`. A CLOSE from the Mac gives `reason` `exited` (with
  `exit_code` or `signal`), `closed` (closed on purpose), `provider_gone` or `unsupported`.
- `mux.interrupt {terminal}`, `mux.read {terminal, lines}`, `mux.create {provider?, cwd?, argv?, group?}`
  (no `cwd`: the person's home),
  `mux.close {terminal, undo_secs}`, `mux.undo_close {terminal}`.
- Phase 7 (§7.3): `mux.upload_begin {terminal, name, size}` → `{upload}`, the bytes as UPLOAD_DATA frames,
  `mux.upload_finish {upload}` → `{path, pasted}`, `mux.upload_abort {upload}` → `{}`; `mux.clipboard_set {text}` →
  `{}`; `mux.handoff {session: {backend, session_id}, provider?}` → `{terminal}`. No `mux.clipboard_read`: a copy
  too large for an event is read whole on the Mac (Rex's `clipboard_read`/`blob_read`) before it is offered, and the
  Mac's own pasteboard is never read.

Terminal ids are `<provider_id>/<native id>` strings; all strings, lists and maps are bounded in `broski-mux-proto`
(like `contract/limits.ts`).

### 4.5 Normalized model

- `Provider {id, kind: herdr_core|rex|tmux|broski, label, state: connected|not_running|disabled|error, detail?,
  enabled, caps}`; caps gain `clipboard` in Phase 7 (the provider tells of what its terminals copy)
- `Group {id, provider, name, cwd?, parent?, order}` — herdr-app space and tab, Rex session and window, tmux session
  and window; terminals point at their innermost group.
- `Terminal {id, provider, group?, title, cwd?, cols, rows, agent?, foreground? {pid?, name, argv?}, status?,
  owner? (who sizes it: this phone / another screen / none), exited?, undo_until_ms?, linked? {backend, session_id}}`
  (`linked` from Phase 6, §7.1)
- `Status (OSC 7501) {state: idle|working|blocked|done|error, kind?, progress?, app?, title?, msg?, at_ms}`

---

## 5. The connectors

### 5.1 herdr-core

Shipped in Phase 3 ([terminals.md §4](terminals.md#4-herdr-core)). Dial the socket, plain-mode `hello {framed:true,
generation:1}` within 500 ms, require generation 1, version ≥ 0.1.11 and framed mode, then one `events.subscribe {}`
(every terminal and every document) with 1 MiB of credit at once, then `doc.get {name:"herdr-app"}` for grouping, read
again on its `doc` events. Reconnect with backoff 250 ms → 5 s on EOF (`hc update` keeps every terminal alive in its
holders); a loss closes every channel `provider_gone` and lists nothing until the core is back; on `missed`, the
snapshot replaces everything. Only live local terminals are listed. Attach with `terminal.attach {terminal, cols, rows,
history: 1000, display, resumed: mode==Passive, observe: mode==Observe, size_control when advertised}` on its own
channel of the same connection, a passive attach at the terminal's own grid; map herdr-core kinds 0/2/3/4/5/6/7 onto
Broski's, apply SIZE_CONTROL inline, and on a core without it (0.1.23) tell the size from `size` events; credit
herdr-core (kind 1) as the pump takes output, so a slow phone falls behind inside herdr-core and gets its 4 MiB repaint;
every herdr-core paint (that one, the attach paint, the one after a read that scrolled a full-screen program,
mid-stream) opens with `0x18 ESC[!p` and becomes a Broski `RESET {history_bytes: 0}` + DATA wherever it lands (a
rendered paint holds no query). `send_atomic` = `terminal.send` (`if: "idle"` for `require_idle`, never `force`;
cancelled after 8 s held: `human_typing`); status from snapshot/events; `create` = `terminal.run {cwd, argv?, env, keep:
true}` with the app's labels for a group; `close` = `terminal.kill` + `terminal.rm`; `upload` = the chunked put
(`terminal.put_begin`/`put_chunk`/`put_finish`, Phase 7); `read_screen` = `terminal.read` (previews with `lines: 0`,
which never scrolls); `interrupt` = `terminal.interrupt`.

### 5.2 Rex

Shipped in Phase 3 ([terminals.md §5](terminals.md#5-rex)); written against the installed server's own `/llms.txt`
and `rex api describe` (API revision 24) and checked on the live server. Settled:

- One control WebSocket (`rex.control.v1`), reconnected with its token; `session.bootstrap {event_scope: "all",
  attach_session_ids: []}` gives every session's events without joining any, so Broski appears in a session's client
  list only while it holds something there (a data connection, an undoable close, an upload). Every view and every
  terminal's facts are read afresh on each connection; answers and events are merged by `seq` per field.
- Sessions and windows are groups; only blocks in a view are terminals, as in Rex.app.
- One data connection per block (Rex refuses a client a second one), read always into the ring Broski terminals use
  and shared by every channel; each attach gets RESET (counting the paint), the size, a `format vt` paint and the ring
  from where it stood when the paint was asked for. The snapshot is skipped to the first record with the stream's
  nonce; a drop is resumed with the exact byte count; 1013 starts over and repaints everyone.
- Passive and observe make no ownership call. Active, a take or a keystroke on a channel that does not lead =
  `own_block {mode: "take"}` + `terminal.resize`; the lead is marked from `own_block`'s answer and
  `block_owner_changed`; giving back or the leader leaving = `disown_block`.
- One input line per block (one request in flight, the rest coalesced); takes, resizes and pastes take their turn in
  it. Emulator replies are dropped (`automatic_input: false`): Rex's server answers the program's queries itself.
- `mux.send`: `respect_human` → `unsupported`; `require_idle` from `program_status` now; `block.event paste` then
  `write "\r"`. Create: `new_window {focus: false}` in the session the group names, else in a `Broski` session made on
  demand; argv as the flavor's `command`. Close with undo keeps Broski attached that long (≤ 60 s); only Broski's
  newest close can be undone (`client.undo_close` reopens the caller's newest), and the reopened block is handed back
  with `disown_block`. Upload: `upload_begin` + `rex.data.bytes.v1`, half-closed by an empty message; Rex types the path
  and answers none, so the name is reported.
- Clipboard (Phase 7): Rex's own `clipboard_written` (a program's OSC 52) and `selection_copied` events, read whole
  with `clipboard_read`/`blob_read` when too large for the event; the OSC 52 bytes are taken out of the held stream.

### 5.3 tmux

One `tmux -C attach -t <session> -f pause-after=<s>` control client per session that has an attached terminal (spawned
with the tmux found on the login shell's PATH and the server's default socket), plus `list-panes -a -F` polled for
structure while nothing is attached. Attach = RESET + `capture-pane -p -e -J` of the pane, then its `%output` bytes
(unescaped, joined per pane); repaint on `%layout-change` of its window and after `%continue`. Passive never sends
`refresh-client -C`; active sends it with the phone's grid; leaving sends `refresh-client -f ignore-size` (or detaches
the control client when its session has no attached terminal left). Input = `send-keys -H`; atomic send =
`load-buffer` + `paste-buffer -p` + `send-keys Enter` in one command sequence (gates `unsupported`); create =
`new-window -c <cwd> -P -F '#{pane_id}' [cmd]`; close = `kill-pane`. No status (unless a pane's bytes carry OSC 7501
while attached).

Settled in Phase 3 ([terminals.md §6](terminals.md#6-tmux)): the login shell is asked once in the background, so the
provider appears at the first scan after it answers; tmux before 3.2 reports `error`; `pause-after=1`, and a paused pane
is continued at once. `list-panes` runs every 2 s while the provider is on, also with channels attached (tmux reports no
title, folder or program change), and at once on the structure notifications its clients see; `foreground` carries the
pid of the pane's terminal foreground group; a pane whose window printed since the last listing (`#{window_activity}`)
is reported `Printed`, so previews follow panes nobody attached to. A repaint is one line, a `display-message` probe
(sizes, cursor, modes) and captures of up to 2,000 lines of scrollback, the screen and the main screen behind an
alternate one, answered in the stream: the output before it is in the paint and is dropped until it arrives; RESET
counts the paint, followed by the pane's SIZE_CONTROL, the paint, the cursor and the modes. A channel 1 MiB behind is
repainted instead of buffered. A claim goes ahead only when the pane's window is the one its session shows or no other
client is attached, and then `switch-client`s to its own session to become the window's latest client; giving back is
`ignore-size` plus a size, so sizes are recalculated; typing or focusing takes the size back after the Mac took it.
Emulator replies are dropped (`automatic_input` false). Atomic send = one command line, `set-buffer` + `paste-buffer -p`
+ `run-shell -d 0.2` + `send-keys Enter`, on either route: tmux drops the rest of a line at a failing command, so Enter
follows only a paste that went in, and `run-shell -d` holds the client's later commands meanwhile; `respect_human` is
judged from phone keystrokes and `#{client_activity}` of the session's terminals, `require_idle` is `unsupported`.
Create opens a window in the group's session (after a window group), else in a session `broski`. No status: OSC 7501 is
not parsed.

### 5.4 Broski terminals

Daemon-owned PTYs. The daemon cannot borrow the bridge's resolved environment (no such endpoint) and a service start
has only `PATH` and `HOME`, so a Broski terminal runs the person's **login shell** (`-<name>` as argv[0]; a command runs
as `<shell> -l -c <command>`), from the passwd entry, else `$SHELL`, else `/bin/zsh`, started with a minimal session
environment (the session names `platform/shell-env-parse.ts` keeps — HOME, USER, LOGNAME, SHELL, PATH, TMPDIR, LANG,
LANGUAGE, TZ, SSH_AUTH_SOCK, `LC_*`, `__CF_USER_TEXT_ENCODING`, COMMAND_MODE — plus `TERM=xterm-256color`); the
shell's own profile builds the rest, as a terminal app's login does. Spawn through `std`/`tokio` `Command` with a
`pre_exec` that only makes async-signal-safe calls (`setsid`, `TIOCSCTTY`, signal dispositions and mask reset), the
slave as stdio, the master `O_NONBLOCK | FD_CLOEXEC`. Keep the bridge PTY's behaviours: winsize before exec (pixel
size from cell size), cwd falling back to HOME, resize = `TIOCSWINSZ` + `SIGWINCH`, read until EOF or EIO, writes in
16 KiB chunks retrying EAGAIN, exit reported once after output settles, kill = SIGTERM then SIGKILL, at most 20
terminals, everything read whether or not anyone watches. A 512 KiB output ring with absolute offsets; attach sends
RESET counting the ring as history, then the ring. They outlive bridge restarts and die with the daemon.
They replace the bridge's PTYs in Phase 8. The phone's "New terminal" goes to the person's chosen provider (default:
herdr-core if running, else Rex, else tmux, else Broski; `mux.create` with no provider picks the same way).

Settled in Phase 2 ([terminals.md §3](terminals.md#3-broski-terminals)): each attach reads the ring at its own offset
(a viewer that falls behind gets RESET and the ring again; size changes are kept between the ring's bytes and replayed
in order); the active channel that last typed, resized, focused or claimed leads and the terminal takes its grid;
emulator replies are written from the leader only (else the first viewer that may type); nobody leads an ended
terminal. `mux.send` pastes bracketed only when the program's output switched bracketed paste on, then Enter after
herdr-core's 200 ms gap, as one writer job; `respect_human` refuses within 3 s of a keystroke and `require_idle` is
`unsupported` (no status). The shell and HOME come from `RunOptions.login_shell`, which tests set.

---

## 6. The phone

### 6.1 BroskiCore (`broski-client` + `broski-mobile`)

Copy `ScreenView`/`TerminalView`'s shape (pulled `next_*`, `Arc` objects, `#[uniffi::remote]` restatements, `detach`
/`stop` names, `Send + Sync` proved in `client/src/exported.rs`).

- `Machine::watch_terminals()` → `MuxWorkspace`: `snapshot()`, `next_change()` (coalesced ≤ 30 Hz), `set_previews`,
  `set_provider_enabled`, `rescan`, `create`, `close`, `undo_close`, `stop`.
- `Machine::attach_terminal(id, mode, size)` → `MuxTerminalView`: `next_update()` (`Output{data}`, `Reset`,
  `SizeControl{cols,rows,leads}`, `Reattaching`, `Status`, `Title`, `Closed{reason}`, `Failed`), non-blocking `send_input`,
  `send_automatic_input`, `resize`, `focus`, `facts`, `claim(take)`, async `send(text, submit, gate)`, `interrupt`,
  `detach`. On a fresh link session the view re-attaches by itself (same mode) and reports `Reset`.

Settled in Phase 4 ([mobile-core.md](mobile-core.md#terminals-over-the-link),
[mobile-packaging.md](mobile-packaging.md#values)):

- `Machine::caps()` and `capMux()` in the facade; `attach_terminal(id, mode, cols, rows, cell_w, cell_h)`;
  `MuxWorkspace::close(id, undo_secs)` (undo needs the seconds) and `create(provider?, cwd?, argv?)`; no
  `facts` yet: neither app has display facts to send, and Broski terminals ignore them.
- Requests have their own table (`client/src/mux/requests.rs`): the hub's errors arrive as
  `ClientError::Mux{kind, detail}` (one new case carrying the wire's `ErrorKind`, so the apps branch on
  `HumanTyping`, `AgentBusy`, …); deadline `REQUEST_DEADLINE` (15 s, now in `mux-proto` and used by the
  daemon) plus the link's 15 s grace; at most `MAX_IN_FLIGHT` callers; `LinkReset` on a fresh session.
- One subscription per machine, made by the first workspace or view and kept for the link session;
  each workspace paced on its own at `BATCH_INTERVAL`; previews asked for while any workspace wants them.
  Views take `Title`/`Status` from it.
- A view re-attaches on `Connected{resumed: false}` and on a hub `instance_id` other than the one its link
  session started with (`mux.hello` on every connect); a resumed link changes nothing, and a
  `session_reset` on a resumed link (the bridge's 4002/4005) leaves the terminals alone, since the daemon
  tears its mux state down only on a fresh session. A CLOSE `provider_gone` re-attaches it too, once the
  provider is back, after pauses that grow (1 s to 30 s, at most 5 minutes); `exited`, `closed` and
  `unsupported` (a terminal the machine cannot stream, such as Rex's close 1008) end it. A Broski
  terminal dies with its daemon: its view ends `Failed` (not found on the new daemon).
- A view holds at most 1 MiB of untaken output; past it the stream is dropped whole and the channel let
  go, and the next pull re-attaches from a fresh `Reset` (never bytes lost mid-stream).
- Frames that name a channel go out under the machine's lock, so a channel number never reaches a link
  session that numbers channels anew; a view detached while its attach is out releases the channel
  (CLOSE) when the answer arrives.
- The facade exports `broski-mux-proto`'s records as a third UniFFI component, every name prefixed `Mux`
  (`MuxTerminal`, `MuxGroup`, …) because Swift's one module would otherwise make SwiftUI's `Group`
  ambiguous.

### 6.2 iOS and Android

- A **Terminals** tab (iOS `AppTab.terminals` like `.usage`; Android `TopLevel.Terminals` before `Usage`, its route
  and entry): terminals of the selected Mac grouped by provider and group, a status mark per terminal, the last lines
  as a text preview while the tab is visible, New terminal, swipe to close (Undo where the provider has it), provider
  switches and Rescan in the Mac's settings, and the calm "Update Broski on this Mac" state without `CAP_MUX`.
- One terminal screen, two transports: the screen already talks to its core through a small seam (iOS
  `TerminalChannel`/`TerminalDisplay`/`TerminalPump`, Android the `open: () -> TerminalView` closure of
  `TerminalViewModel`). That seam becomes one transport interface with two adapters — today's contract `TerminalView`
  until Phase 8 deletes it, and `MuxTerminalView` — so the renderer, key bar, joystick, menus and prompt bar are never
  duplicated. On the mux transport keystrokes and resizes go straight out (no outbox), the prompt bar sends through
  `mux.send` (the draft is kept until the Mac accepts it; a refusal shows in the screen's banner), and the tab bar
  hides as today.
- Query replies. Android's `vt.write` returns the emulator's answers apart from the input, so they go out as automatic
  input, and during a RESET's `history_bytes` they are dropped. iOS's GhosttyKit 2.2.2026111701 hands keystrokes and
  answers to one asynchronous `write` closure with no way to tell them apart, so iOS uses the order of stream 3: while
  a channel is passive every emulator byte goes out as automatic input (never a claim); the first real interaction
  (keyboard focus, a key-bar press, a prompt send) sends the phone's RESIZE and from then on the bytes go out as input,
  whose first DATA makes the daemon claim with that size. History after a RESET is fed through `receiveReplay`, which
  answers nothing. No fork of the emulator package.
- Previews: Broski terminals cannot read their screen as text; the connectors that can (herdr-core `terminal.read`,
  Rex `format text`, tmux `capture-pane`) implement `read_screen` in Phase 3, and Phase 4 adds the hub's preview
  poller (dirty terminals only, ≤ 1/s each, only while a subscriber asked) and the client side. Such a connector says
  `read_screen: true` in its caps and reports `ProviderEvent::Printed(terminal)` when a terminal prints, which is what
  marks it to be read again (an upsert or a status does too), at most once a second each. A server tells of output
  only on a stream Broski holds, so a terminal nobody holds is marked by the signs each server gives without one
  (herdr-core: the fact events it publishes, such as a title, a status or a size; Rex: the block events its programs'
  writes raise, such as a bell or a title; [terminals.md §4, §5](terminals.md#4-herdr-core)). A terminal without a
  preview shows its title, folder and status.
- Files → "Open Terminal Here" and folder terminals open Plane 2 terminals (filtered by cwd); the e2e tests that
  assert the old folder list (`WorkspaceEndToEndTests`, `WorkspaceFlows`) move with them.
- A terminal title or status message is a program's text, not markdown: drawn as one plain line with an allowlist
  entry in `scripts/agent-text-allowlist.txt` saying so, as inbox row titles are.

### 6.3 Size: watch without shrinking the Mac

A terminal opens **passive** (it never resizes the Mac). While the Mac leads, the phone renders the host's grid: iOS
sizes the Ghostty view to `cols × cellWidth` by `rows × cellHeight` and fits it to the width (scale, never reflow);
Android calls `vt.resize` with the host grid and scales the canvas. Tapping into the terminal, showing the keyboard or
typing takes the size (`claim take`, RESIZE with the phone grid) and the program reflows to the phone; leaving releases
it (detach; on Rex also `disown_block`), and on herdr-core the Mac takes it back by itself as soon as the person types
there. A passive channel sends no FOCUS, RESIZE or input upstream (herdr-core treats any of them as a claim); the first
keystroke or an explicit take turns it active. Every SIZE_CONTROL from the Mac is applied before the bytes that
follow it. The daemon's pump enforces this whatever the phone sends (Phase 2): a passive channel's RESIZE is kept and
its FOCUS dropped; its first keystroke or `mux.claim {take: true}` sends the kept RESIZE, then the claim, then the
keystroke; `take: false` makes it passive again; an observing channel forwards only FACTS.

---

## 7. Fusion (agents across both planes)

### 7.1 Correlation lives in the bridge

Settled in Phase 6 (corrected from the sketch this section held before it):

- **Pids everywhere a provider can give one.** herdr-core's `foreground.pid` is optional (the foreground group's leader:
  the program, not the shell); Rex's `process.foreground.pid` is always there; tmux and Broski terminals read the
  terminal's foreground process group from the kernel through one shared module (`mux/src/process.rs`,
  `proc_pidinfo` of a process on the terminal, whose `e_tpgid` is the group in front and its leader's pid): tmux asks it
  of the pane's first process, a Broski terminal of its shell, which gives the same fact `tcgetpgrp` on the master would
  without a second way of reading it. A Broski terminal reads it again at most every 250 ms after output (a program
  starting or ending prints) and every 2 s without (one that starts silently), and reports `foreground {pid, name}`;
  an ended terminal has none.
- **The question is the process group in front.** A launcher that forks (`npx claude`, a wrapper script, a shell
  function) leaves the agent as a child in the terminal's foreground group, not its leader, so the daemon asks about
  the group (`broski_mux::process_group`, the `pbi_pgid` of the pid the provider names: the group itself for Broski
  terminals and tmux, the group of the member herdr-core or Rex may name), and a backend matches any process of its own
  in it, the group's leader first.
- **The contract carries the question, not the wire.** `AgentBackend.locate?(facts: {group, cwd?, agent?})` →
  `Located = SessionRef | "unknown" | undefined` (`contract/backend.ts`): an optional TypeScript member, no schema, so
  `contract:check` stays clean. Each adapter answers its own way, cheaply: Claude Code from the CLI's register
  (`sessions/<pid>.json`), each read listing the live entries' processes with one `ps -o pid=,pgid=,lstart=` (an entry
  counts only while its pid is the process that wrote it), and the processes of the asked group listed again when the
  daemon asks, so a pid a killed CLI left to a later process never matches; a session this bridge hosts counts, a
  holder's own CLI does not. Pi from the terminal link's registry (the group of the pid each terminal `pi` says hello
  with, read once per link). Antigravity from the presence locks: one `lsof -Fpgn +d <presence folder>` lists every
  process with a lock file open, served for 2 s to every question asked meanwhile, so asking about every terminal costs
  one `lsof`, not one per terminal; a holder matches by its process group, never when it is the bridge, which holds the
  lock of every session it hosts. A backend that could not tell (a `ps` or `lsof` that failed or ran out of time, never
  kept as an empty listing) answers `"unknown"`. `BridgeCore.locate` asks every backend at once and takes the first
  session in the registry's order, waits 5 s at most for each (`LOCATE_DEADLINE_MS`), and refuses a backend naming
  another backend's session; with no session, it answers `"unknown"` when any backend could not tell, threw, ran late or
  was refused, and none only when all recognised nothing. `ContractSeam.locate` is the seam (core README §26).
- **The bridge is in no terminal's group.** The daemon starts it in a process group of its own with no terminal for
  stdin (`supervisor.rs`), so even a daemon run from a shell never puts the bridge or its children in that terminal's
  foreground group. Signals reach it from the daemon alone, by pid (SIGTERM, then SIGKILL after 10 s; `kill_on_drop`),
  and a daemon killed outright, which no group signal of launchd's or the shell's now carries to it, leaves the bridge
  to notice its parent changed and stop itself (`serve/parent-watch.ts`, within 1 s).
- **Daemon ↔ bridge.** The feed carries `link_locate {request, group, cwd?, agent?}` (the agent cut to 64 characters,
  the folder left out when the frame would pass the bridge's 1024-byte bound) and answers
  `link_locate_result {request, session?, unknown?}` through the daemon's existing request/answer table, as
  `link_decision` does ([bridge-feed.md](connectivity-v2/bridge-feed.md#terminals)).
- **The daemon's link task** (`daemon/src/fusion/links.rs`) watches the hub's terminals in-process
  (`MuxHub::watch_terminals`, the events every device session reads) and asks about a terminal 500 ms after its pid,
  agent or status state changes (a program starting, a new conversation in the same one, a turn starting), and every
  terminal with a pid every 10 s, at most four questions out at once. Only a definite none unlinks: an `unknown`
  answer, like no answer (no feed, an old bridge), changes nothing. It links with `MuxHub::set_link(terminal, Option<LinkedSession>, pid)`, which holds only while `pid` is still
  in front. The link is kept in the hub's stored record and carried across every report of the provider while the same
  pid is in front, so a provider's snapshot, which replaces whole records, never wipes it; the moment another program
  (or none) is in front the hub drops it itself. Keeping it in the record rather than a side map overlaid at each read
  lets the state's byte budget and every event see it with no second lookup.
- **`Terminal.linked: Option<LinkedSession {backend, session_id}>`** (`MuxLinkedSession` in the facade); a provider
  never sets it (`normalize` clears it). `deny_unknown_fields` stays, so a phone built before Phase 6 cannot decode a
  linked terminal: allowed, since nothing has shipped (AGENTS.md: one protocol, no minors).

### 7.2 Inbox and pushes

- **Inbox** (`client/src/inbox/terminals.rs`): `InboxRow` keeps its key and gains `live_terminal` (the terminal whose
  program runs the conversation, for "Open live terminal"); `InboxUpdate.terminals` lists a `TerminalRow {machine_id,
  machine_name, terminal, title, agent?, provider, state, status, at}` for each terminal with an OSC 7501 status and no
  link, in the rows' order. `state` is the section the status means (`blocked` needs you, `working` works, `done` and
  `error` are done, `idle` is idle), so the apps merge the two lists without reading the status themselves. A terminal
  row has no seen marker and is never cached: its state is the agent's own live report, and a status from before the
  app started says nothing true about the terminal now. The machine's `FeedStamp` includes the terminals' status and
  link projection, so a status transition re-reads the inbox and output or a resize does not. The inbox keeps each
  machine's mux subscription (no previews) for as long as it runs, on a machine with `CAP_MUX`: one full state per
  fresh link session (bounded by `MAX_MACHINE_CONTROL_BYTES`, a few KiB on a real Mac) and each terminal change after
  it, which is what reading statuses costs. `Machine.live_terminal(session)` and `Machine.linked_session(terminal)`
  serve the chat and terminal screens from the same state.
- **Pushes** (`daemon/src/fusion/pushes.rs`, `episodes.rs`), through the push path the bridge's alerts use
  (`push::send::Pusher`, which the feed client and the dialog watcher now share): entering `blocked` is Attention,
  `done` Done, `error` Failed; leaving `blocked` (another status, another episode, the terminal gone) is Resolved, sent
  only for an ask that was pushed and, as for the bridge's, to FCM devices only. Each status a terminal enters is an
  episode named `t-` + 32 hex digits of SHA-256(terminal id, state, `at_ms`), within the relay's 40-byte collapse key;
  an Attention carries it as its `request`, so its Resolved replaces it and the 12 h request memory never swallows a
  later episode. Words are made in the daemon: title the terminal's title (else its agent, else `Terminal`), body the
  status message (one line, as the hub keeps it; else what the status means), cut to 80 and 200 characters. A terminal
  with a link names its conversation as `backend`/`session` (so muting the conversation mutes its terminal, and a tap
  opens the chat before Phase 6b); one without names `backend: "terminal"`, `session: <terminal id>`. Either way the
  sealed payload carries `terminal` (left out of a session's alert, whose bytes are unchanged), which Phase 6b routes
  on. The kind switches apply; a per-terminal mute is not built (no phone can set one yet; the `terminal`/id pair is
  what it would name).
- **Only a status the daemon sees begin.** A terminal new to the daemon (at its start, at its provider's: switched on,
  or found again by its source) arrives in a status that began unseen, and herdr-core and Rex date a status from their
  own history, so it alerts nothing, or every restart would push "Finished" for idle terminals and ask again for one
  still waiting. A provider that is not connected lists nothing (herdr-core while its core restarts, its terminals
  living on in their holders): the hub's terminal watch (`hub/terminals.rs`) keeps what such a provider lost sight of,
  and when it lists a terminal again reports the change from the record it went with, so a terminal back in the episode
  it went in alerts nothing and one whose status began meanwhile (newer than the one seen last) alerts once. What a
  provider lost sight of is forgotten when it is switched off, found gone, or loses sight again.
- **Dedup.** An alert waits 2 s (`terminal_alert_grace`) so the bridge's report of the same moment arrives first, goes
  only if the terminal is still in that episode, and stays quiet when the terminal is linked to a session the bridge
  alerts about itself: one its `link_runs` names `observed` now or named within the last 15 s (`reported_memory`, past
  the bridge's 5 s `done`). `observed` is new in Phase 6: `link_runs` also lists runs it knows only from its catalog
  (a terminal's run nobody opened), for which the bridge pushes nothing, so "linked" or "listed" alone never silences a
  terminal. The memory is the daemon's (`fusion/runs.rs`), fed by each `link_runs`; a feed that closes leaves what it
  reported recent, not live.
- **Android** parses a notification's tag (`machine/backend/session/request-or-kind`) from both ends
  (`SessionTarget.ofTag`), so a terminal id with `/` in it takes down the right notification.
- **Limits.** A program that switches conversation without a status change is linked anew within 10 s; an alert that
  arrives within its grace of the bridge learning of the same session can still be doubled; Broski terminals and tmux
  report no status, so their programs get links but no alerts of their own.
- Chat: `WatchingBar` / `WatchOnly` gain "Open live terminal" when the session is linked to a terminal; the terminal
  screen gains "Reader" when it is linked to a session. Sending from the chat into a linked terminal goes through
  `mux.send` with `require_idle`, else opens the terminal with the draft in the prompt bar. No automatic answers.

### 7.3 Clipboard, uploads, handoff

Settled in Phase 7 (core half; corrected from the sketch this section held before it, which typed uploaded paths from the
daemon, offered a Mac clipboard read and kept OSC 52 in the stream).

- **What the phone may offer.** `mux.hello` answers `features`: `upload`, `handoff`, and `clipboard` when the daemon
  has a pasteboard to write (`mux.clipboard_set`). Whether a provider tells of copies is its caps' `clipboard`:
  Broski terminals, tmux and Rex do; herdr-core does not (an attach streams what its own emulator renders, which never
  carries OSC 52: checked on 0.1.23, a copy and a query printed by a program reached no attach).
- **OSC 52, Mac → phone** (`mux/src/clipboard/osc52.rs`). One streaming scanner per stream takes every
  `ESC ] 52 ; <selections> ; <base64> (BEL | ESC \)` out of the output before anything keeps it (a Broski terminal's ring,
  a tmux pane's bytes before they fan out to channels, a Rex block's held stream), whether a copy or a query. A copy of
  at most `MAX_CLIPBOARD_BYTES` (32 KiB) of valid UTF-8 becomes `ProviderEvent::Clipboard {terminal, text}`; a longer
  or broken one is dropped; a query (`?`) is dropped unanswered, so no phone's emulator ever sends the phone's
  clipboard to a Mac program or writes the phone's pasteboard by itself. A sequence cut across reads is found: the bytes
  that could begin one (at most `ESC ] 5 2`) wait for the next read, and are output after all at the stream's end; CAN
  and SUB abandon it and an ESC that is not ST ends it, as a terminal's parser does. Rex reports copies from its own
  events, not the stream (`clipboard_written` is its program's OSC 52, `selection_copied` the person's selection),
  each read whole with `clipboard_read`/`blob_read` in pages when too large for the event, never past the bound.
- **Routing.** The hub logs `clipboard {terminal, text}` (no `seq`, no state change, like previews) for subscribers
  attached to the terminal only, coalesced per terminal (the first after a quiet 250 ms at once, of those within 250 ms
  after it only the newest, when the window ends), so a program copying in a loop cannot crowd the log. The daemon's
  pump keeps each channel's terminal and reads a copy only for a terminal it has a channel on
  (`Subscription::poll_next(cx, attached)`). The phone core hands it to that terminal's views as
  `MuxTerminalUpdate::Clipboard {text}` (the last 4 kept for a UI that does not pull), and the app offers it with a tap.
- **Phone → Mac.** `mux.clipboard_set {text}` (1 byte to 32 KiB; empty text, which would clear it, is refused)
  writes through the daemon's `Pasteboard` port (`daemon/src/pasteboard.rs`): `/usr/bin/pbcopy` with the text on
  stdin, `LANG=en_US.UTF-8` its whole environment, killed after 2 s; the daemon is a LaunchAgent in the person's GUI
  session, which is what gives `pbcopy` their pasteboard. `RunOptions.pasteboard` is `None` in every test (`unsupported`), so no test writes the person's
  pasteboard. Nothing anywhere reads the Mac's pasteboard.
- **Uploads.** `mux.upload_begin {terminal, name, size ≤ 25 MiB}` reserves a number from the channels' count (never a
  terminal channel) and opens the file where the hub sends it: to the provider when its caps say `native_upload`
  (herdr-core's chunked put, 1 MiB pieces at the offset received so far, 8 MiB at most; Rex's `upload_begin` and a
  `rex.data.bytes.v1` stream, half-closed by an empty message), else into the daemon's own folder
  `<daemon home>/uploads/<uuid>-<name>` (`mux/src/uploads/`: written `0600`, `O_EXCL`, as `.part` renamed once whole, in
  a `0700` folder, the name reduced to its last component in `[A-Za-z0-9._-]` with no leading dot, swept a day after
  it was written, hourly; tmux and Broski terminals). The bytes come as UPLOAD_DATA frames on stream 4, routed to a
  task that writes them in order (never to `Channels::input`) and counted as they arrive: one past the declared size
  fails the upload, so a device session holds at most that size waiting. One upload per device session: a new begin
  gives up the one before (the phone sends one at a time, so an older one was abandoned), and so do
  `mux.upload_abort`, a fresh link session and the session's end; an upload given up keeps nothing (herdr's
  `put_abort`, Rex's cut stream, the `.part` removed). `mux.upload_finish` answers `{path, pasted}` once the last byte
  landed; `pasted` is true only for Rex, which types the path itself (its `path` is then the file's name). Nothing on
  the Mac types a path: the phone inserts `quoted_path(path)` (one shell word, single-quoted when needed) when it chooses.
  The phone core streams 64 KiB frames paced on the link's bulk tier (`Session::bulk_drained`: at most 256 KiB of it
  unsent, so the bridge's messages keep their budget), under the machine's lock so none reaches a link session that
  started over, waits until every frame is in the link before it sends `finish` (which goes on the interactive tier,
  ahead of queued bulk), and gives the upload up on any failure or the person's cancel. `MuxWorkspace::upload` runs
  it as a task of the link runtime and hands back a `MuxUpload`: `next_progress()` pulls the bytes sent, `cancel()`
  stops it however the app awaits it (UniFFI's Swift never cancels a Rust future), `finish()` answers where it
  landed or `None` once cancelled.
- **Handoff ("Continue in a terminal").** `mux.handoff {session, provider?}`: the daemon asks the bridge on its feed
  (`link_handoff`), which refuses `busy` while the session has work in flight or a holder (keep-open), else asks the
  backend for an offer that changes nothing (a refusal leaves the session and its viewers as they were), and only once
  offered closes the open session, has the backend end its own process of it at once with no grace and wait until that
  process is gone, within 5 s (Claude Code: the host finished, its CLI ended by its holder's ladder and its pid exited;
  Pi: the host's `pi` stopped under the session lock; Antigravity: `session/close` ends the worker and the presence lock
  must be free), ends the stream with a notice saying whether the conversation moved, and answers
  `{cwd, argv}` (`claude --resume <id>`, `pi [--agent-dir …] --session <id|file>`, `agy --conversation <id>`, each the
  user's own binary; core README §27, `AgentBackend.handoff`, no wire contract change). The daemon opens that as a new
  terminal of the provider asked for (else the preferred one) and answers `{terminal}`; Phase 6's link task then names
  it the conversation's live terminal once its program runs. Refusals reach the phone as `agent_busy`, `not_found`,
  `unsupported`, `provider_offline` (no bridge, a late answer, a bridge failure) or the create's own (`capacity`).
  Nothing is answered or aborted on the person's behalf.
- **Limits.** A copy is offered only while a phone is attached to its terminal (tmux and Rex stream a terminal's bytes
  only then anyway). A failed upload is told at `finish`, not as it fails; the phone sends its remaining bytes for
  nothing. A handoff whose create fails after the bridge let the session go leaves it closed, not lost: the chat opens it
  again. A phone still viewing a session that went to a terminal reads the notice and nothing more until it attaches
  again; so does one viewing a session whose release failed after it closed, whose notice says it stayed.

---

## 8. Phases

Each phase leaves the branch building and green, and is verified on the real servers before it is committed.

| Phase | Ships |
|---|---|
| **1 — Link + mux-proto** | `CAP_MUX` negotiation end to end (fresh, resume, migration); streams 3/4 routed on both sides with phone backlog accounting; the tiered phone queue with bulk gated on the bulk streams' unacked bytes; per-stream unacked accounting in `proto::Session` (`Link::unacked_bytes_on`); daemon `pending_mux_ctrl` ahead of the bridge; the `broski-mux-proto` crate (frames, control messages, model, limits, tests); a daemon `MuxPump` that answers `mux.hello`/`mux.subscribe` from an empty model with a per-process `instance_id`, answers other methods `unsupported`, and closes unknown channels. Tests: caps in every handshake case, per-stream accounting through acks and resumes, tiers with a fake link, daemon answers interleaving with a bridge flood, a caps-0 phone getting no mux traffic, an over-deep request answered `invalid`, session-level priority through a real daemon, and a large bridge message crossing while the phone types over a 200 ms round trip. |
| **2 — Hub, Broski terminals, daemon wiring (the end-to-end slice)** — shipped | `broski-mux` with `MuxHub`, the `Connector` trait object, `Discovery` sources (`broski_mux::sources()`, Broski only) with `mux.rescan`, the 5 s re-scan and the `mux.json` switches; the state bound settled as `MAX_MACHINE_CONTROL_BYTES` for answers and events; Broski terminals; `MuxPump` fed by the hub (channels per device session with one provider attach each, `pending_mux_data` and the mux data gate on Phase 1's per-stream unacked accounting, round-robin channels, fresh-session teardown, every method of §4.4 routed, Broski terminals answering what they cannot do `unsupported`); `mux` in `control.sock`'s status and `broski-link status`. Proof: hub tests against a scripted provider, Broski terminals on real PTYs, and a test phone over the real link that lists, creates, attaches active and passive, types into, resizes, sends to, interrupts, re-attaches after a fresh session and closes a Broski terminal, plus a flood test of echo latency and the data gate ([terminals.md §9](terminals.md#9-tests)). |
| **3 — herdr-core, Rex, tmux (three connectors in parallel)** | Each connector against the Phase 2 trait: herdr-core — shipped ([terminals.md §4](terminals.md#4-herdr-core); a scripted core on a real socket for every path, and `BROSKI_TEST_HERDR_CORE=1` against the Mac's real core: list, an observing attach that leaves the grid as it was, and typing, resizing, sending, reading, interrupting and closing only in a terminal it creates), Rex (from the live server's own schemas and `/llms.txt`; fake-server tests + an opt-in live test with a session it creates), tmux (tests against a throwaway server on a private socket). Rex shipped ([terminals.md §5](terminals.md#5-rex)): `socket::check_owned` before every dial, the hub handing `mux.create`'s group to its provider in the provider's own ids, the ring shared with Broski terminals, the daemon's sources passed in `RunOptions.mux_sources` so test daemons keep to Broski terminals and never reach the person's Rex; proof: `mux/tests/rex.rs` and `rex_calls.rs` against a fake Rex (snapshot skipped, passive never owning, writes one at a time in order, resume and start-over, undo, upload, reconnect) and `rex_live.rs` on the Mac's Rex (a passive watch of the person's terminal that changes nothing, then create, type, send, read, interrupt, upload, close and undo in the test's own session). tmux shipped ([terminals.md §6](terminals.md#6-tmux)): `TmuxDiscovery` in `broski_mux::sources()` on the person's server, a test's own on a private socket; proof: connector tests on a private server, each guard shown to fail without it, and a test phone over the real link driving a tmux pane through the daemon ([terminals.md §9](terminals.md#9-tests)). |
| **4 — BroskiCore** — shipped | `broski-client` mux workspace and terminal view (views get title/status from the workspace state; bounded per-view queues with SizeControl/Reset as ordered elements), `Machine::caps`, the hub's preview poller and `previews` events, `broski-mobile` facade, client tests on the in-process daemon with real Broski terminals; both mobile builds. |
| **5 — Apps** | Terminals tab, terminal screen on `MuxTerminalView`, passive/active size, atomic prompt send, Files entry, provider switches, on iOS and Android; unit tests and e2e screenshots. iOS shipped ([apps/ios/README.md](../../apps/ios/README.md)): `AppTab.terminals` with rows built like the inbox's and previews only while the list shows; one `TerminalScreen` on `TerminalTransport` (`MuxTerminalTransport`, and `BridgeTerminalTransport` kept until Phase 8 but no longer opened); a provider without `automatic_input` gets every byte through `receiveReplay`, so Ghostty answers nothing there, and elsewhere a passive view's emulator bytes go as automatic input until the first interaction sends the phone's grid and the claim; the host's grid drawn by sizing the surface in its own cells and scaling it to fit; `mux.send` with `respect_human`, then `require_idle` where the provider has no human gate, the draft kept until taken; Files' Open Terminal Here and folder list on the hub; the providers' switches under Machines. Proof: `MuxTerminalTests`, `TerminalsTabTests`, and `TerminalsEndToEndTests` / `WorkspaceEndToEndTests` against the test machine's Broski terminals. Android shipped ([apps/android/README.md](../../apps/android/README.md#terminals)): one terminal screen over a `TerminalTransport` with two adapters (`ContractTransport` over the contract's `TerminalView` until Phase 8, `MuxTransport` over `MuxTerminalView`); a terminal opens passive and is drawn at the host's grid scaled to fit, focus, a keystroke, a prompt or Fit to This Phone takes the size (resize, then claim or the first keystroke), Give Size Back hands it back, leaving detaches; a reset's history is fed unanswered, answers go as automatic input only to a provider whose caps take them; the prompt goes through `mux.send` behind the provider's human-typing gate with the draft kept until taken (typed as paste and Enter where the provider has no such gate); the Terminals tab (provider then group, previews while shown, New Terminal, swipe to close with Undo where offered, "Update Broski on this Mac"); Files' Open Terminal Here and folder terminals on the link when the Mac serves them; Settings › Machines' provider switches and rescan; proof: `TerminalViewModelTest`, `MuxTransportTest`, `TerminalsModelTest` and `RealMachineTest` (f) and (x) on the real daemon's Broski terminals. |
| **6 — Fusion below the apps** — shipped | §7.1–7.2: Broski terminals' foreground pid (the foreground lookup shared with tmux), `AgentBackend.locate` in each adapter and `BridgeCore.locate`, `link_locate`/`link_locate_result` on the feed, `observed` in `link_runs`, the daemon's link task and `MuxHub::set_link`, `Terminal.linked`, terminal pushes with episodes, Resolved and dedup, the sealed `terminal` field through to both facades, Android's tag parsing, terminal inbox rows, `InboxRow.live_terminal` and the facade's link helpers. Proof: each adapter's `locate` on real fixtures (a live process in Claude's register, a terminal `pi` linked through the real extension, a real `flock` seen by `lsof`), the core's locate and the feed round trip through the real bridge, the daemon's link and pushes through a scripted provider, the real relay and a local APNs, and a phone whose inbox shows a terminal's status and then, once the real bridge recognises the program, the conversation's live terminal. |
| **6b — Fusion in the apps** | Terminal rows merged into the inbox's sections, a terminal push routed by `terminal`, Reader / Open live terminal / chat send into a linked terminal, on iOS and Android. Android shipped ([apps/android/README.md](../../apps/android/README.md#terminals)): `InboxItem` merges `InboxUpdate.terminals` into the sections newest first in the session rows' anatomy (a terminal mark, never pinned, muted, marked or cached), through the agent, Mac, state and search filters, counted by the tab bar, a tap opening the terminal; a row with `live_terminal` offers Open Live Terminal first in its menu; a push of a terminal with no conversation (backend `terminal`) opens that terminal, a linked one the chat, and a terminal's screen takes its notifications down like a chat; a watch-only chat (`controllable` false) of a conversation a terminal runs shows Open Live Terminal over a prompt bar sending through `MuxWorkspace.send` `require_idle` (no view attached), a refusal opening the terminal with the message in its prompt bar and why while it stays the chat's draft until the terminal sends it (`PhoneSession.draftDelivered`), the prompt bar's text saved with the screen's state; a chat the phone drives keeps its composer, linked or not, with Open Live Terminal in its overflow; a terminal's screen keeps its agent's alerts quiet and takes them down by the sealed `terminal`, linked or not (`VisibleTerminal`); Reader on the terminal screen from `Terminal.linked`. Proof: `InboxModelTest`, `NotificationModelTest`, `NotificationsTest` (a tap's intent to its route) and `RealMachineTest` (y) on the real daemon and bridge, which links a Broski terminal to a watch-only session through test-machine's new `locate` command and `{"seed":…,"external":true}` (the chat's message kept until the terminal sends it), and a second one to a session the phone drives, whose chat keeps its composer. iOS shipped ([apps/ios/README.md](../../apps/ios/README.md)): `TerminalRow`s merged into Needs you / Working / Done / Idle by when each changed (`InboxSection.group`, `InboxItem`), built like a session's row, never pinned, cached or marked seen, a folder filter leaving them out and an agent filter keeping the agent they run; Open Live Terminal on a session row's swipe, context menu and VoiceOver actions; a tap on a terminal push routed by `PushTarget.route` (no conversation: the terminal; linked: its chat), its alerts kept off the screen showing that terminal and taken down when its row stops needing the person; a watch-only chat (`controllable` false) whose conversation a terminal runs showing Open Live Terminal and a composer that sends through `MuxWorkspace.send` with `require_idle`, a refusal of that gate opening the terminal with the message in its prompt bar and why while it stays the chat's draft until the terminal sends it (`DraftStore.delivered`), while a chat the phone drives keeps sending through the bridge, linked or not; Open Live Terminal in the overflow of any linked chat; Reader on a linked terminal's screen. Proof: `InboxTests`, `TerminalFusionTests`, and `TerminalFusionEndToEndTests` on the test machine, whose new `{"locate":<group>,"session":…}` has the real bridge recognise a terminal's shell as running a seeded watch-only session (`{"seed":…,"external":true}`), so the daemon's link task links it: Reader, Open Live Terminal from the row, and the chat's message refused (`unsupported`: Broski terminals report no status) and sent from the terminal. Not run end to end: terminal rows and terminal pushes (Broski terminals report no status). |
| **7 — Clipboard, uploads, handoff** — core shipped | §7.3: `features` in `mux.hello`, caps `clipboard`; the OSC 52 scanner in Broski terminals, tmux and Rex's held stream, Rex's own copy events, `clipboard` events to attached phones only, `mux.clipboard_set` through the `Pasteboard` port; uploads streamed as UPLOAD_DATA (kind 9) to herdr-core's chunked put, Rex's bytes stream or the daemon's folder, one per device session; `AgentBackend.handoff` in each adapter, `BridgeCore.handoff`, `link_handoff` on the feed and `mux.handoff`; the phone core's `upload` (a `MuxUpload` with pulled progress, `cancel` and `finish`), `clipboard_set`, `handoff`, `send` without a view, `features`, `MuxTerminalUpdate::Clipboard` and `quoted_path`, through both facades. Proof: the scanner across every cut; uploads through the real Broski PTYs, a private tmux, the scripted herdr-core and the fake Rex; copies from real shells and panes; the real daemon with a test phone (one at a time, abort, the byte cap, two phones and one copy, a fake pasteboard, handoff through the scripted feed); each adapter's handoff on the real `claude` and `pi` and on agy's recorded answers with a real `flock` holder; the client uploading 3 MB into a Broski terminal, its progress counted to the end, and `cat` of its quoted path, and a 25 MiB upload cancelled mid-way over a slowed link leaving no part in the daemon's folder. Android's UI shipped ([apps/android/README.md](../../apps/android/README.md#terminals)): the terminal prompt bar's `+` (photo picker, camera, documents picker) streams a file through `MuxWorkspace.upload` under a floating "Sending …" over how much of it went, with Cancel (`MuxUpload.cancel`, the card saying Cancelled) and puts `quoted_path` into the draft unless `pasted`, where `features` lists `upload`; Send Clipboard to Mac there where it lists `clipboard`; a program's copy floats as "Copied on your Mac · Copy Here" and reaches the phone's clipboard only on the tap; Continue in a Terminal in the chat's overflow for a hosted session on a Mac listing `handoff`, with its progress, each refusal in words and the new terminal opened on success. Proof: `TerminalExchangeTest`, `ChatTerminalWordsTest` and `RealMachineTest` (y): a picked file's path in the draft and `cat` of it, an OSC 52 copy taken on tap, the fake backend's refusal of a handoff in words. iOS app UI shipped: the terminal prompt bar's `+` (Photo Library, Camera, Choose File where `features` has `upload`; Send Clipboard to Mac where it has `clipboard`), files sent one at a time under how much of each went, Cancel giving the one on its way up on the Mac (the card saying Cancelled) and leaving the terminal's screen doing the same with no card (`TerminalTransfers.end`), a photo named for the bytes it sends (a library HEIC goes as a `.jpg` JPEG), with the quoted path put into the draft unless `pasted`, a Mac copy offered above the bar for a tap ("Copied on your Mac · Copy Here"), Continue in a Terminal in a hosted chat's overflow with progress, refusals in words and the new terminal opened. Proof: `TerminalFusionTests`, and `TerminalFusionEndToEndTests`: a library HEIC uploaded into a Broski terminal as a JPEG and copied by its path, a shell's OSC 52 copy taken and pasted back, a refused handoff (the test bridge's agent has none), and a terminal left while a 16 MB photo goes up over a link test-machine slows (`{"latency":…}`) leaving nothing in the daemon's folder. |
| **8 — Remove the old terminal path** — shipped | The bridge's PTYs (`workspace/pty/`, `native/pty/pty_helper.c`), the sidecar its compiled binary extracted (`bootstrap.ts`; the build compiles `src/index.ts`, ships no `libbroski_pty.dylib`, and `install.sh` removes the one an earlier install left), the core's terminal viewers and `term.*` handlers, `WorkspaceHost`'s terminals and `dispose` (`CoreOptions.workspace` is the host itself, no factory), `term.*`, `term_output`/`term_exited`, `WorkspaceInfo.terminal` and the six `MAX_TERMINAL_*` bounds from the contract (regenerated, `workspace_terminal.rs` gone), the PTY bench scenario and its budgets, the phone core's `client/src/terminal` and the facade's `TerminalView`/`TerminalUpdate`, iOS's `BridgeTerminalTransport`, `TerminalOutbox` and `.newTerminal`, Android's `ContractTransport`, `TerminalRoute` and bridge folder terminals: every terminal is the hub's, and a Mac without `CAP_MUX` gets "Update Broski on this Mac", no fallback (daemon and apps ship together). The Claude Code REPL tests run on Bun's PTY. `broski-bridge doctor` checks the providers (`link_terminals`, [terminals.md §8](terminals.md#8-status)) from `control.sock`'s `mux`, whose providers now carry their `detail`: a warning for a daemon with no hub, a provider in error (with why) or none connected, else each connected one with its open terminals; tested on stand-in control sockets in `doctor_link_path.test.ts` and run against a test daemon (ok) and a daemon from before the hub (the warning). Proof: the bridge's typecheck, lint, layers, contract check, mutants and full suite; the compiled binary built and run without a sidecar; `cargo test --workspace`; both cores rebuilt with their tests; the iOS and Android unit tests and lint; iOS's e2e over terminals, files and fusion; Android's `RealMachineTest` (b), (c), (e), (f), (x), (y). The intermittent (f)/(x) failure, typed keys landing the app on the inbox right after a new terminal opens, happens on the pre-6b code too. |

---

## 9. Security

- No new listener: the hub only dials local same-user sockets it has checked; phones reach it only through an
  authorised Noise session.
- Typing into a terminal from the phone is the feature; nothing is ever typed on a timer or answered automatically.
  `mux.send` from a non-terminal screen honours the provider's human-typing gate and refuses a busy or blocked agent.
- Uploads: sanitised names (last component, `[A-Za-z0-9._-]`, no leading dot), fresh uuid prefix, `O_EXCL` `0600`
  files in a `0700` daemon-owned folder, written as `.part` and renamed once whole, 25 MiB cap enforced as the bytes
  arrive, removed a day after; the Mac never types a path for the phone.
- Clipboard: terminal copies (OSC 52, Rex's copy events) offered only to a phone attached to the terminal, at most
  32 KiB, never written to the phone's pasteboard without the person's tap; OSC 52 taken out of every stream, so a
  program's query is never answered with the phone's clipboard; explicit phone sends only to the Mac's pasteboard
  (`pbcopy`, minimal environment, 2 s), and nothing reads the Mac pasteboard.
- Handoff: never of a session with work in flight or a holder; the bridge's own process of it ends before a terminal
  resumes it, so two processes never write one conversation; nothing is answered or aborted on the person's behalf.
- Bounded everything: frame sizes, control JSON size and depth, list lengths, preview lengths, per-device channels.
- Never write a real person's name, home path, host name, socket path with a user in it, or token into code, tests,
  fixtures, docs or commits (`scripts/check-personal-info.sh`).

## 10. Verification rules for every phase

- Rust: `cargo fmt --all --check`, `cargo clippy --workspace --all-targets -- -D warnings`, the touched crates' tests;
  the whole `cargo test --workspace` before a phase is committed.
- Bridge (when touched): `bun run typecheck`, `bun run lint`, `bun run check:layers`, `bun run contract:check`,
  `bun test` for the touched areas.
- Live checks against the Mac's herdr-core and Rex run read-only (list, subscribe, passive/observe attach, screen
  reads); typing, resizing and creating happen only in terminals the test created itself and closes afterwards.
- Apps: `scripts/build-ios-core.sh`, `scripts/build-ios-app.sh --test`, the Android core/terminal/app Gradle tasks and
  lint, and the e2e scripts for screens that changed.
