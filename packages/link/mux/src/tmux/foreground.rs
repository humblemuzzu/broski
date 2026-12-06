//! The pid of what runs in front in a pane. tmux names the pane's foreground process group
//! (`pane_current_command`) but gives only the pid of the pane's first process; that process's
//! terminal foreground group is the one tmux names, and its leader's pid is the group's id.

/// `None` when the pane's first process is gone or has no terminal.
#[cfg(target_os = "macos")]
pub(super) fn foreground_pid(pane_pid: u32) -> Option<u32> {
    let pid = libc::c_int::try_from(pane_pid).ok()?;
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
    (written == size && info.e_tpgid != 0).then_some(info.e_tpgid)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn foreground_pid(_pane_pid: u32) -> Option<u32> {
    None
}
