# Shared terminals on the Mac — `broski-mux`

Crate `packages/link/mux` (`broski-mux`), and the daemon's mux pump in
`packages/link/daemon/src/session/mux/`. The terminals on the Mac reach the phone over Broski Link as
plain terminal bytes on streams 3 and 4, never through the bridge. What crosses the wire is defined in
`packages/link/mux-proto` (`broski-mux-proto`); the plan and the phases still to come are in
[shared-terminals-architecture-plan.md](shared-terminals-architecture-plan.md).

```
phone ── link ── session actor ── MuxPump (per device session: channels, requests, subscription)
                                     │
                                     └── MuxHub (one per daemon: providers, merged state, events)
                                            ├── Broski terminals (daemon-owned PTYs)
                                            └── Rex (WebSockets over its Unix socket, §7)
```

## 1. The hub

`MuxHub::start(settings, sources)` runs once per daemon (`lib.rs` → `Parts` → `SessionDeps`), scans
its sources before the first phone can ask, and `MuxHub::run` asks them again every 5 s until shutdown,
then shuts every provider down (Broski terminals end with the daemon).

- **Sources.** A `Discovery` returns the providers it finds now; `Always` is a provider that is always
  there. `broski_mux::sources(shell)` lists every source, one line per connector; the daemon takes its
  sources in `RunOptions.mux_sources`, so a test daemon keeps to Broski terminals and never reaches a
  multiplexer the person runs. A provider its source stops finding is unregistered with everything
  it reported; one found again is started again.
- **State.** Providers in their order, groups and terminals in the order they first appeared, with
  ids scoped `<provider>/<native id>` by the hub (a connector only ever sees its own ids). Every string
  is cut to its bound, control characters removed, and a record whose scoped id would pass
  `MAX_LABEL_CHARS` is left out.
- **Events.** Every change is one `Event` (`providers_changed`, `groups_changed`, `terminal_upserted`,
  `terminal_removed`, `terminal_status`) carrying the `seq` it brings the state to, numbered without
  gaps and encoded once into a log of the last 1,024 that holds at most 4 MiB (an event can be as
  large as a whole state; the newest is always kept). Each device session reads the log at its own
  pace (`Subscription::poll_next`); one that falls further behind gets `Next::Lagged` and sends a
  `resync` with the whole state, so no subscriber ever holds an unbounded queue.
- **One message.** A full state answers `mux.subscribe` and is the data of `resync`, so it must fit one
  message from the Mac: `MAX_MACHINE_CONTROL_BYTES` (1 MiB; a request from the phone keeps
  `MAX_CONTROL_BYTES`, 64 KiB). The hub keeps 64 KiB for the providers (at most 16, every string of
  theirs at most 256 characters) and the envelope, and admits a group or terminal only while the
  encoded rest still fits; past that, or past `MAX_TERMINALS`/`MAX_GROUPS`, a record is left out with a
  warning.
- **Switches.** `mux.provider_set` switches a provider off or on. Off: its connector is stopped, its
  groups and terminals leave the state, its caps are cleared until it reports again, a report it
  makes from before the switch is dropped, and calls to it answer `provider_offline`. Every
  registration and every switch takes the next epoch from one counter, and a `ProviderSink` reports
  only while its epoch is the provider's: a sink kept from before a switch, or from a registration
  of the same id that its source then stopped finding, never reports again. The ids switched off are kept
  in `<daemon home>/mux.json` through the `Settings` port (`daemon/src/mux_settings.rs`, on `fsx`:
  atomic, `0600`, a corrupt file moved aside and every provider on).
- **Routing.** A terminal id names its provider by the part before the first `/`; the hub hands the
  rest to that connector, refusing a provider that is unknown (`not_found`), off or not running
  (`provider_offline`). `mux.create` goes to the provider named, else to the one whose group it names
  (a group id names its provider the same way, and reaches the connector in its own ids), else to the
  first running one that can create, in the order herdr-core, Rex, tmux, Broski.
- **Locks.** The hub never calls into a connector while holding its own lock: it reads a found
  connector's `id`, `kind` and `label` before it locks, knows its caps only from its reports, and
  lets the connectors it drops (a provider gone, a duplicate a source found again) go after
  unlocking. So a connector may report from inside any call and while holding any lock of its own
  (`mux/tests/hub_locks.rs`).

## 2. The provider interface

`Connector` (`mux/src/connector.rs`) is a trait object: providers are independent modules registered by
one line in `sources()`, which a closed enum would turn into edits of shared match arms. Async methods
return a boxed future (`BoxFuture`), the one cost of `dyn`.

| Method | Contract |
|---|---|
| `id`, `kind`, `label` | identity, read whenever a source finds the provider, before the hub takes its lock |
| `start(sink)`, `stop()`, `shutdown()` | report through `ProviderSink` (its state with its `ProviderCaps`, what it has, every change) until `stop`; `stop` ends every attached channel with `provider_gone`; `shutdown` is the daemon stopping |
| `attach(terminal, AttachRequest{mode, size, facts})` | an `Attached`: `cols`, `rows`, `leads`, a `Feed` of `Downstream` and an `UpstreamHandle` for `Upstream`; dropping it detaches |
| `send(terminal, SendRequest{text, submit, gate})` | `Sent`, `HumanTyping`, `Busy`, `Blocked` or `Unsupported` |
| `read_screen`, `interrupt`, `create`, `close(terminal, undo_secs)`, `undo_close`, `upload` | the rest of §3.2 of the plan |

Caps come only with a state: `ProviderEvent::State {state, detail, caps}`. A provider can do nothing
until its first report, and a connector that finds a method missing reports its state again without
the capability (herdr-core learns its features from `hello`, Rex from its method list).

`Downstream` is `Output(bytes)` (at most `DATA_CHUNK_BYTES`), `SizeControl`, `Reset(Reset
{history_bytes})` and `Closed`, in byte order, `Closed` last. The first `history_bytes` of output after
a `Reset` are history (plan §4.3): a connector that repaints from the raw output counts all of it; one
whose repaint is a screen it renders (herdr-core's paint, Rex's `format vt`, tmux's `capture-pane`) counts
its paint, or 0.
`Upstream` is `Input` (typed: claims the size, counts as human typing),
`AutomaticInput` (emulator replies: neither), `Resize`, `Focus`, `Facts` and `Claim(take)`. Flow control
is by the reader: the pump polls a feed only while the phone's link can take more, so a connector that
must credit its own upstream (herdr-core) credits as items are taken.

## 3. Broski terminals

`BroskiTerminals` (`mux/src/broski/`) are PTYs the daemon owns, for a Mac that runs no multiplexer. They
outlive the bridge and every phone and end with the daemon. Caps: passive attach, size control,
automatic input, atomic send, create; no status, groups, undo, upload or screen reads (those answer
`unsupported`).

- **The shell** (`login.rs`): `LoginShell::of_this_user()` takes the passwd entry's shell and home, else
  `$SHELL` and `$HOME`, else `/bin/zsh` and `/`. Tests pass their own (`/bin/sh` and a temp HOME) through
  `RunOptions.login_shell`. An interactive terminal runs `-<name>` as argv[0]; a command runs as
  `<shell> -l -c <argv, shell-escaped>`. The environment is only the login-session names of the
  daemon's own (`USER`, `LOGNAME`, `PATH`, `TMPDIR`, `LANG`, `LANGUAGE`, `TZ`, `SSH_AUTH_SOCK`,
  `__CF_USER_TEXT_ENCODING`, `COMMAND_MODE`, every `LC_*`), `PATH` defaulting to
  `/usr/bin:/bin:/usr/sbin:/sbin`, plus `HOME` and `SHELL` of the shell and `TERM=xterm-256color`. A
  folder that is not an absolute path to a directory falls back to HOME.
- **The PTY** (`pty.rs`): `openpty` with the winsize set before exec (pixels = cells × cell size, the grid
  clamped to 1..500); master `O_NONBLOCK | FD_CLOEXEC`, slave as stdio; a `pre_exec` that only makes
  async-signal-safe calls: `setsid`, `TIOCSCTTY`, default dispositions for CHLD HUP INT QUIT TERM ALRM
  PIPE, an empty signal mask. Reads and writes go through tokio's `AsyncFd`; reading stops at EOF or EIO.
- **Always read**: one task reads each terminal from the start, watched or not, into a 512 KiB ring at
  absolute offsets (`mux/src/ring.rs`, which Rex shares), with the size changes made between its bytes.
- **One writer** (`writer.rs`): keystrokes, pastes and Ctrl+C reach the program in order, in 16 KiB
  writes that wait out EAGAIN and retry EINTR; at most 1 MiB waits for a program that is not reading.
- **The end, once**: one task waits for the process and is the only one that signals it, so no signal
  reaches a reaped pid. After it ends, the output is waited for until the terminal closed or 100 ms were
  quiet (1 s at most); then the end is reported once (`exited` with the code or signal, `closed` after
  `mux.close`). Close is SIGTERM, then SIGKILL after 300 ms (interactive shells ignore SIGTERM).
- **At most 20**: an ended terminal stays (its output can still be replayed) until it is closed or a new
  terminal takes the place of the oldest ended one; with 20 running, `create` answers `capacity`.
- **Viewers** (`viewer.rs`): each attach reads the ring at its own offset, so a slow phone never holds
  the terminal back. It starts with `Reset` counting what the ring holds then as history, the size in
  effect where the ring begins, then the bytes, each size change in byte order, then live output; one
  that falls behind the ring is reset the same way. A query in the ring was asked long ago and its
  answer would reach the live program as typing, so the phone answers none in the history.
- **Who sizes it**: the active channel that last typed, resized, focused or claimed leads, and the
  terminal takes its grid (`TIOCSWINSZ`, then SIGWINCH to the shell); every viewer gets the new
  `SizeControl`, with `leads` set for the leader only. A passive attach never resizes; an observer
  never leads or types. Emulator replies are written only from the leader, else the first viewer that
  may type, so a query is answered once. Nobody leads an ended terminal.
- **`mux.send`**: the text as the program's paste: bracketed (`ESC[200~ … ESC[201~`, with any end
  marker inside removed) only when its output switched bracketed paste on, newlines as carriage
  returns; with `submit`, Enter follows after 200 ms (herdr-core's gap: a program that would read an
  Enter arriving with the paste as part of it sees the paste end first). The paste and its Enter are one
  writer job, so no other input splits them. `respect_human` answers `human_typing` within 3 s of a
  keystroke; `require_idle` is `unsupported`, since a Broski terminal reports no agent status.
  `mux.interrupt` writes Ctrl+C.

## 4. The daemon's mux pump

`MuxPump` (`daemon/src/session/mux/`) is one device session's end of streams 3 and 4, used only when
`CAP_MUX` was negotiated.

- **Channels** (`channels.rs`): numbered from 1, never reused within a link session, at most
  `MAX_CHANNELS`, one provider attach each. A passive channel sends nothing upstream that would take the
  size: its RESIZE is kept, its FOCUS dropped; its first keystroke or `mux.claim {take: true}` makes it
  active and sends the kept RESIZE, then the claim. `take: false` gives the size back and makes it
  passive. An observing channel forwards only FACTS. Input for a channel that is not open is answered
  with CLOSE `unsupported`; a CLOSE from the phone detaches.
- **Requests** (`requests.rs`): every request gets exactly one answer. `mux.hello`, `mux.subscribe`,
  `mux.detach` and `mux.claim` are answered at once; `mux.attach`, `mux.create`, `mux.send`,
  `mux.interrupt`, `mux.close`, `mux.read`, `mux.undo_close`, `mux.provider_set` and `mux.rescan` by a
  task bounded by 15 s (`provider_offline` past it, or when the task fails), at most 64 in flight
  (`capacity`). A request that names its id is answered `invalid` when it is malformed, nested past
  `MAX_JSON_DEPTH` or larger than `MAX_CONTROL_BYTES` (64 KiB, at any size the link carries: the id
  is read in one pass over the rest without parsing it; `invalid`, not `capacity`, since sending it
  again cannot help); only one with no readable id is dropped. Params of the wrong shape answer
  `invalid`; any other method `unsupported`.
  `mux.subscribe {previews: true}` answers `unsupported` until previews ship. `mux.send` answers `{}`, or
  `human_typing`, `agent_busy`, `agent_blocked` or `unsupported`.
- **Output**: DATA, SIZE_CONTROL and RESET (with its history count) on stream 4 in byte order; CLOSE on
  stream 3, taken only after everything before it was handed to the link. The pump forwards what the
  phone sends upstream as it comes: which replies to send is the phone's rule (plan §4.3).
- **Flow control** (`flow.rs`): the pump is read through `mux::input(pump, gates)`, an arm of the actor's
  select like the bridge's and the screen's. Task answers, events and CLOSEs are read only while the mux
  control backlog is empty, so it never overflows (a session that falls behind on events is
  resynchronised instead); terminal output only while
  the mux data gate is open as well: stream 4 under `MUX_DATA_READ_HIGH` (512 KiB) unacked, open again
  under `MUX_DATA_READ_LOW` (256 KiB), the whole window under `BRIDGE_READ_HIGH`, and no output frame
  waiting in `pending_mux_data` (drained after the bridge in `retry_pending`). Attached channels are read
  round-robin from the one after the last read, so one busy terminal cannot starve another. The phone's
  echo therefore waits behind at most 512 KiB of output, measured at under 0.3 s in a debug build behind
  an endless flood (`daemon/tests/terminals.rs`).
- **Fresh sessions**: a fresh link session releases every attach, drops the requests still running, the
  subscription and `pending_mux_data`, and numbers channels from 1 again; a resumed session keeps all of
  it. A device session that ends releases its attaches with it. Terminals run on either way.

## 5. Status

`control.sock`'s `status` answer carries `mux: {providers: [{id, state, enabled, terminals}], channels}`,
and `broski-link status` prints it as one line:

```
terminals broski connected (2)  1 attached
```

## 6. Tests

- `mux/tests/hub.rs`: a provider the test reports for — scoped ids and one gapless `seq`, a lagging
  subscriber resynchronised, a switch that persists across a restart and drops stale reports, a sink
  from an earlier registration of the same id that reports nowhere, the count and byte bounds of the
  state and of the event log, providers leaving and coming back.
- `mux/tests/hub_locks.rs`: a connector whose caps sit behind its own mutex, reporting while holding it
  from another thread and from inside every call, against every hub call that reaches a provider; a
  deadlock fails it after 10 s instead of hanging.
- `mux/tests/rex.rs`, `mux/tests/rex_calls.rs`: the Rex connector through the hub against a fake Rex
  server (`tests/common/fake_rex/`: a private socket speaking the control and data protocols, every
  request kept) — groups and terminals with their facts and events; a passive attach whose snapshot
  (with another stream's record inside it, cut across messages) never reaches the phone, whose
  repaint RESET counts the paint, whose program look-alike APC stays output, and which sends no
  `own_block`, `disown_block` or `resize`; 40 keystrokes reaching Rex in order with never two writes
  in flight; claim and release; a dropped stream resumed from the exact byte, a start-over repainted
  and a closed block ending the channel; gated sends, Ctrl+C and screen reads; create in the group
  named or in Broski's own session; only the newest undoable close undone and handed back; an
  upload half-closed; a dropped control connection resumed with its token, and a new client ending
  the channels.
- `mux/tests/rex_live.rs`, opt in with `BROSKI_TEST_REX=1`: the Mac's real Rex — the snapshot's
  shapes; a passive attach to one of the person's terminals that repaints while their size, owner and
  requested sizes stay unchanged and no ownership change happens; then, in a session the test makes
  and destroys, create with a command, an active attach that leads, typing, a gated send, a screen
  read, Ctrl+C, an upload Rex types the path of, close with undo and the undo. It prints counts only.
- `mux/tests/broski.rs`: real `/bin/sh` on real PTYs with a temp HOME — echo, `stty size` following the
  leader, a passive attach that never resizes, an exit reported once after its output, SIGKILL after an
  ignored SIGTERM, the 20-terminal cap, and a late viewer's replay of a scrolled ring that its RESET
  counts exactly.
- `daemon/tests/mux.rs`: answers, events and CLOSEs on the control stream, an over-deep and an
  oversized request (past 64 KiB and past 1 MiB) each answered `invalid` once.
- `daemon/tests/terminals.rs`: a test phone over the real link, in phases — hello, subscribe, create with
  its event, an active attach that types; RESIZE with SIZE_CONTROL and a passive attach that never
  sizes; `mux.send` refused then sent, and Ctrl+C; the status line; a fresh session releasing the
  channels while the terminal runs on, a RESET whose count is exactly the replay that follows (a DA1
  query printed earlier inside it), and close with CLOSE. And a flood whose neighbour's echo stays
  prompt while the phone, acknowledging nothing, receives no more than the gate allows.

## 7. Rex

`RexServer` (`mux/src/rex/`), provider `rex:default`, is written against the installed server's own
reference (`GET /llms.txt` on its socket and `rex api describe`, API revision 24, server 0.1.0 build
2181) and checked against the live server. Caps: passive attach, size control, atomic send, undo
close, native upload, status, groups, create; no automatic input. A terminal block method the server
lacks (`block_creator.list`) turns its capability off.

- **Finding it** (`discovery.rs`): the socket `REX_SERVER` names when it names one (a path or
  `unix://…`), else `~/Library/Application Support/rex/server.sock`. Rex is a provider while connected,
  or while it answers a hello within 500 ms; the source finds the same connector every time. Every dial
  (control, data, probe) first checks the socket (`socket::check_owned`): this user's, in a folder no
  other user can write.
- **Control** (`control.rs`, `sync.rs`, `events.rs`): a WebSocket at `/api/control` over the socket,
  subprotocol `rex.control.v1`, no Origin, no compression offered; a hello under 512 bytes
  (`api_revision` and `api_min_revision` 24, client `Broski`); requests matched by id within 10 s.
  `session.bootstrap {event_scope: "all", attach_session_ids: []}` brings every session's events, a
  block's own included, without joining a session; then every session's `session.view` and each
  terminal's `title`, `pwd`, `process`, `size` and `program_status`. Events apply in order; an event
  and an answer keep whichever is newer by `seq` (an answer holds every event up to its own), per
  field and per status record. A gap in `seq` starts the connection over. A drop reconnects (250 ms
  doubling to 5 s) with the reconnect token: a resumed client keeps its channels, a new one (the token
  lasts a minute) ends them with `provider_gone`, and either way everything is read again. `stop`
  closes with a close frame, so Rex ends the client at once instead of holding it a minute.
- **The picture** (`mirror.rs`, `facts.rs`, `status.rs`): sessions are groups in Rex's order
  (`session_moved` lists them again), windows are their child groups, and the terminal blocks
  (`com.superlogical.terminal`) of the views are terminals. A detached block, or one an undoable close
  holds, is not shown, as Rex.app shows neither; only Broski's own undoable close stays, with
  `undo_until_ms`. Title: the program's, else the block's label, else the foreground process. Folder:
  the OSC 7 `file://` URL decoded, else the foreground process's. Status: the most urgent OSC 7501
  record (blocked, error, working, done, idle; the newest among equals), dated from its RFC 3339 time.
  Agent: that record's app, else the foreground process's name. Owner: this phone while Rex names
  Broski's client, another screen for any other client.
- **Sessions joined only while used** (`hold.rs`): a data connection, an ownership call, an undoable
  close and an upload need this client attached to the session, and every attachment lists Broski
  among the session's clients; a session is attached at the first such use and detached when the last
  lets go.
- **One stream per block** (`tap.rs`, `pump.rs`, `stream.rs`): Rex refuses a client a second data
  connection to a block, so every channel watching a block shares one, read always into a 512 KiB ring
  with its size marks (the ring Broski terminals use, `mux/src/ring.rs`): `data.connect` for a ticket,
  `/api/data` with `rex.data.terminal.v1`, HELLO, WELCOME. The stream starts with a snapshot in
  Ghostty's private format: everything up to the first record carrying this stream's nonce is dropped.
  Records: `resize` becomes SIZE_CONTROL, `child_exited` ends the channels as `exited` once read,
  `theme` and unknown types are skipped; an APC with another nonce is the program's output. A drop is
  resumed with the exact count of bytes used; a refused resume or close 1013 opens a new stream with a
  new ticket and repaints every channel; 4000 or 1000 ends them as `closed`, 1008 as `unsupported`;
  three quick failures in a row as `provider_gone`. The last channel to detach ends the stream with
  1000 (any other close leaves Rex holding it a minute).
- **Repaint** (`viewer.rs`, `paint.rs`): each attach starts with RESET, the size in effect, then the
  screen as `com.superlogical.terminal.format {format: "vt"}` renders it with every `extra_*` but the
  palette (the phone keeps its own colors, as it skips `theme` records), read in pages with
  `blob_read` up to 2 MiB, then the ring from where it stood when the paint was asked for. The paint
  asks nothing of the emulator, but RESET counts all of it as history all the same. A channel that
  falls behind the ring is repainted the same way.
- **Size**: a passive or observing attach makes no ownership call at all. An active attach, a take,
  or a keystroke on a channel that does not lead sends `session.own_block {mode: "take"}` then
  `com.superlogical.terminal.resize` with the phone's grid and cell size. The channel that took leads
  while Rex names Broski the owner; an owner change sends no size record, so the lead is marked from
  `own_block`'s answer and `block_owner_changed`. A resize from the leader resizes the block; from any
  other channel it is kept for its next take. Giving the size back, or the leader detaching, sends
  `session.disown_block`, and the block passes to whoever is next in line (Rex.app). Typing on a
  channel the Mac took the size back from takes it again: activity leads, as on Broski terminals and
  herdr-core.
- **Input** (`lane.rs`): Rex runs `write` calls in any order, so each block has one line: one request
  at a time, what is typed meanwhile coalesced into the next, takes, resizes, give-backs and pastes in
  the same line. Text goes as UTF-8 (a character cut at the end waits for its other half; bytes that
  are not UTF-8 become U+FFFD) in writes of at most an eighth of Rex's message bound. FOCUS and FACTS
  are not forwarded. Emulator replies are dropped: Rex's server runs the terminal and answers the
  program's queries itself (checked live: a DA1 query was answered with no client replying), so the
  phone's replies would reach the program twice; hence `automatic_input: false`.
- **`mux.send`**: `respect_human` is `unsupported`, as Rex has no human-typing signal; `require_idle`
  reads `program_status` now and refuses `agent_blocked` or `agent_busy`. The text goes as
  `block.event {type: "paste"}` (Rex brackets it when the program asked for that), then Enter as
  `write "\r"`, both in the block's line so no other input from Broski splits them. Enter is the
  carriage return a keyboard's Enter key sends: a `\n` reaches a program that reads keys as Ctrl+J
  (checked live: a raw-mode reader got bytes 120, 10 for `write "x\n"`), which it need not take for
  Enter.
- **The rest** (`methods.rs`, `upload.rs`): `mux.interrupt` writes Ctrl+C in the line. `mux.read` is
  `format {format: "text", trim, unwrap}`, at most its last 256 KiB, cut to the lines asked for.
  `mux.create` opens a window kept in the background (`focus: false`) in the session its group names
  (the session, or the one holding the window), else in a session labelled `Broski` made the first
  time; `argv` becomes the flavor's `command`, run through the person's shell (its window closes when
  it exits, Rex's default). `mux.close` with `undo_secs` is `block.close {undoable: true}`, Broski
  staying attached to the session that long (at most a minute, Rex's hold; leaving frees a held block);
  `mux.undo_close` is `client.undo_close {}`, which reopens the caller's newest close, so only
  Broski's newest close still within its time is undone (else `conflict`), and the reopened block,
  which Rex gives to its closer, is handed back with `disown_block`. An upload is
  `upload_begin {ref: "upload:<uuid v4>", name, size}`, the bytes on a `rex.data.bytes.v1` stream and
  an empty message to half-close it; Rex types the file's path (shell-escaped, a space after it) and
  ends the stream with 1000.
- **Approximate or impossible**: output between the snapshot point and the render can show twice;
  no human-typing gate; no automatic-input path; a paint past 2 MiB loses the oldest scrollback and
  the modes set before it; Rex answers no upload path, so the one reported is the file's name;
  clipboard events wait for Phase 7.
