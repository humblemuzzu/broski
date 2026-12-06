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
                                            └── Broski terminals (daemon-owned PTYs)
```

## 1. The hub

`MuxHub::start(settings, sources)` runs once per daemon (`lib.rs` → `Parts` → `SessionDeps`), scans
its sources before the first phone can ask, and `MuxHub::run` asks them again every 5 s until shutdown,
then shuts every provider down (Broski terminals end with the daemon).

- **Sources.** A `Discovery` returns the providers it finds now; `Always` is a provider that is always
  there. `broski_mux::sources(shell)` lists every source, one line per connector. A provider its source
  stops finding is unregistered with everything it reported; one found again is started again.
- **State.** Providers in their order, groups and terminals in the order they first appeared, with
  ids scoped `<provider>/<native id>` by the hub (a connector only ever sees its own ids). Every string
  is cut to its bound, control characters removed, and a record whose scoped id would pass
  `MAX_LABEL_CHARS` is left out.
- **Events.** Every change is one `Event` (`providers_changed`, `groups_changed`, `terminal_upserted`,
  `terminal_removed`, `terminal_status`) carrying the `seq` it brings the state to, numbered without
  gaps and encoded once into a log of the last 1,024. Each device session reads the log at its own
  pace (`Subscription::poll_next`); one that falls further behind gets `Next::Lagged` and sends a
  `resync` with the whole state, so no subscriber ever holds an unbounded queue.
- **One message.** A full state answers `mux.subscribe` and is the data of `resync`, so it must fit one
  message from the Mac: `MAX_MACHINE_CONTROL_BYTES` (1 MiB; a request from the phone keeps
  `MAX_CONTROL_BYTES`, 64 KiB). The hub keeps 64 KiB for the providers (at most 16, every string of
  theirs at most 256 characters) and the envelope, and admits a group or terminal only while the
  encoded rest still fits; past that, or past `MAX_TERMINALS`/`MAX_GROUPS`, a record is left out with a
  warning.
- **Switches.** `mux.provider_set` switches a provider off or on. Off: its connector is stopped, its
  groups and terminals leave the state, a report it makes from before the switch is dropped (each
  switch starts a new epoch), and calls to it answer `provider_offline`. The ids switched off are kept
  in `<daemon home>/mux.json` through the `Settings` port (`daemon/src/mux_settings.rs`, on `fsx`:
  atomic, `0600`, a corrupt file moved aside and every provider on).
- **Routing.** A terminal id names its provider by the part before the first `/`; the hub hands the
  rest to that connector, refusing a provider that is unknown (`not_found`), off or not running
  (`provider_offline`). `mux.create` with no provider uses the first running one that can create, in
  the order herdr-core, Rex, tmux, Broski.
- **Locks.** The hub never calls a connector while holding its own lock, so a connector may report
  from inside any call.

## 2. The provider interface

`Connector` (`mux/src/connector.rs`) is a trait object: providers are independent modules registered by
one line in `sources()`, which a closed enum would turn into edits of shared match arms. Async methods
return a boxed future (`BoxFuture`), the one cost of `dyn`.

| Method | Contract |
|---|---|
| `id`, `kind`, `label`, `caps` | identity and `ProviderCaps`; caps are read again whenever the provider reports its state |
| `start(sink)`, `stop()`, `shutdown()` | report through `ProviderSink` (state, what it has, every change) until `stop`; `stop` ends every attached channel with `provider_gone`; `shutdown` is the daemon stopping |
| `attach(terminal, AttachRequest{mode, size, facts})` | an `Attached`: `cols`, `rows`, `leads`, a `Feed` of `Downstream` and an `UpstreamHandle` for `Upstream`; dropping it detaches |
| `send(terminal, SendRequest{text, submit, gate})` | `Sent`, `HumanTyping`, `Busy`, `Blocked` or `Unsupported` |
| `read_screen`, `interrupt`, `create`, `close(terminal, undo_secs)`, `undo_close`, `upload` | the rest of §3.2 of the plan |

`Downstream` is `Output(bytes)` (at most `DATA_CHUNK_BYTES`), `SizeControl`, `Reset` and `Closed`, in
byte order, `Closed` last. `Upstream` is `Input` (typed: claims the size, counts as human typing),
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
  the terminal back. It starts with `Reset`, the size in effect where the ring begins, then the bytes,
  each size change in byte order, then live output; one that falls behind the ring is reset the same
  way.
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
  (`capacity`). Params of the wrong shape answer `invalid`; any other method `unsupported`.
  `mux.subscribe {previews: true}` answers `unsupported` until previews ship. `mux.send` answers `{}`, or
  `human_typing`, `agent_busy`, `agent_blocked` or `unsupported`.
- **Output**: DATA, SIZE_CONTROL and RESET on stream 4 in byte order; CLOSE on stream 3, taken only after
  everything before it was handed to the link.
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
  subscriber resynchronised, a switch that persists across a restart and drops stale reports, the count
  and byte bounds, providers leaving and coming back.
- `mux/tests/broski.rs`: real `/bin/sh` on real PTYs with a temp HOME — echo, `stty size` following the
  leader, a passive attach that never resizes, an exit reported once after its output, SIGKILL after an
  ignored SIGTERM, the 20-terminal cap, and a late viewer's replay of a scrolled ring.
- `daemon/tests/terminals.rs`: a test phone over the real link — hello, subscribe, create with its
  event, active and passive attaches, typing, RESIZE with SIZE_CONTROL, `mux.send` refused then sent,
  Ctrl+C, the status line, a fresh session releasing the channels while the terminal runs on and replays,
  and close with CLOSE; and a flood whose neighbour's echo stays prompt while the phone, acknowledging
  nothing, receives no more than the gate allows.
