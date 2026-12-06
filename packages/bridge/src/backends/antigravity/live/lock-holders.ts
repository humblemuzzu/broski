/**
 * Which terminal `agy` has which conversation open: the processes that hold a presence lock (`lock.ts`), as `lsof`
 * lists the open files of the presence folder. One listing serves every question for `FRESH_MS`, and questions asked
 * while it runs wait for it, so the daemon asking about every terminal costs one `lsof`, not one per terminal.
 */

import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { isLockableId } from "./lock";

const LSOF = "/usr/sbin/lsof";
export const FRESH_MS = 2_000;
const LSOF_TIMEOUT_MS = 2_000;
const MAX_LISTING_BYTES = 256 * 1024;
const LOCK_FILE = /^(.+)\.lock$/;

interface Holder {
	readonly pid: number;
	readonly pgid: number;
	readonly sessionId: string;
}

export class PresenceHolders {
	private listing: { readonly at: number; readonly holders: Promise<readonly Holder[]> } | undefined;

	constructor(
		private readonly presenceDir: string,
		private readonly now: () => number,
	) {}

	/**
	 * The conversation whose lock the process `pid` holds, or one of its process group: a terminal names the leader of
	 * the group in front, and the process that opened the lock may be another member of it.
	 */
	async locate(pid: number): Promise<string | undefined> {
		const holders = await this.holders();
		return (holders.find((holder) => holder.pid === pid) ?? holders.find((holder) => holder.pgid === pid))?.sessionId;
	}

	private holders(): Promise<readonly Holder[]> {
		const at = this.now();
		if (this.listing === undefined || at - this.listing.at >= FRESH_MS) {
			this.listing = { at, holders: listHolders(this.presenceDir) };
		}
		return this.listing.holders;
	}
}

/** Every process with a lock file of the folder open; none when the folder does not exist or `lsof` fails. */
function listHolders(presenceDir: string): Promise<readonly Holder[]> {
	let folder: string;
	try {
		folder = realpathSync(presenceDir);
	} catch {
		return Promise.resolve([]);
	}
	return new Promise((resolve) => {
		const options = { timeout: LSOF_TIMEOUT_MS, maxBuffer: MAX_LISTING_BYTES };
		// `lsof` exits 1 whenever any of what it was asked about has nothing open, with the rest listed all the same.
		execFile(LSOF, ["-Fpgn", "+d", folder], options, (_error, stdout) => resolve(parseListing(stdout, folder)));
	});
}

/** `lsof -F pgn`: a `p<pid>` line, a `g<pgid>` line, then an `f<fd>` and `n<path>` pair for each file it has open. */
function parseListing(listing: string, folder: string): Holder[] {
	const holders: Holder[] = [];
	let pid = 0;
	let pgid = 0;
	for (const line of listing.split("\n")) {
		const value = line.slice(1);
		if (line.startsWith("p")) pid = Number(value);
		else if (line.startsWith("g")) pgid = Number(value);
		else if (line.startsWith("n") && dirname(value) === folder) {
			const sessionId = LOCK_FILE.exec(basename(value))?.[1];
			if (sessionId !== undefined && isLockableId(sessionId) && pid > 0) holders.push({ pid, pgid, sessionId });
		}
	}
	return holders;
}
