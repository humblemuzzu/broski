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
                                            ├── herdr-core (one framed connection per session socket)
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
  (`provider_offline`). `mux.create` with no provider uses the first running one that can create, in
  the order herdr-core, Rex, tmux, Broski.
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

## 4. herdr-core

`HerdrCore` (`mux/src/herdr/`) is herdr-core, the terminal runtime under the Herdr app
(`github.com/herdrdev/herdr-core`, Apache-2.0). The client is written from herdr-core's own spec
(`schema/README.md`, `hc schema`) and checked against the installed 0.1.23; no herdr-core or
Herdr app code is copied. herdr-core keeps its terminals in holder processes, so they outlive the
daemon, every phone and herdr-core's own restarts; Broski only lets go of them.

- **Discovery** (`discover.rs`): `HerdrSessions` finds every session's socket where herdr-core puts
  it: `HC_SOCKET`; `$XDG_RUNTIME_DIR/herdr-core/<session>.sock` when that is set; else
  `<state>/<session>/<session>.sock`, `<state>` being `$XDG_STATE_HOME/herdr-core` or
  `~/.local/state/herdr-core` with `~` the person's home from the passwd entry
  (`LoginShell.home`). Holder sockets beside them (`<session>.holder.<id>.sock`) speak another
  protocol and are skipped; a `socket` set in herdr-core's own `config.toml` is not read. Each
  socket is a provider `herdr-core:<session>`, labelled `Herdr` (`Herdr (<session>)` for another
  session), whether or not its core answers: one that does not is `not_running`.
- **Before each dial** (`mux/src/socket.rs`, `check_owned`): herdr-core's socket has no auth, so
  the boundary is the user. The socket, symlinks resolved, must be owned by the daemon's uid and sit
  in a directory nobody else may write to (owned by that uid or root, not group- or world-writable);
  otherwise the provider is `error` with the reason, and the socket is never dialed.
- **The connection** (`session.rs`, `conn.rs`, `wire.rs`, `rpc.rs`): `hello {framed: true,
  generation: 1}` in plain mode, answered within 500 ms; frames start at the byte after the
  answer's newline. The answer must say generation 1, a version from 0.1.11 (the oldest core the
  Herdr app runs on), framed mode, and `terminal.attach` and `events.subscribe` among its methods;
  else the provider is `error` saying which. The caps come from the same answer: `size_control`,
  `automatic_input` and `status` from its features, `atomic_send`, `native_upload` and `create` from
  its methods (`terminal.send`, `terminal.put`, `terminal.run`), `passive_attach` and `groups`
  always, `undo_close` never. One connection carries everything: JSON-RPC on channel 0 (ids, answers
  in any order, 10 s for each; a call given up is cancelled with `$/cancelRequest`, and a channel
  its late answer opens is closed at once), the event stream, and every attach. A channel an answer
  opens is routed before the next frame is read, so none of its frames arrives unrouted. Typing is
  refused while more than 4 MiB waits for herdr-core to read it. When the connection ends the
  provider is `not_running` ("herdr-core went away"), lists nothing, every channel closes with
  `provider_gone`, and the core is dialed again after 250 ms, then backing off to 5 s while it stays
  away (`hc update` restarts it while the holders keep every terminal).
- **The list** (`events.rs`, `record.rs`, `publish.rs`): one `events.subscribe {}`, which hears
  every terminal and every document (naming a document narrows a subscription to documents), with
  1 MiB of credit at once beside its 256 KiB window, as the Herdr app grants it, and each frame
  credited back as it is read: a stream left at its window stalls without a word. Its JSON lines,
  split anywhere across frames, are joined back (at most 16 MiB each) and applied in `seq` order; a
  `missed` replaces everything and the layout is read again. Listed are this machine's live
  terminals, what `terminal.list` shows by default: a finished terminal leaves the list (an attach
  to it learns how it ended from its CLOSE), and terminals of machines this core added
  (`machine/t7`) never come in. After each batch of events the hub is told only what changed: a
  snapshot first, then groups, upserts, removals, and a status that changed alone as a status.
- **A terminal** as the phone sees it: its title is the program's own (OSC title), else its name,
  else what runs in it, else its program; its folder is the foreground process's, else where it
  started. herdr-core's records carry no agent: it is the app the program reports (OSC 7501
  `app`), else what runs in it now, else its program, as `hc ls` derives it. The status is the
  root OSC 7501 report (a word outside idle, working, blocked, done and error is left out), timed by
  `status_ms`. The owner is left out: herdr-core tells only a terminal's viewers who leads it.
- **Groups** (`layout.rs`): the Herdr app's layout is the document `herdr-app`, read with `doc.get`
  (after subscribing, and again on each of its `doc` events) and never written. Each space is a
  group `space:<id>` named by its name, else what the app calls it (its terminals' `where` label,
  `<space> / <tab>`), else its folder; each tab a group `tab:<id>` under it, named, else by its
  place (1, 2, …). A terminal belongs to the tab whose block tree shows it; spaces on another
  machine are left out. A terminal the document does not show is placed by the `herdr.space` and
  `herdr.tab` labels the app gives its terminals.
- **Attach** (`attach.rs`, `stream.rs`): one `terminal.attach` per Broski channel, on the
  provider's connection, with 1,000 lines of history, the phone's colors and cell size as
  `display`, and `size_control: true` when the core has it.

  | mode | `terminal.attach` |
  |---|---|
  | active | the phone's grid, `resumed: false`: it leads at once |
  | passive | the terminal's own grid, `resumed: true`: it leads only once it types, resizes, focuses or claims, and when herdr-core gives the size to it anyway (no other screen shows the terminal) the grid does not change |
  | observe | `observe: true`: herdr-core never lets it type or size |

  herdr-core's frames become the hub's in byte order: DATA → `Output` (16 KiB pieces); SIZE_CONTROL
  → `SizeControl`, `leads` from its bit 0; a paint → `Reset {history_bytes: 0}`, then the paint as
  output (a paint is the screen herdr-core renders, never the program's bytes, so it holds no query
  to answer late); CLOSE → `Closed`, `exited` with the code or signal when the program ended,
  `closed` when it was killed, `provider_gone` otherwise (lost with its holder, the core
  stopping). A paint is told by its first byte, CAN, on the first DATA after attaching and on the
  first after the stream's window ran out: only a viewer that stalled can have had its backlog
  replaced by herdr-core's repaint. herdr-core is credited as the pump takes output, in 64 KiB
  steps, never as it arrives, so a phone that falls behind falls behind inside herdr-core, which
  drops a backlog past 4 MiB and repaints. The other way: `Input` → DATA; `AutomaticInput` → kind 6
  when both the core's features and the attach answer say `automatic_input`, else dropped (as
  DATA it would take the size, and herdr-core answers the program's queries itself); `Resize` →
  RESIZE; `Focus` → FOCUS; `Facts` → FACTS as the phone sent them; `Claim(true)` → a RESIZE to the
  phone's grid (herdr-core leads by activity: the typing viewer that last sent DATA, RESIZE or
  FOCUS(1)). An observing channel refuses typing and claims.
- **Without `size_control`** (0.1.23 as installed has no SIZE_CONTROL): the size is told from what
  herdr-core reports, the attach answer's grid first, then each `size` event of the terminal, and
  this phone leads while it was the last to type, resize, focus or claim and the grid is its own.
  The caps then say `size_control: false`.
- **Calls** (`calls.rs`): `send` is `terminal.send`, which pastes and presses Enter: `respect_human`
  is herdr-core's own gate (it waits for 3 s without a key, or up to a minute for a draft the
  person leaves), `require_idle` adds `if: "idle"`. A send still held after 8 s is cancelled, which
  herdr-core honours unless the text is already going in: `human_typing`. `blocked` answers
  `agent_blocked` (never `force`: nothing answers a prompt for the person), `status_mismatch`
  answers `agent_busy`, and a send without submit is `unsupported`. `read_screen` is
  `terminal.read`; `interrupt` is `terminal.interrupt` with no wait for its effect (herdr-core
  presses the program's own stop key: Esc for an agent that reports its status, Ctrl+C otherwise);
  `create` is `terminal.run` with the folder, the argv if any, `TERM=xterm-256color`,
  `COLORTERM=truecolor` and `keep: true` as the Herdr app runs its terminals, and for a group the
  labels that make the app show it in that space or tab; `close` is `terminal.kill` then
  `terminal.rm`; `upload` is `terminal.put` (8 MiB at most), which answers where the file landed
  and types nothing.
- **What herdr-core cannot do**: undo a close (`undo_close` answers `unsupported`, as does
  `close` with `undo_secs`); give the size back (there is no release: `mux.claim {take: false}`
  does nothing, and the size stays until the Mac types, resizes or focuses there, or the channel
  detaches); arrange spaces and tabs (it has no such API, and the app's document is read only);
  paste without Enter.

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
- `mux/tests/herdr.rs`, `herdr_attach.rs`, `herdr_calls.rs`: a scripted herdr-core on a real Unix
  socket laid out as herdr-core lays out a session (`common/fake_herdr/`), crediting streams as
  herdr-core does — the list with its groups, agents and statuses, finished and other machines'
  terminals left out, events split across 5-byte frames, an old `seq` dropped, the layout read
  again on its `doc` event, `missed`, reconnecting with channels closed `provider_gone`, the socket
  check refusing a group-writable directory without dialing, a core of another generation or too
  old, discovery skipping holder sockets; every attach param per mode, every frame both ways, no
  more than the window before the feed takes any, a repaint after falling behind turned into one
  `Reset`, the size inferred on a core without `size_control`; every call, and a send held for the
  person given up after 8 s.
- `mux/tests/herdr_live.rs`, opt in with `BROSKI_TEST_HERDR_CORE=1`: this Mac's own herdr-core —
  the list (counts and shapes only, nothing a terminal shows is printed), an observing attach to a
  terminal the person runs that gets its size and paint and leaves its grid as it was, then a
  terminal of its own in a temporary folder: typed into, resized, sent to (and refused while not
  idle), read, interrupted, killed and removed.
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
