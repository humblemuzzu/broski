/**
 * Which terminal `agy` has which conversation open: the processes that hold a presence lock (`lock.ts`), as `lsof`
 * lists the open files of the presence folder. One listing serves every question for `FRESH_MS`, and questions asked
 * while it runs wait for it, so the daemon asking about every terminal costs one `lsof`, not one per terminal. A
 * listing that failed serves only the questions that waited for it.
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

/** The holders, or undefined when `lsof` could not say. */
export type Listing = readonly Holder[] | undefined;

export class PresenceHolders {
	private listing: { readonly at: number; readonly holders: Promise<Listing> } | undefined;

	constructor(
		private readonly presenceDir: string,
		private readonly now: () => number,
		private readonly list: (presenceDir: string) => Promise<Listing> = listHolders,
	) {}

	/**
	 * The conversation whose lock a process of the group `group` holds (the process that opened the lock may be any
	 * member of the group in front), never this bridge, which holds the lock of every session it hosts; `"unknown"`
	 * when `lsof` could not say.
	 */
	async locate(group: number): Promise<string | "unknown" | undefined> {
		const holders = await this.holders();
		if (holders === undefined) return "unknown";
		return holders.find((holder) => holder.pgid === group && holder.pid !== process.pid)?.sessionId;
	}

	private holders(): Promise<Listing> {
		const at = this.now();
		if (this.listing === undefined || at - this.listing.at >= FRESH_MS) {
			const holders = this.list(this.presenceDir);
			const listing = { at, holders };
			this.listing = listing;
			void holders.then((read) => {
				if (read === undefined && this.listing === listing) this.listing = undefined;
			});
		}
		return this.listing.holders;
	}
}

/** Every process with a lock file of the folder open; none when the folder does not exist. */
function listHolders(presenceDir: string): Promise<Listing> {
	let folder: string;
	try {
		folder = realpathSync(presenceDir);
	} catch {
		return Promise.resolve([]);
	}
	return new Promise((resolve) => {
		const options = { timeout: LSOF_TIMEOUT_MS, maxBuffer: MAX_LISTING_BYTES };
		execFile(LSOF, ["-Fpgn", "+d", folder], options, (error, stdout) => {
			// `lsof` exits 1 whenever any of what it was asked about has nothing open, with the rest listed all the same.
			if (error && (error.killed || error.code !== 1)) resolve(undefined);
			else resolve(parseListing(stdout, folder));
		});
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
