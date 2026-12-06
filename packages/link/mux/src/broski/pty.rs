//! A pseudo-terminal and the process on it. The child becomes a session leader with the terminal
//! as its controlling tty; the master stays here, non-blocking and closed on exec, so no other
//! child keeps the pair open.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::process::Stdio;

use broski_mux_proto::limits::MAX_GRID;
use broski_mux_proto::Resize;
use tokio::io::unix::AsyncFd;
use tokio::process::{Child, Command};

const WRITE_CHUNK: usize = 16 * 1024;
/// The dispositions a child must not inherit: the daemon's runtime catches or ignores some.
const RESET_SIGNALS: [libc::c_int; 7] = [
    libc::SIGCHLD,
    libc::SIGHUP,
    libc::SIGINT,
    libc::SIGQUIT,
    libc::SIGTERM,
    libc::SIGALRM,
    libc::SIGPIPE,
];

/// Columns and rows, and one cell's size in pixels (0 when the phone did not say).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Grid {
    pub cols: u16,
    pub rows: u16,
    pub cell_w: u16,
    pub cell_h: u16,
}

impl Grid {
    pub(super) fn new(size: Resize) -> Grid {
        Grid {
            cols: size.cols.clamp(1, MAX_GRID),
            rows: size.rows.clamp(1, MAX_GRID),
            cell_w: size.cell_w_px,
            cell_h: size.cell_h_px,
        }
    }

    fn winsize(self) -> libc::winsize {
        let pixels = |cells: u16, cell: u16| {
            u16::try_from(u32::from(cells) * u32::from(cell)).unwrap_or(u16::MAX)
        };
        libc::winsize {
            ws_row: self.rows,
            ws_col: self.cols,
            ws_xpixel: pixels(self.cols, self.cell_w),
            ws_ypixel: pixels(self.rows, self.cell_h),
        }
    }
}

pub(super) struct Pty {
    master: AsyncFd<OwnedFd>,
}

/// Starts `command` on a new terminal of `grid`.
pub(super) fn spawn(mut command: Command, grid: Grid) -> io::Result<(Pty, Child)> {
    let (master, slave) = open(grid)?;
    command
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    // SAFETY: `controlling_terminal` only makes async-signal-safe calls, as the forked child of a
    // multi-threaded process must.
    unsafe { command.pre_exec(controlling_terminal) };
    let child = command.spawn()?;
    // SAFETY: the OwnedFd keeps the master open, as the same descriptor, until the AsyncFd that
    // owns it is dropped.
    let master = unsafe { AsyncFd::register(master) }?;
    Ok((Pty { master }, child))
}

impl Pty {
    /// What the program wrote; 0 once the terminal is closed (EOF or EIO).
    pub(super) async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            let mut ready = self.master.readable().await?;
            match ready.try_io(|master| read(master.as_raw_fd(), buf)) {
                Ok(Err(error)) if error.kind() == io::ErrorKind::Interrupted => {}
                Ok(Err(error)) if error.raw_os_error() == Some(libc::EIO) => return Ok(0),
                Ok(result) => return result,
                Err(_would_block) => {}
            }
        }
    }

    /// Writes all of `bytes` in chunks, waiting whenever the terminal is full.
    pub(super) async fn write_all(&self, mut bytes: &[u8]) -> io::Result<()> {
        while !bytes.is_empty() {
            let chunk = &bytes[..bytes.len().min(WRITE_CHUNK)];
            let mut ready = self.master.writable().await?;
            match ready.try_io(|master| write(master.as_raw_fd(), chunk)) {
                Ok(Ok(written)) => bytes = &bytes[written..],
                Ok(Err(error)) if error.kind() == io::ErrorKind::Interrupted => {}
                Ok(Err(error)) => return Err(error),
                Err(_would_block) => {}
            }
        }
        Ok(())
    }

    pub(super) fn resize(&self, grid: Grid) -> io::Result<()> {
        let size = grid.winsize();
        // SAFETY: TIOCSWINSZ reads one winsize, which lives through the call.
        let code = unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size) };
        if code < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

fn open(grid: Grid) -> io::Result<(OwnedFd, OwnedFd)> {
    let (mut master, mut slave): (RawFd, RawFd) = (-1, -1);
    let mut size = grid.winsize();
    // SAFETY: openpty writes two descriptors through the pointers and reads the winsize; a null
    // name and termios are allowed.
    let code = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        )
    };
    if code != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openpty succeeded, so both are open descriptors nothing else owns.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    set_flags(&master, libc::F_GETFD, libc::F_SETFD, libc::FD_CLOEXEC)?;
    set_flags(&slave, libc::F_GETFD, libc::F_SETFD, libc::FD_CLOEXEC)?;
    set_flags(&master, libc::F_GETFL, libc::F_SETFL, libc::O_NONBLOCK)?;
    Ok((master, slave))
}

fn set_flags(
    fd: &OwnedFd,
    get: libc::c_int,
    set: libc::c_int,
    flag: libc::c_int,
) -> io::Result<()> {
    // SAFETY: fcntl on a descriptor this process owns, with integer arguments only.
    let code = unsafe {
        let flags = libc::fcntl(fd.as_raw_fd(), get);
        if flags < 0 {
            flags
        } else {
            libc::fcntl(fd.as_raw_fd(), set, flags | flag)
        }
    };
    if code < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Runs in the child between fork and exec, with the terminal already on fd 0, 1 and 2.
fn controlling_terminal() -> io::Result<()> {
    // SAFETY: setsid, ioctl, sigaction and sigprocmask are async-signal-safe and touch only the
    // child's own state; `action` and `mask` live through the calls.
    unsafe {
        if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
            return Err(io::Error::last_os_error());
        }
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = libc::SIG_DFL;
        for signal in RESET_SIGNALS {
            libc::sigaction(signal, &action, std::ptr::null_mut());
        }
        let mut mask: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut mask);
        libc::sigprocmask(libc::SIG_SETMASK, &mask, std::ptr::null_mut());
    }
    Ok(())
}

fn read(fd: RawFd, buf: &mut [u8]) -> io::Result<usize> {
    // SAFETY: `buf` is valid for `buf.len()` bytes of writing.
    let read = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
    usize::try_from(read).map_err(|_| io::Error::last_os_error())
}

fn write(fd: RawFd, bytes: &[u8]) -> io::Result<usize> {
    // SAFETY: `bytes` is valid for `bytes.len()` bytes of reading.
    let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
    usize::try_from(written).map_err(|_| io::Error::last_os_error())
}
