use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{ReadHalf, WriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::{AbortHandle, JoinHandle};
use tokio::time::{sleep_until, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Mode {
    /// Every connection is piped to the daemon, after `delay`.
    Open { delay: Duration },
    /// Connections are accepted and wait, unanswered, until the mode changes.
    Held,
    /// The network is gone: connections are accepted and dropped at once.
    Cut,
}

/// A LAN path to the daemon the test controls: it can delay, hold, cut and drop connections, give
/// them a round trip, and counts every one the phone opened.
pub struct Forwarder {
    pub addr: SocketAddr,
    mode: watch::Sender<Mode>,
    /// Bumped by `stall`: a connection made before the bump stops moving bytes.
    stalls: watch::Sender<u64>,
    latency: watch::Sender<Duration>,
    accepted: Arc<AtomicUsize>,
    pipes: Arc<Mutex<Vec<AbortHandle>>>,
    task: JoinHandle<()>,
}

impl Forwarder {
    pub async fn start(upstream: SocketAddr) -> Forwarder {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind the forwarder");
        let addr = listener.local_addr().expect("forwarder addr");
        let (mode, modes) = watch::channel(Mode::Open {
            delay: Duration::ZERO,
        });
        let (stalls, stalled) = watch::channel(0);
        let (latency, latencies) = watch::channel(Duration::ZERO);
        let accepted = Arc::new(AtomicUsize::new(0));
        let pipes = Arc::new(Mutex::new(Vec::new()));
        let controls = Controls {
            modes,
            stalls: stalled,
            latency: latencies,
        };
        let task = tokio::spawn(accept(
            listener,
            upstream,
            controls,
            Arc::clone(&accepted),
            Arc::clone(&pipes),
        ));
        Forwarder {
            addr,
            mode,
            stalls,
            latency,
            accepted,
            pipes,
            task,
        }
    }

    /// The LAN route the phone dials.
    pub fn route(&self) -> String {
        self.addr.to_string()
    }

    pub fn accepted(&self) -> usize {
        self.accepted.load(Ordering::SeqCst)
    }

    pub fn delay(&self, delay: Duration) {
        self.mode.send_replace(Mode::Open { delay });
    }

    /// Connections made from now on carry every byte `one_way` late in each direction, as a path
    /// with a round trip of twice that does.
    pub fn latency(&self, one_way: Duration) {
        self.latency.send_replace(one_way);
    }

    pub fn hold(&self) {
        self.mode.send_replace(Mode::Held);
    }

    pub fn release(&self) {
        self.delay(Duration::ZERO);
    }

    /// Kills every live connection and refuses the next ones.
    pub fn cut(&self) {
        self.mode.send_replace(Mode::Cut);
        self.drop_connections();
    }

    /// Every live connection goes silent without closing, as one does when a cell handoff or a
    /// NAT drops it; new connections still pass.
    pub fn stall(&self) {
        self.stalls.send_modify(|stalls| *stalls += 1);
    }

    /// Kills every live connection, as a Wi-Fi drop does, and keeps accepting new ones.
    pub fn drop_connections(&self) {
        for pipe in self
            .pipes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .drain(..)
        {
            pipe.abort();
        }
    }

    pub fn stop(self) {
        self.drop_connections();
        self.task.abort();
    }
}

#[derive(Clone)]
struct Controls {
    modes: watch::Receiver<Mode>,
    stalls: watch::Receiver<u64>,
    latency: watch::Receiver<Duration>,
}

async fn accept(
    listener: TcpListener,
    upstream: SocketAddr,
    controls: Controls,
    accepted: Arc<AtomicUsize>,
    pipes: Arc<Mutex<Vec<AbortHandle>>>,
) {
    while let Ok((client, _)) = listener.accept().await {
        accepted.fetch_add(1, Ordering::SeqCst);
        let mut controls = controls.clone();
        controls.stalls.mark_unchanged();
        let pipe = tokio::spawn(pipe(client, upstream, controls));
        pipes
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(pipe.abort_handle());
    }
}

async fn pipe(mut client: TcpStream, upstream: SocketAddr, mut controls: Controls) {
    let Ok(mode) = controls
        .modes
        .wait_for(|mode| *mode != Mode::Held)
        .await
        .map(|mode| *mode)
    else {
        return;
    };
    let delay = match mode {
        Mode::Open { delay } => delay,
        Mode::Held | Mode::Cut => return,
    };
    tokio::time::sleep(delay).await;
    let Ok(mut server) = TcpStream::connect(upstream).await else {
        return;
    };
    let one_way = *controls.latency.borrow();
    let moving = async {
        if one_way.is_zero() {
            let _ = tokio::io::copy_bidirectional(&mut client, &mut server).await;
        } else {
            let (from_client, to_client) = client.split();
            let (from_server, to_server) = server.split();
            tokio::join!(
                late(from_client, to_server, one_way),
                late(from_server, to_client, one_way),
            );
        }
    };
    tokio::select! {
        _ = moving => {}
        _ = controls.stalls.changed() => {
            // Both sockets stay open and nothing crosses: no FIN, no RST, just silence.
            std::future::pending::<()>().await;
        }
    }
}

/// One direction of a connection with latency: each chunk is written `one_way` after it was read,
/// and reading never waits for writing, so the bytes in flight do not slow the sender down.
async fn late(mut from: ReadHalf<'_>, mut to: WriteHalf<'_>, one_way: Duration) {
    let (chunks, mut due) = mpsc::unbounded_channel();
    let read = async move {
        let mut buf = vec![0; 64 * 1024];
        while let Ok(len @ 1..) = from.read(&mut buf).await {
            if chunks
                .send((Instant::now() + one_way, buf[..len].to_vec()))
                .is_err()
            {
                return;
            }
        }
    };
    let write = async move {
        while let Some((at, chunk)) = due.recv().await {
            sleep_until(at).await;
            if to.write_all(&chunk).await.is_err() {
                return;
            }
        }
        let _ = to.shutdown().await;
    };
    tokio::join!(read, write);
}
