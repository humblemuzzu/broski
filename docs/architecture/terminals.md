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
                                            ├── herdr-core (one framed connection per session socket, §4)
                                            ├── Rex (WebSockets over its Unix socket, §5)
                                            ├── tmux (list-panes, one control client per session, §6)
                                            └── Broski terminals (daemon-owned PTYs, §3)
```

## 1. The hub

`MuxHub::start(settings, uploads, sources, home)` runs once per daemon (`lib.rs` → `Parts` →
`SessionDeps`), scans its sources before the first phone can ask, and `MuxHub::run` asks them again every
5 s and clears out uploads older than a day every hour until shutdown, then shuts every provider down
(Broski terminals end with the daemon). `uploads` is the daemon's own folder for uploaded files
(`<daemon home>/uploads`, §10); a test passes a temp one. `home` is the person's, where a terminal made
with no folder starts (Routing).

- **Sources.** A `Discovery` returns the providers it finds now; `Always` is a provider that is
  always there. `broski_mux::sources(shell)` lists every source, one line per connector; the daemon
  takes its sources in `RunOptions.mux_sources`, so a test daemon keeps to Broski terminals and
  never reaches a multiplexer the person runs. A provider its source stops finding is unregistered
  with everything it reported; one found again is started again. A source whose every provider is
  switched off is not asked at all (no Rex hello, no `tmux list-sessions`), so Broski touches no
  server the person switched off; its providers stay listed, to be switched on. Only the scan at the
  daemon's start asks every source once, so a provider switched off is listed at all.
- **State.** Providers in their order, groups and terminals in the order they first appeared, with
  ids scoped `<provider>/<native id>` by the hub (a connector only ever sees its own ids). Every string
  is cut to its bound, control characters removed (a status message keeps its lines' words apart: each
  control character becomes a space, so it reads as one line), and a record whose scoped id would pass
  `MAX_LABEL_CHARS` is left out.
- **Links** (plan §7.1): `MuxHub::set_link(terminal, linked, pid)` records the conversation the bridge
  says the program `pid` in front of a terminal runs (`Terminal.linked`), or clears it, only while `pid`
  is still in front, as one `terminal_upserted`. A provider never reports a link (`normalize` clears
  one); the hub carries the record's link across every report of the provider while the same pid is
  in front, snapshots included, and drops it the moment another program, or none, is.
- **In the daemon** (`hub/terminals.rs`): `MuxHub::watch_terminals()` gives a task of the daemon itself
  (the fusion tasks) the terminals now and then each change as the record before and after it, read
  from the same log as the device sessions and resynchronised from the whole state when it lags. A
  terminal that goes while its provider is not connected was lost sight of, not closed (herdr-core lists
  nothing while its core restarts, its terminals living on): the watch keeps its record, and when the
  provider lists it again reports the change from that record, so the push task alerts only a status
  that began meanwhile. What a provider lost sight of is forgotten when it is switched off, its source no
  longer finds it, or it loses sight again.
- **For tests** (`testing.rs`, the `test-support` feature, which only dev-dependencies turn on): the
  scripted provider (`Scripted`) the hub, daemon and phone tests report through, a source of what a test
  puts in it (`Found`), and a real job in a process group of its own (`Job`) for its terminals to name.
- **Events.** Every change is one `Event` (`providers_changed`, `groups_changed`, `terminal_upserted`,
  `terminal_removed`, `terminal_status`) carrying the `seq` it brings the state to, numbered without
  gaps and encoded once into a log of the last 1,024 that holds at most 4 MiB (an event can be as
  large as a whole state; the newest is always kept). Each device session reads the log at its own
  pace (`Subscription::poll_next`); one that falls further behind gets `Next::Lagged` and sends a
  `resync` with the whole state, so no subscriber ever holds an unbounded queue. `previews` events
  share the log but change no state and carry no `seq`, so the log counts its own positions and a
  subscription that did not ask for previews skips them.
- **Previews** (`hub/previews.rs`): the last lines of terminals' screens as text, for a list that asks
  for them (Android's Terminals tab).
  `subscribe_previews()` (`mux.subscribe {previews: true}`) counts a subscription that asked, and only
  while one lives does the hub read anything. Once a second it reads the terminals that changed since
  their last read (an upsert, a status, or `ProviderEvent::Printed` from their connector) of providers
  that are running and whose caps say `read_screen`, at most `MAX_PREVIEWS_PER_EVENT` (32) a round, read
  longest ago first, each through `Connector::read_screen` outside the hub's lock and given up after 2
  s; a read that failed or was given up is tried again the next round. A preview reads the screen
  alone (`lines` 0), never history: herdr-core reads a full-screen program's history by scrolling it
  with the mouse wheel, which a read every second would do to the screen the person at the Mac is
  using (checked live, `previews_live.rs`). A text is the screen's last
  `PREVIEW_LINES` (10) lines down to its last one with text, at most `MAX_PREVIEW_BYTES` (2 KiB) from
  the end, tabs as spaces and no control characters but the newlines; a text the same as the last one
  sent is not sent again. One `previews` event per round carries what changed, and fits one message by a
  compile-time check of those bounds. A new subscriber that asks has every terminal read and sent again,
  and so has one resynchronised after it lagged (the previews it skipped are in no state, and the hub
  would hold back a text it already sent). Broski terminals cannot read their screen, so they have no
  previews; the apps show a terminal's title, folder and status instead.
- **Copies** (§10): `ProviderEvent::Clipboard {terminal, text}` becomes a `clipboard` event, which like
  previews changes no state and carries no `seq`, and reaches only a subscription attached to its
  terminal: `Subscription::poll_next(cx, attached)` asks the reader whether it holds a channel on the
  copy's terminal (the daemon's pump answers from its channels; the daemon's own tasks answer no). A copy
  of a terminal the state does not hold, an empty one or one past `MAX_CLIPBOARD_BYTES` is dropped.
- **Uploads** (§10): `MuxHub::upload(terminal, {name, size})` opens the file at the terminal's provider
  when its caps say `native_upload`, else in the daemon's folder; at most `MAX_UPLOAD_BYTES` (25 MiB).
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
  first running one that can create, in the order herdr-core, Rex, tmux, Broski. Its `cwd` is optional:
  the hub hands every connector an absolute path to a folder, the person's home (`MuxHub::start`'s
  `home`, the login shell's, `RunOptions.mux_home`) in place of none, a relative path or one that is
  gone, so every provider opens a terminal with no folder in the same place (left to them,
  herdr-core would start it in the core's own folder and tmux in its server's).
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
| `send(terminal, SendRequest{text, submit, gate})` | `Sent`, `HumanTyping`, `Busy`, `Blocked` or `Unsupported`; `text` is never empty: `MuxHub::send` answers an empty one `invalid` for every provider (Enter alone is a keystroke, which an attached channel types) |
| `read_screen(terminal, lines)` | the terminal's text: with `lines` 0 the screen alone, which reads only what is drawn (what previews ask); more reaches that far back into the history too (`mux.read`) |
| `interrupt`, `create`, `close(terminal, undo_secs)`, `undo_close` | the rest of §3.2 of the plan; `create` always gets an absolute folder (§1, Routing) |
| `upload(terminal, UploadRequest{name, size})` | an `Upload` written in order as the bytes arrive (`write`), whose `finish` answers where the file landed and whether the provider typed its path; dropped before `finish`, it keeps nothing. Called only for a provider whose caps say `native_upload`; the default answers `unsupported` |

`ProviderCaps`, each one a thing the phone may offer only when it is true: `passive_attach` (joins
without taking the size), `size_control` (tells who leads the size, inline with the output),
`size_release` (`claim(false)` hands the size back so another screen leads again: Rex `disown_block`,
tmux `ignore-size`, Broski's leader cleared; herdr-core has no release, so the apps offer no Give Size
Back there), `automatic_input` (emulator replies apart from typing), `atomic_send` (paste and Enter as
one step behind its typing gate), `undo_close`, `native_upload` (the provider takes the file itself,
§10), `status` (OSC 7501), `groups` (spaces, sessions, windows), `create`, `read_screen` (`mux.read` and
previews) and `clipboard` (tells of what its programs copy, §10).

Caps come only with a state: `ProviderEvent::State {state, detail, caps}`. A provider can do nothing
until its first report, and a connector that finds a method missing reports its state again without
the capability (herdr-core learns its features from `hello`, Rex from its method list).
`ProviderEvent::Clipboard {terminal, text}` says a program in it copied text (§10).
`ProviderEvent::Printed(terminal)` says a terminal printed since it last said so: it is what marks a
terminal's preview to be read again, so a connector that can read screens reports it; one that cannot
never needs to. Connectors report it through `report::Printed`, at most once a second per terminal
(as often as it is read): the first mark after a quiet second goes at once, what is marked during that
second when it ends, so the last output of a burst is told too.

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
automatic input, atomic send, create, clipboard (§10); no status, groups, undo, native upload (files go to
the daemon's folder, §10) or screen reads (those answer `unsupported`, and the caps say
`read_screen: false`, so they have no previews).

- **The shell** (`login.rs`): `LoginShell::of_this_user()` takes the passwd entry's shell and home, else
  `$SHELL` and `$HOME`, else `/bin/zsh` and `/`. Tests pass their own (`broski_mux::testing::login_shell`:
  `/bin/sh` and a temp HOME whose `.profile` sets the prompt to `$ `, since macOS's `/etc/bashrc` names
  the host and the user in it) through the sources they hand `RunOptions.mux_sources`. An interactive terminal runs `-<name>` as argv[0]; a command runs as
  `<shell> -l -c <argv, shell-escaped>`. The environment is only the login-session names of the
  daemon's own (`USER`, `LOGNAME`, `PATH`, `TMPDIR`, `LANG`, `LANGUAGE`, `TZ`, `SSH_AUTH_SOCK`,
  `__CF_USER_TEXT_ENCODING`, `COMMAND_MODE`, every `LC_*`), `PATH` defaulting to
  `/usr/bin:/bin:/usr/sbin:/sbin`, plus `HOME` and `SHELL` of the shell and `TERM=xterm-256color`. It
  starts in the folder the hub hands it (§1, Routing).
- **The PTY** (`pty.rs`): `openpty` with the winsize set before exec (pixels = cells × cell size, the grid
  clamped to 1..500); master `O_NONBLOCK | FD_CLOEXEC`, slave as stdio; a `pre_exec` that only makes
  async-signal-safe calls: `setsid`, `TIOCSCTTY`, default dispositions for CHLD HUP INT QUIT TERM ALRM
  PIPE, an empty signal mask. Reads and writes go through tokio's `AsyncFd`; reading stops at EOF or EIO.
- **Always read**: one task reads each terminal from the start, watched or not, into a 512 KiB ring at
  absolute offsets (`mux/src/ring.rs`, which Rex shares), with the size changes made between its bytes.
  OSC 52 is taken out first (§10), so the ring, every replay and the paste-mode scan never see it.
- **One writer** (`writer.rs`): keystrokes, pastes and Ctrl+C reach the program in order, in 16 KiB
  writes that wait out EAGAIN and retry EINTR; at most 1 MiB waits for a program that is not reading.
- **The end, once**: one task waits for the process and is the only one that signals it, so no signal
  reaches a reaped pid. After it ends, the output is waited for until the terminal closed or 100 ms were
  quiet (1 s at most); then the end is reported once (`exited` with the code or signal, `closed` after
  `mux.close`). Close is SIGTERM, then SIGKILL after 300 ms (interactive shells ignore SIGTERM).
- **What runs in front** (`foreground.rs`): the leader of the terminal's foreground process group,
  read from the kernel through the shell (`process.rs`, which tmux shares: `proc_pidinfo` gives the
  group in front of a process's terminal, and its leader's name), and reported as `foreground {pid,
  name}` when it changes: read again 250 ms after output at most once in that time (a program starting
  or ending prints) and every 2 s without (one that starts silently). The shell's pid is let go when
  it is reaped, so a pid the system gave to another process is never read; an ended terminal has
  no foreground. The fusion task links the terminal by this pid (plan §7.1).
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
- **Attach** (`attach.rs`, `stream.rs`): one `terminal.attach` per Broski channel, on the provider's
  connection, with 1,000 lines of history, the phone's colors and cell size as `display`, and
  `size_control: true` when the core has it.

  | mode | `terminal.attach` |
  |---|---|
  | active | the phone's grid, `resumed: false`: it leads at once |
  | passive | the terminal's own grid, `resumed: true`: it leads only once it types, resizes, focuses or claims, and when herdr-core gives the size to it anyway (no other screen shows the terminal) the grid does not change |
  | observe | `observe: true`: herdr-core never lets it type or size |

  herdr-core's frames become the hub's in byte order: DATA → `Output` (16 KiB pieces); SIZE_CONTROL
  → `SizeControl`, `leads` from its bit 0; a paint → `Reset {history_bytes: 0}`, then the paint as
  output (a paint is the screen herdr-core renders, never the program's bytes, so it holds no query
  to answer late); CLOSE → `Closed`, `exited` with the code or signal when the program ended,
  `closed` when it was killed, `provider_gone` otherwise (lost with its holder, the core stopping).
  A paint is told by its opening wherever it lands (`paint.rs`): CAN then a soft reset (`ESC[!p`),
  as herdr-core's `paint_state` and ghostty-vt's `Terminal::paint` write every paint (0.1.23 and its
  main branch alike). herdr-core paints on attach, for a viewer 4 MiB behind (its backlog dropped,
  the paint at the start of a frame), after a `terminal.read` of history that scrolled a full-screen
  program that takes the wheel (every viewer of it, in the middle of its stream), and once more when
  a sequence too long to carry over ends; a resize sends no paint (only an observer that asked for
  `resize_notifications`, which Broski does not, gets one). So the connector cuts DATA before each
  opening, even one split across frames (the end of a frame that may begin one waits for the next;
  alone it draws nothing), and never guesses from the credit window, which crediting while frames
  are in flight leaves above zero after a stall. Checked live: a scrolled read's paint mid-stream
  (`herdr_live.rs`). herdr-core is credited as the pump takes output, in 64 KiB steps, never as it
  arrives, so a phone that falls behind falls behind inside herdr-core, which drops a backlog past 4
  MiB and repaints. The other way: `Input` → DATA; `AutomaticInput` → kind 6 when both the core's
  features and the attach answer say `automatic_input`, else dropped (as DATA it would take the
  size, and herdr-core answers the program's queries itself); `Resize` → RESIZE; `Focus` → FOCUS;
  `Facts` → FACTS as the phone sent them; `Claim(true)` → a RESIZE to the phone's grid (herdr-core
  leads by activity: the typing viewer that last sent DATA, RESIZE or FOCUS(1)). An observing
  channel refuses typing and claims.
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
  `terminal.read {lines}`, whose `lines` count history above the screen (0, the screen alone, never
  scrolls anything; more, on a full-screen program that takes the wheel, scrolls it); `interrupt` is `terminal.interrupt` with no wait for its effect (herdr-core
  presses the program's own stop key: Esc for an agent that reports its status, Ctrl+C otherwise);
  `create` is `terminal.run` with the folder, the argv if any, `TERM=xterm-256color`,
  `COLORTERM=truecolor` and `keep: true` as the Herdr app runs its terminals, and for a group the
  labels that make the app show it in that space or tab; `close` is `terminal.kill` then
  `terminal.rm`; `upload` (`put.rs`) is herdr-core's chunked put: `terminal.put_begin` with the size
  and a transfer id of 32 hex digits, `terminal.put_chunk` with each whole 1 MiB piece at exactly the
  offset received so far, the rest at the end, then `terminal.put_finish`, which answers where the file
  landed and types nothing (8 MiB at most); dropped before its finish it is given up with
  `terminal.put_abort`. A core without the four methods has `native_upload: false`, and its uploads go to
  the daemon's folder. Clipboard: `false`. An attach streams what herdr-core's own emulator renders, not
  the program's bytes: a program's OSC 52 copy and query reached no attach (checked on 0.1.23), and
  herdr-core tells of no copy.
- **Previews**: `terminal.read {lines: 0}` reads the screen; DATA on an attach is reported as `Printed`.
  herdr-core tells of output only on an attach (its events, as 0.1.23's `hc schema` lists them, are
  `created`, `lost`, `restarted`, `keep`, `finished`, `removed`, `status`, `turn`, `title`,
  `labels`, `size` and `doc`; it also sends `foreground`, which the schema leaves out:
  `watch_foreground` looks every 500 ms and sends the new `{pid, name, argv, cwd}` on a change, so
  what runs in a terminal, its folder and the agent it falls back to follow it with no
  `terminal.list`, checked live), so a terminal nobody holds is read again only when one of them
  changes it: a new title or status, a resize, another program. Watching every terminal for output
  would mean an attach to each, which streams all their output and repaints 1,000 lines of history
  per terminal.
- **What herdr-core cannot do**: undo a close (`undo_close` answers `unsupported`, as does
  `close` with `undo_secs`); give the size back (there is no release: `mux.claim {take: false}`
  does nothing, and the size stays until the Mac types, resizes or focuses there, or the channel
  detaches); arrange spaces and tabs (it has no such API, and the app's document is read only);
  paste without Enter.

## 5. Rex

`RexServer` (`mux/src/rex/`), provider `rex:default`, is written against the installed server's own
reference (`GET /llms.txt` on its socket and `rex api describe`, API revision 24, server 0.1.0 build
2181) and checked against the live server. Caps: passive attach, size control, atomic send, undo
close, native upload, status, groups, create, clipboard (with `clipboard_read` and `blob_read`); no
automatic input. A terminal block method the server lacks (`block_creator.list`) turns its capability
off, and when that list cannot be read every capability resting on a block method is off.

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
  doubling to 5 s, back to 250 ms only after a connection that served 5 s, so a server that cannot
  be read or whose events have a gap is dialed ever less often) with the reconnect token: a resumed
  client keeps its channels, a new one (the token lasts a minute) ends them with `provider_gone`,
  and either way everything is read again. `stop` closes with a close frame, so Rex ends the client
  at once instead of holding it a minute.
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
  new ticket and repaints every channel; 4000 or 1000 ends them as `closed`, 1008 (the block has no
  terminal stream) as `unsupported`, which ends the phone's view rather than attaching it again;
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
  `format {format: "text", trim, unwrap}`, at most its last 256 KiB, cut to the lines asked for; with
  `lines` 0 (Rex's `format` has no screen-only form) `format {format: "text", trim}` cut to the
  block's rows, the screen as wrapped.
  `mux.create` opens a window kept in the background (`focus: false`) in the session its group names
  (the session, or the one holding the window), else in a session labelled `Broski` made the first
  time; `argv` becomes the flavor's `command`, run through the person's shell (its window closes when
  it exits, Rex's default). `mux.close` with `undo_secs` is `block.close {undoable: true}`, Broski
  staying attached to the session that long (at most a minute, Rex's hold; leaving frees a held block);
  `mux.undo_close` is `client.undo_close {}`, which reopens the caller's newest close, so only
  Broski's newest close still within its time is undone (else `conflict`), and the reopened block,
  which Rex gives to its closer, is handed back with `disown_block`. An upload is
  `upload_begin {ref: "upload:<uuid v4>", name, size}` (the session held while it runs), the bytes on a
  `rex.data.bytes.v1` stream as they arrive, in messages of at most 64 KiB, and an empty message to
  half-close it; Rex keeps the file only when exactly `size` bytes came, types its path (shell-escaped,
  a space after it) and ends the stream with 1000. An upload dropped before its end leaves the stream
  cut, and Rex keeps nothing.
- **Copies** (`clipboard.rs`): `clipboard_written` (a program's OSC 52) and `selection_copied` (the
  person's selection) become copies, their `text`, or when Rex left it out of an event too large for it,
  the whole copy read in pages with `clipboard_read` or `blob_read` by its `id`, unless its `bytes` or
  `total` pass `MAX_CLIPBOARD_BYTES`. The held stream's own OSC 52 is taken out (§10) and not told again.
- **Previews**: `mux.read` above reads the screen. Rex streams a block's output only to a client
  holding its stream, so output marks a block `Printed` only while a phone watches it; for every other
  block the signs are the terminal creator's events that come from what its programs write: `bell`,
  `title_changed`, `pwd_changed`, `program_status_changed`, `program_status_removed` (a new prompt
  clears a status), `progress_report`, `desktop_notification` and `clipboard_written` (as
  `block_creator.list` describes them on the live server), each marking the block whether or not it
  changed what Broski reports. A program that only prints text raises none of them.
- **Approximate or impossible**: output between the snapshot point and the render can show twice;
  no human-typing gate; no automatic-input path; a paint past 2 MiB loses the oldest scrollback and
  the modes set before it; Rex answers no upload path, so the one reported is the file's name.

## 6. tmux

`TmuxTerminals` (`mux/src/tmux/`) shares the panes of the person's tmux server as `tmux:default`.
Caps: passive attach, size control, atomic send, groups, create, screen reads, clipboard (a pane's OSC 52
while a channel watches it, §10). No automatic input: tmux is the
terminal of its panes and answers their queries (DA, DSR, colours) itself, so the phone's emulator
replies are dropped. No status: tmux has no status protocol, and OSC 7501 would only be bytes inside
an attached pane's output, so its terminals carry none. No undo, no native uploads (files go to the
daemon's folder, §10), `require_idle` `unsupported`.

- **Finding it** (`source.rs`): launchd gives the daemon a fixed PATH, so `tmux` is looked for on the
  login shell's PATH, then the daemon's. The login shell is asked once, in the background, so a slow
  profile never holds up the daemon's start (`broski/login_env.rs`, the daemon's only resolver: one
  interactive login shell printing `env -0` between two copies of a marker new each call, as the
  bridge asks; its process group killed only when it takes over 10 s, prints over 1 MiB or cannot
  be read, so a profile's background jobs outlive a shell that finished); tmux is
  looked for from the first scan after it answers. The binary is chosen the first time one is found
  and checked then: before 3.2 (no `pause-after`, no `-N`) the provider reports `error`. The server is
  the one that binary finds by itself, with `TMUX` removed and the login shell's `TMUX_TMPDIR` passed
  on (tmux refuses a socket directory another user owns or others may write). `sources()` registers
  `TmuxDiscovery::new(shell, TmuxServer::Default)`; a test brings its own, on `TmuxServer::Socket`.
  The provider is there while the server has a session (`list-sessions` at every scan).
- **Structure** (`structure.rs`, `listing.rs`): one `list-panes -a` every 2 s from `start` to `stop`,
  and at once when a control client sees a window or session change. tmux says nothing when a title,
  a folder or the program in a pane changes, so the poll goes on while channels are attached. A
  session is a group `$N`, a window a group `@N` under it, a pane a terminal `%N` in its window (a
  pane linked into several sessions is listed once). The title is the program's (OSC 2), else
  `pane_current_command`: tmux titles a pane with the host name until its program names it.
  `foreground` is `pane_current_command` with the pid of the pane's terminal foreground process
  group (macOS `proc_pidinfo` of the pane's first process: its `e_tpgid`, `process.rs`, which Broski
  terminals share); `exited` comes from
  `pane_dead`; `agent` is never set. A pane whose window printed since the last listing
  (`window_activity`, whole seconds, so a window that printed within the last poll counts again) is
  reported `Printed`, and the hub reads its preview again, whether or not a channel watches it. At
  most 1,000 panes. A listing that fails reports `error` and
  leaves the channels to their control clients; a server that is gone ends every channel
  `provider_gone`, except those of panes `close` killed, which end `closed` (closing the last pane
  ends the server).
- **Control clients** (`control.rs`, `client.rs`): one `tmux -u -N -C attach-session -E -f
  pause-after=1 -t $N` per session with a channel attached. `-N` never starts a server and `-E`
  keeps the daemon's environment out of the session. Its channels hold it and the connector knows it
  only weakly, so it ends with its last channel: what was sent is still written, then its input
  closes and tmux ends it (killed after 2 s). Every command goes out on one line and tmux answers
  each with its own `%begin`/`%end` (or `%error`) block, matched in order; a block tmux ran by
  itself (flags 0, such as the attach) is skipped, and a block ends only at the `%end` that repeats
  its guard. An error block is the last of its line: tmux drops the commands after one that fails
  (checked with tmux 3.8), and answers a line it cannot parse with one error block. An answer's
  callback runs in the reader, at its place in the stream. Bounded: a line 1 MiB, a block 2 MiB
  (newest lines kept), 1 MiB of commands waiting.
- **Output**: `%output` and `%extended-output` are unescaped (`\ooo`) and handed on as bytes, never
  decoded, so a character tmux splits across two lines reaches the phone whole. tmux hands a control
  client a pane's bytes as its program wrote them, OSC 52 included: each pane's are scanned (§10) before
  they reach its channels, and its copies told. The output of a pane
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
- **`mux.send`**: one command line on either route: `set-buffer`, `paste-buffer -d -p` (bracketed
  when the program asked for it, newlines as carriage returns), then `run-shell -d 0.2`
  (`PASTE_GAP`, tmux 3.2) and `send-keys Enter`. tmux drops the rest of the line at a command that
  fails, so Enter is pressed only once the paste went in, and `run-shell -d` holds the client's
  later commands, so nothing typed through it lands between the paste and its Enter. `respect_human`
  answers `human_typing` within 3 s of a phone keystroke or of a key pressed at a terminal attached
  to the session (`client_activity`, kept in whole seconds). Commands go through the session's
  control client when one runs, so they keep their order with the channels' typing; otherwise
  through a one-shot `tmux`.
- **The rest**: `mux.read` is `capture-pane -p -J -S -<lines>`, its blank bottom dropped, the last
  `lines` (at most 10,000), at most 256 KiB; with `lines` 0 `capture-pane -p -J`, the screen alone. `mux.interrupt` is `send-keys C-c`. `mux.create` is
  `new-window -P -F #{pane_id}` in the group's session (right after a window group), else in a
  session of its own named `broski` (`new-session -d -E`), with `-c` the folder the hub hands it; one word of
  a command is quoted for the shell, since tmux runs a lone word through it and several directly.
  `mux.close` is `kill-pane`.

## 7. The daemon's mux pump

`MuxPump` (`daemon/src/session/mux/`) is one device session's end of streams 3 and 4, used only when
`CAP_MUX` was negotiated.

- **Channels** (`channels.rs`): numbered from 1, never reused within a link session, at most
  `MAX_CHANNELS`, one provider attach each. A passive channel sends nothing upstream that would take the
  size: its RESIZE is kept, its FOCUS dropped; its first keystroke or `mux.claim {take: true}` makes it
  active and sends the kept RESIZE, then the claim. `take: false` gives the size back and makes it
  passive. An observing channel forwards only FACTS. Input for a channel that is not open is answered
  with CLOSE `unsupported`; a CLOSE from the phone detaches.
- **Requests** (`requests.rs`, `transfers.rs`): every request gets exactly one answer. `mux.hello`
  (with `features`: `upload`, `handoff`, and `clipboard` when the daemon has a pasteboard, §10),
  `mux.subscribe`, `mux.detach`, `mux.claim` and `mux.upload_abort` are answered at once; `mux.attach`, `mux.create`, `mux.send`,
  `mux.interrupt`, `mux.close`, `mux.read`, `mux.undo_close`, `mux.provider_set`, `mux.rescan`,
  `mux.upload_begin`, `mux.upload_finish`, `mux.clipboard_set` and `mux.handoff` by a task bounded by 15 s (`provider_offline` past it, or when the task fails), at most 64 in flight
  per device across all its sessions (`capacity`; below). A request that names its id is answered `invalid` when it is malformed, nested past
  `MAX_JSON_DEPTH` or larger than `MAX_CONTROL_BYTES` (64 KiB, at any size the link carries: the id
  is read in one pass over the rest without parsing it; `invalid`, not `capacity`, since sending it
  again cannot help); only one with no readable id is dropped. Params of the wrong shape answer
  `invalid`; any other method `unsupported`.
  `mux.subscribe {previews: true}` subscribes with previews (§1). `mux.send` answers `{}`, or
  `human_typing`, `agent_busy`, `agent_blocked` or `unsupported`.
- **A change outlives its session** (`operations.rs`): once the daemon starts a change the person
  asked of the Mac, it runs to its end whatever becomes of the device's link session; only its answer
  goes with the session that asked (a fresh session numbers its requests anew, so an old answer must
  never reach it). Every request with a task is a change except `mux.read` and `mux.rescan`, which only
  read, and `mux.attach` and `mux.upload_begin`, whose channel or open file only their session uses:
  those tasks are the session's and stop with it (`changes_the_mac` in `requests.rs`, the one place
  the methods are told apart, so a new method is a change unless listed). A change runs in a task of the
  daemon's `Operations` (one per daemon, outliving every session actor), still bounded by the 15 s;
  the session's own task only awaits its outcome, so a session that is gone drops the outcome and
  the change logs it (`a mux change ended after its session was gone`, or `failed` with its kind and
  message). The daemon's shutdown cuts a change short, logged too. The 64 are counted per device id
  in `Operations`: a slot is held from the request's start until its answer is taken or its session
  is gone, and by a change until it ends, so changes a reconnect loop leaves behind still count and
  the device never has more than 64 at once on the Mac, however many sessions or actors it goes
  through. A request is still answered exactly once while the session that asked it is current.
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
- **Uploads, copies and handoff** (`uploads.rs`, `handoff.rs`; §10): one upload per device session, its
  `UPLOAD_DATA` frames (stream 4 only) routed to a writer task, never to a channel; a copy read from the
  subscription only for a terminal a channel of this session shows; `mux.clipboard_set` to the
  daemon's `Pasteboard`; `mux.handoff` through the bridge's feed, then `MuxHub::create`.
- **Fresh sessions**: a fresh link session releases every attach, gives up an upload under way, drops the
  answers still owed (with the tasks of the requests that are not changes), the subscription and
  `pending_mux_data`, and numbers channels from 1 again; a resumed session keeps all of it. A device
  session that ends releases its attaches and its upload with it. Terminals and changes under way run
  on either way.

## 8. Status

`control.sock`'s `status` answer carries `mux: {providers: [{id, state, detail?, enabled, terminals}],
channels}`, and `broski-link status` prints it as one line:

```
terminals broski connected (2)  1 attached
```

`broski-bridge doctor` reads the same answer (`doctor/checks/link-terminals.ts`, `link_terminals`): a
warning when the daemon has no `mux` (it predates the hub), when a provider is in error (with its
`detail`), or when none is connected; otherwise ok, naming each connected provider (Broski terminals,
herdr-core, Rex, tmux) with how many terminals it has open, and listing the others as not running or
switched off.

## 9. Tests

- `mux/tests/hub.rs`: a provider the test reports for — scoped ids and one gapless `seq`, a lagging
  subscriber resynchronised, a switch that persists across a restart and drops stale reports, a
  source whose providers are all switched off never asked again until one is switched on (and one
  switched off before the start asked once), an empty send refused `invalid` before any provider, a
  sink from an earlier registration of the same id that reports nowhere, the count and byte bounds
  of the state and of the event log, providers leaving and coming back.
- `mux/tests/previews.rs`: the preview reader on paused time against a provider that counts its reads
  and reports from inside each: nothing read while no subscription asks, a first read and its text
  once one does, an unchanged terminal not read again, at most one read a second under constant
  output, the same screen not sent again, previews never reaching a subscription that did not ask,
  nothing read once the last that asked left, a provider without `read_screen` never read, a new
  subscriber that asks getting every preview again, and so does one resynchronised after lagging past
  the log.
- `mux/tests/connector_previews.rs`: previews through the real connectors with the hub reading — the
  scripted herdr-core reading a terminal again after a failed read with nothing changed, then after a
  title event, then after output on an attach; the fake Rex after a bell on a block nobody holds and
  after output on the stream of one held, every herdr-core read asking `lines: 0`.
  `mux/tests/previews_live.rs` does the same on this Mac's herdr-core (`BROSKI_TEST_HERDR_CORE=1`: a
  title) and Rex (`BROSKI_TEST_REX=1`: a bell), each in a terminal of its own it removes after,
  printing nothing a preview shows; on herdr-core also a full-screen program that takes the wheel and
  logs what it is sent, which a preview read leaves alone and a `mux.read` with history scrolls (with
  previews reading 64 lines of history it was sent 13 wheel events by the first preview).
- `mux/tests/hub_locks.rs`: a connector whose caps sit behind its own mutex, reporting while holding it
  from another thread and from inside every call, against every hub call that reaches a provider; a
  deadlock fails it after 10 s instead of hanging.
- `mux/tests/herdr.rs`, `herdr_attach.rs`, `herdr_calls.rs`: a scripted herdr-core on a real Unix
  socket laid out as herdr-core lays out a session (`common/fake_herdr/`), crediting streams as
  herdr-core does — the list with its groups, agents and statuses, finished and other machines'
  terminals left out, events split across 5-byte frames (a `foreground` event among them), an old
  `seq` dropped, the layout read again on its `doc` event, `missed`, reconnecting with channels
  closed `provider_gone`, the socket check refusing a group-writable directory without dialing, a
  core of another generation or too old, discovery skipping holder sockets; every attach param per
  mode, every frame both ways, no more than the window before the feed takes any, a repaint after
  falling behind preceded by a `Reset` however the feed was credited meanwhile, a paint in the
  middle of a frame and one split across two after a `Reset` while CAN alone stays output, the size
  inferred on a core without `size_control`; every call, and a send held for the person given up
  after 8 s.
- `mux/tests/herdr_live.rs`, opt in with `BROSKI_TEST_HERDR_CORE=1`: this Mac's own herdr-core —
  the list (counts and shapes only, nothing a terminal shows is printed), an observing attach to a
  terminal the person runs that gets its size, a `Reset` and a paint with herdr-core's opening, and
  leaves its grid as it was, then a terminal of its own in a temporary folder: typed into, resized
  (no repaint), its `foreground` and folder followed through `sleep` and back, sent to (and refused
  while not idle), read, a full-screen program's history read whose repaint arrives mid-stream
  after a `Reset`, interrupted, killed and removed.
- `mux/tests/rex.rs`, `mux/tests/rex_calls.rs`: the Rex connector through the hub against a fake Rex
  server (`tests/common/fake_rex/`: a private socket speaking the control and data protocols, every
  request kept) — groups and terminals with their facts and events; a passive attach whose snapshot
  (with another stream's record inside it, cut across messages) never reaches the phone, whose repaint
  RESET counts the paint, whose program look-alike APC stays output, and which sends no `own_block`,
  `disown_block` or `resize`; 40 keystrokes reaching Rex in order with never two writes in flight; claim
  and release; a dropped stream resumed from the exact byte, a start-over repainted, a closed block
  ending the channel and a block with no terminal stream ending it `unsupported`; gated sends, Ctrl+C
  and screen reads; create in the group named or in Broski's own session; only the newest undoable close
  undone and handed back; an upload half-closed. `mux/tests/rex_connection.rs`: a dropped control
  connection resumed with its token, a new client ending the channels, a server that cannot be read
  dialed at 0, 0.25, 0.75 and 1.75 s rather than every 250 ms, and one whose terminal methods cannot
  be listed offering none of the caps that rest on them.
- `mux/tests/rex_live.rs`, opt in with `BROSKI_TEST_REX=1`: the Mac's real Rex — the snapshot's
  shapes; a passive attach to one of the person's terminals that repaints while their size, owner and
  requested sizes stay unchanged and no ownership change happens; then, in a session the test makes
  and destroys, create with a command, an active attach that leads, typing, a gated send, a screen
  read, Ctrl+C, an upload Rex types the path of, close with undo and the undo. It prints counts only.
- `mux/tests/broski.rs`: real `/bin/sh` on real PTYs with a temp HOME — echo, `stty size` following the
  leader, a passive attach that never resizes, a terminal given no folder, a relative one or one that
  is gone starting in the home the hub was given, an exit reported once after its output, SIGKILL after
  an ignored SIGTERM, the 20-terminal cap, a late viewer's replay of a scrolled ring that its RESET
  counts exactly, and `sleep` typed into the shell reported in front with its own pid (the one `ps`
  names `sleep`), then the shell again once Ctrl+C ends it.
- `daemon/tests/mux.rs`: answers, events and CLOSEs on the control stream, an over-deep and an
  oversized request (past 64 KiB and past 1 MiB) each answered `invalid` once.
- `daemon/tests/terminals.rs`: a test phone over the real link, in phases — hello, subscribe, create with
  its event, an active attach that types; RESIZE with SIZE_CONTROL and a passive attach that never
  sizes; `mux.send` refused then sent, and Ctrl+C; the status line; a fresh session releasing the
  channels while the terminal runs on, a RESET whose count is exactly the replay that follows (a DA1
  query printed earlier inside it), and close with CLOSE. And a flood whose neighbour's echo stays
  prompt while the phone, acknowledging nothing, receives no more than the gate allows.
- `daemon/tests/mux_changes.rs`: a test phone over the real link and the real daemon, with a scripted
  provider holding its closes and screen reads back while the link starts over: a close asked just
  before a fresh session closes the terminal anyway (the hub removes it) and the new session receives
  no answer for it, even under the same id (fails without `Operations`: the close is dropped); a read
  asked the same way is dropped at the provider and answered nowhere; 40 closes held in one session and
  24 in the next fill the device's 64, so the rest and every request of three more fresh sessions are
  `capacity` until the closes end; the daemon's shutdown ends a change its session left.
- `daemon/tests/fusion.rs` and `fusion_pushes.rs`: a scripted provider in the real daemon, a scripted
  bridge on its feed and a phone over the real link — a terminal linked to the session the bridge names for the process group of
  a real job in front (asked about the launcher's group when the provider names the program it
  started), the link kept through a provider's snapshot and dropped at once when another pid is in
  front, kept when the bridge cannot tell and ended by a definite none; asks, a second ask and a finish
  pushed once each through the real relay to a local APNs with the episode as the collapse key and the
  sealed `terminal`; no push for the statuses terminals arrive in, nor after a daemon restart on the
  same home for the ask already pushed or the finish before it; a provider that loses sight of a
  terminal and lists it again pushing only the finish that began meanwhile, and one switched off and on
  pushing nothing for what it lists; a linked terminal kept quiet while and just after the bridge
  reports its session `observed`, and pushing past that memory or for a session listed only from the
  catalog.
- `mux/src/clipboard/osc52_tests.rs`: copies ended by BEL and by ST taken out and offered, a copy cut at
  every byte across two reads found with nothing else held, a query dropped, oversized and broken copies
  taken out unoffered, CAN abandoning a copy and an ESC ending one. `mux/src/uploads/`: names reduced
  (`../x`, `a;b $(…)`, `résumé 🙂.pdf`, `..`, a hidden name, a long one) and the sweep of a day's files.
- `mux/tests/clipboard.rs`: a copy reaching only the subscription attached to its terminal (too large,
  empty and unknown copies dropped); 1,000 copies of 32 KiB at once offered as the first and the newest
  alone, the subscription never lagging (fails, lagged, without `hub/copies.rs`); a Broski terminal's
  printed OSC 52 offered and never in its stream or its ring's replay, its query dropped (fails with
  the scanner bypassed); Rex's `clipboard_written` with
  its text, a 32 KiB `selection_copied` read in pages, and one past the bound neither read nor offered.
- `mux/tests/uploads.rs`: a Broski terminal's files in the daemon's folder, named safely, `0600` in a
  `0700` folder, the 25 MiB cap and an unknown terminal refused, a dropped upload leaving nothing; a
  private tmux's pane the same, and its OSC 52 told and taken out of the stream (fails with the scanner
  bypassed). `herdr_calls.rs`: an upload in 1 MiB pieces at each offset, the 8 MiB cap, a dropped one
  given up with `put_abort`; `rex_calls.rs`: an upload streamed and half-closed, a dropped one kept by
  nothing.
- `daemon/tests/transfers.rs`: a test phone over the real link and the real daemon — an upload in
  `UPLOAD_DATA` frames, one at a time (a new begin replacing the old), abort mid-way, bytes past the
  size and a size past the cap refused, no part left, an upload's number below the next channel's, and
  `cat` of the quoted path in the terminal; one copy reaching the attached phone and not a second phone
  attached to nothing (fails with the pump's filter removed), then both once it attaches;
  `mux.clipboard_set` to a pasteboard the test gives, past 32 KiB and empty text refused, and
  `unsupported` with none; a handoff the scripted feed refuses `busy` or names no session of, and one
  it answers opened in a Broski terminal in its folder running its command.
- `client/tests/terminal_transfers.rs`: 3 MB uploaded through the client and the real daemon into a
  Broski terminal's folder (paced frames, `finish` only once every frame is in the link: without that
  wait it failed with 2,752,512 of 3,000,000 bytes), its quoted path read back by `cat`; a program's OSC
  52 reaching the attached view as `Clipboard` and never as bytes.
- `mux/tests/tmux.rs`, `tmux_send.rs`, `tmux_size.rs` and `tmux_previews.rs`: a real tmux server on
  a private socket (`-f /dev/null`, `/bin/sh`, a temp HOME, killed with the test), never the
  person's own, found by a `TmuxDiscovery` on its socket. What it lists (sessions, windows, panes
  with title, size and foreground) and the provider leaving with its server; a passive attach that
  never resizes, whose RESET counts its paint exactly, and that receives bytes 0x01 to 0x1f, a
  backslash and a character split across two writes as the program wrote them; `mux.send` on both
  routes, a paste tmux refuses pressing no Enter on either route with the control client answering
  on in order, `human_typing` after a phone keystroke, `require_idle` refused, a screen read, Ctrl+C
  stopping `sleep`; panes opened in the `broski` session and in a group, in a folder, and closed
  with CLOSE `closed`, the last one too; the control client ending with its last channel; a pane
  printing with nothing attached getting a fresh preview (none without `Printed`). With another
  client sizing the window as the Mac's terminal would: a claim taking the window, the Mac taking it
  back, typing taking it again, giving it back; an active attach leading at once but never resizing
  a window the Mac does not show. A phone that reads nothing is repainted with less than 2 MiB held
  of 6.8 MB printed, and a daemon whose runtime is stalled while a pane the Mac's terminal also
  reads prints 51 MB keeps the tmux server under 50 MiB and repaints after. Each of these fails with
  its guard removed: `pause-after` (68 to 73 MB), the channel's backlog bound (7.2 MB held), the
  claim's `switch-client` (the claim never wins), the closing set (`provider_gone` for a pane closed
  on purpose).
- `daemon/tests/tmux.rs`: a test phone over the real link and the real daemon on a private tmux
  server: listed after a rescan, a passive attach with its paint, `mux.send` and `mux.read`, typing
  that takes the size (SIZE_CONTROL inline, `stty size` and the window agree), the provider in the
  status, and close with CLOSE `closed`.

## 10. Clipboard, uploads and handoff

Plan §7.3. What the phone may offer is in `mux.hello`'s `features` and each provider's caps (`clipboard`,
`native_upload`).

- **OSC 52** (`mux/src/clipboard/osc52.rs`): one scanner per stream takes every
  `ESC ] 52 ; <selections> ; <data> (BEL | ESC \)` out of the output before anything keeps it, a copy or a
  query alike. A copy of at most `MAX_CLIPBOARD_BYTES` (32 KiB) of valid UTF-8 (base64 padded or not) is
  told as `ProviderEvent::Clipboard`; a longer or broken one is dropped; a query (`?`) is dropped
  unanswered, so no phone's emulator ever answers a Mac program with the phone's clipboard or writes the
  phone's pasteboard by itself. A sequence cut across reads is found: the bytes that could begin one (at
  most `ESC ] 5 2`) wait for the next read and are output after all when the output ends; CAN and SUB
  abandon a sequence, and an ESC that is not ST ends it and begins what follows. Broski terminals scan
  before the ring, tmux each pane before its channels, Rex its held stream (whose copies Rex tells with its
  own events instead, §5). herdr-core's attach never carries OSC 52 (§4).
- **Copies to the phone**: a `clipboard` event to each device session with a channel on the terminal
  (§1, §7); the phone core hands it to that terminal's views as `MuxTerminalUpdate::Clipboard`. The hub
  coalesces them per terminal (`hub/copies.rs`), whatever provider tells them: the first after a quiet
  250 ms is logged at once, and of those within 250 ms after it only the newest, when the window ends,
  so a program copying in a loop costs the log (1,024 events, 4 MiB) one entry per terminal per window
  and pushes no subscriber into a resync.
- **Text to the Mac** (`daemon/src/pasteboard.rs`): `mux.clipboard_set {text}` (1 byte to 32 KiB:
  empty text would clear the pasteboard) writes the `Pasteboard` `RunOptions` gives: `Pbcopy` for the
  person's daemon (`/usr/bin/pbcopy`, the text on stdin, `LANG=en_US.UTF-8` its whole environment, killed after 2 s; the daemon is a LaunchAgent in the person's
  GUI session, which gives `pbcopy` their pasteboard), `None` for every test daemon, which answers
  `unsupported`. Nothing reads the Mac's pasteboard.
- **Uploads**: `mux.upload_begin {terminal, name, size}` (`size` at most `MAX_UPLOAD_BYTES`, 25 MiB)
  reserves a number from the channels' count and opens the file through `MuxHub::upload`: at the
  provider for `native_upload` (herdr-core's chunked put, §4; Rex's bytes stream, §5), else in the
  daemon's folder (`mux/src/uploads/files.rs`: `<uuid v4>-<name>`, the name its last component with every
  character outside `[A-Za-z0-9._-]` as `_`, no leading dot, at most 100 characters; created `O_EXCL`
  `0600` as `.part` in a folder set `0700`, renamed once whole; a dropped upload's part removed; every
  file older than a day removed hourly). The bytes arrive as `UPLOAD_DATA` frames, counted by the pump: one
  past the size fails the upload, and the writer task keeps no more than that waiting.
  `mux.upload_finish` answers `{path, pasted}` once the last byte landed (`invalid` when fewer came than
  the size); `pasted` is Rex's typing of the path. A new begin, `mux.upload_abort`, a fresh link session
  or the session's end gives up an upload not yet finished, and nothing of it stays; one whose
  `mux.upload_finish` came lands whatever becomes of the session (§7).
- **Handoff** (`daemon/src/session/mux/handoff.rs`): `mux.handoff {session: {backend, session_id},
  provider?}` asks the bridge `link_handoff` on the feed (10 s;
  [bridge-feed.md](connectivity-v2/bridge-feed.md#handoff)), which lets the session go only when it has no
  work in flight (core README §27) and answers `{cwd, argv}`; the daemon opens that with
  `MuxHub::create` in the provider named, else the preferred one, and answers `{terminal}`. The bridge's
  `busy`, `not_found`, `unsupported` and `failed` reach the phone as `agent_busy`, `not_found`,
  `unsupported` and `provider_offline`; no answer is `provider_offline`.
