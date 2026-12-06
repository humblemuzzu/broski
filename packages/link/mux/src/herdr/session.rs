//! The provider's life: dial the socket, `hello` into framed mode, check what the core speaks, one
//! `events.subscribe` for every terminal and document, `doc.get` for the app's layout, then each
//! change reported until the connection ends; then again, 250 ms after a loss and backing off to
//! 5 s while the core stays away (`hc update` keeps every terminal alive in its holders).

use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use broski_mux_proto::{ProviderCaps, ProviderState};
use serde_json::{json, Value};
use tokio::io::BufReader;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::UnixStream;
use tokio::sync::mpsc;
use tracing::debug;

use super::conn::{Conn, Route, CALL_DEADLINE};
use super::events::{Effect, Lines};
use super::layout::{Layout, DOCUMENT};
use super::publish::Published;
use super::wire::{self, CREDIT};
use super::{Live, Shared};
use crate::connector::ProviderEvent;
use crate::hub::ProviderSink;
use crate::report::{Printed, Reporter};
use crate::socket::check_owned;

const FIRST_RETRY: Duration = Duration::from_millis(250);
const LAST_RETRY: Duration = Duration::from_secs(5);
/// A core that does not answer `hello` this fast is not one to wait for.
const HELLO_DEADLINE: Duration = Duration::from_millis(500);
/// Credit the event stream gets on top of its window at once, as the Herdr app grants it: a
/// stream left at its window stalls without a word once a burst passes it.
const EVENT_CREDIT: u32 = 1 << 20;

/// Why a connection ended, as the provider's state says it.
struct Down {
    state: ProviderState,
    detail: String,
}

impl Down {
    fn error(detail: impl Into<String>) -> Down {
        Down {
            state: ProviderState::Error,
            detail: detail.into(),
        }
    }

    fn not_running(detail: impl Into<String>) -> Down {
        Down {
            state: ProviderState::NotRunning,
            detail: detail.into(),
        }
    }
}

/// Runs until aborted.
pub(super) async fn run(shared: Arc<Shared>, socket: &Path, sink: ProviderSink) {
    let printed = Printed::new(Reporter::from(sink.clone()));
    let mut retry = FIRST_RETRY;
    loop {
        let (down, was_up) = match serve(&shared, socket, &sink, &printed).await {
            Ok(down) => (down, true),
            Err(down) => (down, false),
        };
        shared.disconnect();
        sink.emit(ProviderEvent::State {
            state: down.state,
            detail: Some(down.detail),
            caps: ProviderCaps::default(),
        });
        Published::clear(&sink);
        if was_up {
            retry = FIRST_RETRY;
        }
        tokio::time::sleep(retry).await;
        retry = (retry * 2).min(LAST_RETRY);
    }
}

/// `Err` when it never got as far as reporting the provider connected.
async fn serve(
    shared: &Shared,
    socket: &Path,
    sink: &ProviderSink,
    printed: &Printed,
) -> Result<Down, Down> {
    let (reader, writer, hello) = dial(socket).await?;
    let caps = wire::check(&hello).map_err(Down::error)?;
    let conn = Conn::start(reader, writer, printed.clone());
    let _connected = Connected(Arc::clone(&conn));
    let (lines, mut events) = mpsc::unbounded_channel();
    let route = Some(Route::Events(lines));
    let subscribed = conn
        .ask("events.subscribe", json!({}), route)
        .answer(CALL_DEADLINE)
        .await
        .map_err(|error| Down::not_running(error.reply().message))?;
    let channel = subscribed["channel"]
        .as_u64()
        .and_then(|channel| u32::try_from(channel).ok())
        .ok_or_else(|| Down::error("herdr-core gave events no channel"))?;
    conn.send(channel, CREDIT, &EVENT_CREDIT.to_le_bytes());
    let seq = subscribed["seq"].as_u64().unwrap_or_default();
    shared.known().replace(seq, &subscribed["terminals"]);
    if let Some(layout) = read_layout(&conn).await {
        shared.known().layout = layout;
    }
    shared.connect(Live {
        conn: Arc::clone(&conn),
        caps,
    });
    sink.emit(ProviderEvent::State {
        state: ProviderState::Connected,
        detail: None,
        caps,
    });
    let mut published = Published::default();
    published.publish(&shared.known(), sink);
    Ok(follow(shared, &conn, channel, &mut events, &mut published, sink).await)
}

/// Applies the event stream until it ends, publishing once per batch of what arrived together.
async fn follow(
    shared: &Shared,
    conn: &Arc<Conn>,
    channel: u32,
    events: &mut mpsc::UnboundedReceiver<Vec<u8>>,
    published: &mut Published,
    sink: &ProviderSink,
) -> Down {
    let mut lines = Lines::default();
    while let Some(bytes) = events.recv().await {
        let mut read_layout_again = false;
        let mut next = Some(bytes);
        while let Some(bytes) = next {
            let Ok(batch) = lines.push(&bytes) else {
                return Down::error("herdr-core sent an event past its bound");
            };
            let read = u32::try_from(bytes.len()).expect("a frame is 16 MiB at most");
            conn.send(channel, CREDIT, &read.to_le_bytes());
            read_layout_again |= apply(shared, conn, &batch);
            next = events.try_recv().ok();
        }
        if read_layout_again {
            if let Some(layout) = read_layout(conn).await {
                shared.known().layout = layout;
            }
        }
        published.publish(&shared.known(), sink);
    }
    Down::not_running("herdr-core went away")
}

/// True when the app's layout must be read again.
fn apply(shared: &Shared, conn: &Conn, lines: &[Vec<u8>]) -> bool {
    let mut read_layout_again = false;
    for line in lines {
        match shared.known().apply(line) {
            Some(Effect::ReadLayout) => read_layout_again = true,
            Some(Effect::Resized {
                terminal,
                cols,
                rows,
            }) => {
                for stream in conn.streams_of(&terminal) {
                    stream.host_resized(cols, rows);
                }
            }
            None => {}
        }
    }
    read_layout_again
}

/// The app's layout (empty when the app never wrote one); `None` when it could not be read, which
/// keeps the layout last read.
async fn read_layout(conn: &Arc<Conn>) -> Option<Layout> {
    match conn.call("doc.get", json!({"name": DOCUMENT})).await {
        Ok(document) => Some(Layout::parse(&document["value"])),
        Err(error) => {
            debug!(?error, "the Herdr app's layout could not be read");
            None
        }
    }
}

async fn dial(socket: &Path) -> Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf, Value), Down> {
    check_owned(socket).map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => Down::not_running("herdr-core is not running"),
        _ => Down::error(format!("its socket was refused: {error}")),
    })?;
    let hello = async {
        let (read, mut writer) = UnixStream::connect(socket).await?.into_split();
        let mut reader = BufReader::new(read);
        let hello = wire::hello(&mut reader, &mut writer).await?;
        io::Result::Ok((reader, writer, hello))
    };
    match tokio::time::timeout(HELLO_DEADLINE, hello).await {
        Ok(Ok(dialed)) => Ok(dialed),
        Ok(Err(error))
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Err(Down::not_running("herdr-core is not running"))
        }
        Ok(Err(error)) => Err(Down::error(format!("hello failed: {error}"))),
        Err(_) => Err(Down::error(format!(
            "herdr-core did not answer hello in {} ms",
            HELLO_DEADLINE.as_millis()
        ))),
    }
}

/// Ends a connection with the task that serves it, however that task ends, aborted included.
struct Connected(Arc<Conn>);

impl Drop for Connected {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}
