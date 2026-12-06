/**
 * Which process a pid is: its number, and its start as `ps -o lstart=` reads it in UTC, which a later process given the
 * same number does not share. Claude Code writes the same reading into its register entries (`procStart`). With it,
 * the process group the process is in, which a terminal names as the program in front.
 */

import { execFile } from "node:child_process";

const PS_TIMEOUT_MS = 1_000;
/** A line is under 64 bytes; `MAX_PIDS` of them fit. */
const MAX_LISTING_BYTES = 128 * 1024;
const MAX_PIDS = 1_000;
const LINE = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/;

export interface ProcessIdentity {
	/** Its process group's id. */
	readonly group: number;
	/** How its start reads to `ps -o lstart=` in UTC. */
	readonly start: string;
}

/** `processIdentities`, as a part that lists processes takes it. */
export type ListProcesses = (pids: readonly number[]) => Promise<ReadonlyMap<number, ProcessIdentity> | undefined>;

/**
 * Each of `pids` (at most `MAX_PIDS`) that is running, by pid, from one `ps`; undefined when `ps` could not say (it
 * failed or ran out of time), so a caller tells an unknown answer from processes that are gone.
 */
export function processIdentities(pids: readonly number[]): Promise<ReadonlyMap<number, ProcessIdentity> | undefined> {
	if (pids.length === 0) return Promise.resolve(new Map());
	const list = pids.slice(0, MAX_PIDS).join(",");
	const options = {
		timeout: PS_TIMEOUT_MS,
		maxBuffer: MAX_LISTING_BYTES,
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	};
	return new Promise((resolve) => {
		execFile("ps", ["-o", "pid=,pgid=,lstart=", "-p", list], options, (error, stdout) => {
			// `ps` exits 1 when a pid it was given is gone, with the others listed all the same.
			if (error && (error.killed || error.code !== 1)) resolve(undefined);
			else resolve(parseListing(stdout));
		});
	});
}

function parseListing(listing: string): Map<number, ProcessIdentity> {
	const found = new Map<number, ProcessIdentity>();
	for (const line of listing.split("\n")) {
		const [, pid, group, start] = LINE.exec(line) ?? [];
		if (pid !== undefined && group !== undefined && start !== undefined) {
			found.set(Number(pid), { group: Number(group), start });
		}
	}
	return found;
}

/** How the start of `pid` reads to `ps -o lstart=` in UTC; undefined when `ps` cannot say. */
export async function processStart(pid: number): Promise<string | undefined> {
	return (await processIdentities([pid]))?.get(pid)?.start;
}

/** Some process has the number `pid`, this user's or another's. */
export function pidExists(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** `pid` is still the process that started at `start`: false once it is gone or the number is another process's. */
export async function runsAsStarted(pid: number, start: string): Promise<boolean> {
	return pidExists(pid) && (await processStart(pid)) === start;
}

const EXIT_POLL_MS = 25;

/** Resolves true once no process has the number `pid`, false if one still does after `ms`. */
export async function exitedWithin(pid: number, ms: number): Promise<boolean> {
	const until = Date.now() + ms;
	while (pidExists(pid)) {
		if (Date.now() >= until) return false;
		await new Promise((resolve) => setTimeout(resolve, EXIT_POLL_MS));
	}
	return true;
}
