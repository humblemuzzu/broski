/**
 * A bridge the daemon runs ends with the daemon. The daemon starts it in a process group of its own, so no terminal's
 * foreground group holds it, and no signal to the daemon's group (launchd's, or a shell's) reaches it: a daemon that
 * stops tells it with SIGTERM, but one killed outright tells it nothing. Its parent then changes (to launchd), which
 * this notices within `PARENT_POLL_MS`.
 */

const PARENT_POLL_MS = 1_000;

/** Calls `gone` once the process that started this one has ended. */
export function watchParent(gone: () => void): void {
	const parent = process.ppid;
	const timer = setInterval(() => {
		if (process.ppid === parent) return;
		clearInterval(timer);
		gone();
	}, PARENT_POLL_MS);
	timer.unref();
}
