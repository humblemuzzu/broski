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
                                            └── tmux (the person's server: list-panes, tmux -C)
```

## 1. The hub

`MuxHub::start(settings, sources)` runs once per daemon (`lib.rs` → `Parts` → `SessionDeps`), scans
its sources before the first phone can ask, and `MuxHub::run` asks them again every 5 s until shutdown,
then shuts every provider down (Broski terminals end with the daemon).

- **Sources.** A `Discovery` returns the providers it finds now; `Always` is a provider that is always
  there. `broski_mux::sources(shell, tmux)` lists every source, one line per connector; `tmux` names
  the tmux server (`RunOptions.tmux`: the person's own, a private socket in tests). A provider its
  source stops finding is unregistered with everything it reported; one found again is started again.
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
  (`provider_offline`). A `mux.create` group names its provider the same way and reaches it without
  the prefix; with neither, the first running provider that can create, in the order herdr-core,
  Rex, tmux, Broski.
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
  absolute offsets (`ring.rs`), with the size changes made between its bytes.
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

## 4. tmux

`TmuxTerminals` (`mux/src/tmux/`) shares the panes of the person's tmux server as `tmux:default`.
Caps: passive attach, size control, atomic send, groups, create. No automatic input: tmux is the
terminal of its panes and answers their queries (DA, DSR, colours) itself, so the phone's emulator
replies are dropped. No status: tmux has no status protocol, and OSC 7501 would only be bytes inside
an attached pane's output, so its terminals carry none. No undo, no uploads, `require_idle`
`unsupported`.

- **Finding it** (`source.rs`): launchd gives the daemon a fixed PATH, so `tmux` is looked for on the
  login shell's PATH, then the daemon's. The login shell is asked once, in the background, so a slow
  profile never holds up the daemon's start (`broski/login_env.rs`: one interactive login shell
  printing `env -0` between markers, 10 s, its process group killed, as the bridge asks); tmux is
  looked for from the first scan after it answers. The binary is chosen the first time one is found
  and checked then: before 3.2 (no `pause-after`, no `-N`) the provider reports `error`. The server is
  the one that binary finds by itself, with `TMUX` removed and the login shell's `TMUX_TMPDIR` passed
  on (tmux refuses a socket directory another user owns or others may write); `TmuxServer::Socket`
  names another. The provider is there while the server has a session (`list-sessions` at every
  scan).
- **Structure** (`structure.rs`, `listing.rs`): one `list-panes -a` every 2 s from `start` to `stop`,
  and at once when a control client sees a window or session change. tmux says nothing when a title,
  a folder or the program in a pane changes, so the poll goes on while channels are attached. A
  session is a group `$N`, a window a group `@N` under it, a pane a terminal `%N` in its window (a
  pane linked into several sessions is listed once). The title is the program's (OSC 2), else
  `pane_current_command`: tmux titles a pane with the host name until its program names it.
  `foreground` is `pane_current_command` with the pid of the pane's terminal foreground process
  group (macOS `proc_pidinfo` of the pane's first process: its `e_tpgid`); `exited` comes from
  `pane_dead`; `agent` is never set. At most 1,000 panes. A listing that fails reports `error` and
  leaves the channels to their control clients; a server that is gone ends every channel
  `provider_gone`, except those of panes `close` killed, which end `closed` (closing the last pane
  ends the server).
- **Control clients** (`control.rs`, `client.rs`): one `tmux -u -N -C attach-session -E -f
  pause-after=1 -t $N` per session with a channel attached. `-N` never starts a server and `-E` keeps
  the daemon's environment out of the session. Its channels hold it and the connector knows it only
  weakly, so it ends with its last channel: what was sent is still written, then its input closes and
  tmux ends it (killed after 2 s). Every command goes out on one line and tmux answers each with its
  own `%begin`/`%end` (or `%error`) block, matched in order; a block tmux ran by itself (flags 0, such
  as the attach) is skipped, a line it cannot parse is one error block, and a block ends only at the
  `%end` that repeats its guard. An answer's callback runs in the reader, at its place in the stream.
  Bounded: a line 1 MiB, a block 2 MiB (newest lines kept), 1 MiB of commands waiting.
- **Output**: `%output` and `%extended-output` are unescaped (`\ooo`) and handed on as bytes, never
  decoded, so a character tmux splits across two lines reaches the phone whole. The output of a pane
  no channel watches is read and dropped: never `refresh-client -A %N:off`, which stops tmux reading a
  pane only control clients watch.
- **Repaints** (`paint.rs`, `viewers/repaint.rs`): tmux never repaints a control client. A channel is
  repainted when it attaches, at `%layout-change` of its window, at `%continue`, and when it holds
  1 MiB the phone did not read (dropped, not kept). A repaint is one line: `display-message` (sizes,
  cursor, modes, history size) and `capture-pane -e -J` of up to 2,000 lines of scrollback, of the
  screen, and of the main screen behind an alternate one. tmux runs a line without reading a pane in
  between, so the paint holds exactly the output before it, and the output that arrives until its
  answer is dropped. The channel gets `Reset` counting the paint as history, the pane's
  `SizeControl`, then the paint: scrollback and screen joined by CR LF (for an alternate screen: the
  main one, its saved cursor, `?1049h`, then the alternate one), then SGR reset, scroll region,
  cursor, insert mode, cursor keys, keypad, bracketed paste and cursor visibility.
- **`pause-after`**, measured with tmux 3.8: while another client (the Mac's terminal) keeps tmux
  reading a pane, a control client that stops reading makes tmux keep everything the pane prints for
  it (51 MB printed: 68 to 73 MB in the tmux server). With `pause-after=1` tmux pauses the pane for
  that client instead (32 to 36 MB); the connector continues it at once (`refresh-client -A
  %N:continue`) and repaints at `%continue`. When every client of a pane is a control client that
  stopped reading, tmux stops reading the pane and checks no client's age until output moves again,
  so the program can freeze whatever `pause-after` says; the connector's reader never waits for a
  phone, so that takes the daemon itself stopping.
- **Who sizes it** (`viewers/claim.rs`): a control client that never asked for a size is left out of
  window sizing, so passive and observing channels never resize anything. Under `window-size latest`
  (tmux's default) only a window's latest client sizes it, and a client becomes that only for its
  session's current window. So a claim probes the pane first and goes ahead only when its window is
  the one the session shows, or no other client is attached: `refresh-client -f !ignore-size` (after
  a give-back), `switch-client -E` to its own session (it becomes the latest client; nothing else
  changes), `refresh-client -C <grid>`, then a probe. Otherwise the claim would resize the window the
  Mac shows, and the channel keeps watching at the Mac's size. `leads` is set while this channel's
  claim holds and the window has its grid; each size is judged by the claim as it stood when its
  commands were sent, since tmux runs them in that order. Giving back is `refresh-client -f
  ignore-size` and the size again (the flag alone resizes nothing), after which every other attached
  client sizes the window as if this one were not there. Typing on the Mac takes the size there;
  typing or focusing on the phone takes it back. One grid per control client: the channel that
  claimed last leads.
- **Input**: `send-keys -H` with the bytes in hex, tmux's one input path, at most 512 bytes a command.
- **`mux.send`**: `set-buffer` and `paste-buffer -d -p` (bracketed when the program asked for it,
  newlines as carriage returns), then Enter after 200 ms (`PASTE_GAP`), held in the client's writer
  so nothing typed through it lands in between. `respect_human` answers `human_typing` within 3 s of a
  phone keystroke or of a key pressed at a terminal attached to the session (`client_activity`, kept
  in whole seconds). Commands go through the session's control client when one runs, so they keep
  their order with the channels' typing; otherwise through a one-shot `tmux`.
- **The rest**: `mux.read` is `capture-pane -p -J -S -<lines>`, its blank bottom dropped, the last
  `lines` (at most 10,000), at most 256 KiB. `mux.interrupt` is `send-keys C-c`. `mux.create` is
  `new-window -P -F #{pane_id}` in the group's session (right after a window group), else in a
  session of its own named `broski` (`new-session -d -E`), in the folder when it exists; one word of
  a command is quoted for the shell, since tmux runs a lone word through it and several directly.
  `mux.close` is `kill-pane`.

## 5. The daemon's mux pump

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

## 6. Status

`control.sock`'s `status` answer carries `mux: {providers: [{id, state, enabled, terminals}], channels}`,
and `broski-link status` prints it as one line:

```
terminals broski connected (2)  1 attached
```

## 7. Tests

- `mux/tests/hub.rs`: a provider the test reports for — scoped ids and one gapless `seq`, a lagging
  subscriber resynchronised, a switch that persists across a restart and drops stale reports, a sink
  from an earlier registration of the same id that reports nowhere, the count and byte bounds of the
  state and of the event log, providers leaving and coming back.
- `mux/tests/hub_locks.rs`: a connector whose caps sit behind its own mutex, reporting while holding it
  from another thread and from inside every call, against every hub call that reaches a provider; a
  deadlock fails it after 10 s instead of hanging.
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
- `mux/tests/tmux.rs` and `mux/tests/tmux_size.rs`: a real tmux server on a private socket
  (`-f /dev/null`, `/bin/sh`, a temp HOME, killed with the test), never the person's own, found
  through the real sources. What it lists (sessions, windows, panes with title, size and foreground)
  and the provider leaving with its server; a passive attach that never resizes, whose RESET counts
  its paint exactly, and that receives bytes 0x01 to 0x1f, a backslash and a character split across
  two writes as the program wrote them; `mux.send`, `human_typing` after a phone keystroke,
  `require_idle` refused, a screen read, Ctrl+C stopping `sleep`; panes opened in the `broski`
  session and in a group, in a folder, and closed with CLOSE `closed`, the last one too; the control
  client ending with its last channel. With another client sizing the window as the Mac's terminal
  would: a claim taking the window, the Mac taking it back, typing taking it again, giving it back;
  an active attach leading at once but never resizing a window the Mac does not show. A phone that
  reads nothing is repainted with less than 2 MiB held of 6.8 MB printed, and a daemon whose runtime
  is stalled while a pane the Mac's terminal also reads prints 51 MB keeps the tmux server under
  50 MiB and repaints after. Each of these fails with its guard removed: `pause-after` (68 to 73 MB), the
  channel's backlog bound (7.2 MB held), the claim's `switch-client` (the claim never wins), the
  closing set (`provider_gone` for a pane closed on purpose).
- `daemon/tests/tmux.rs`: a test phone over the real link and the real daemon on a private tmux
  server: listed after a rescan, a passive attach with its paint, `mux.send` and `mux.read`, typing
  that takes the size (SIZE_CONTROL inline, `stty size` and the window agree), the provider in the
  status, and close with CLOSE `closed`.
