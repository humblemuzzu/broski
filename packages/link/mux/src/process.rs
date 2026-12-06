//! What runs in front on a terminal, read from the kernel: the terminal's foreground process group
//! and the name of its leader. Any process that has the terminal as its controlling tty (a pane's
//! first process, a Broski terminal's shell) names the group in front, and the group's id is its
//! leader's pid: the program the person runs, not the shell that started it.

/// The pid of the leader of the foreground group on the terminal `pid` has; `None` when `pid` is
/// gone or has no terminal.
pub(crate) fn foreground_pid(pid: u32) -> Option<u32> {
    bsd_info(pid)
        .map(|info| info.tpgid)
        .filter(|tpgid| *tpgid != 0)
}

/// The process group `pid` is in: the program in front of a terminal, whichever of its processes the
/// terminal's provider names (Broski terminals and tmux name the group's id itself, herdr-core and Rex
/// may name a member). A group outlives its leader, so a pid that is gone, which can still be in front
/// only as its group's id, is its own group.
pub fn process_group(pid: u32) -> u32 {
    bsd_info(pid).map_or(pid, |info| info.pgid)
}

/// The process's name as the kernel keeps it (its executable's, cut to 32 bytes).
pub(crate) fn name(pid: u32) -> Option<String> {
    bsd_info(pid)
        .map(|info| info.name)
        .filter(|name| !name.is_empty())
}

struct BsdInfo {
    tpgid: u32,
    pgid: u32,
    name: String,
}

#[cfg(target_os = "macos")]
fn bsd_info(pid: u32) -> Option<BsdInfo> {
    let pid = libc::c_int::try_from(pid).ok()?;
    // SAFETY: `proc_bsdinfo` is plain C data, for which all zeroes is a valid value.
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = libc::c_int::try_from(std::mem::size_of::<libc::proc_bsdinfo>()).ok()?;
    // SAFETY: the buffer is a `proc_bsdinfo` of exactly `size` bytes, which the call fills.
    let written = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            std::ptr::from_mut(&mut info).cast(),
            size,
        )
    };
    if written != size {
        return None;
    }
    let name = c_text(&info.pbi_name);
    Some(BsdInfo {
        tpgid: info.e_tpgid,
        pgid: info.pbi_pgid,
        name: if name.is_empty() {
            c_text(&info.pbi_comm)
        } else {
            name
        },
    })
}

#[cfg(target_os = "macos")]
fn c_text(chars: &[libc::c_char]) -> String {
    let bytes: Vec<u8> = chars
        .iter()
        .map(|c| c.to_ne_bytes()[0])
        .take_while(|byte| *byte != 0)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

#[cfg(not(target_os = "macos"))]
fn bsd_info(_pid: u32) -> Option<BsdInfo> {
    None
}
