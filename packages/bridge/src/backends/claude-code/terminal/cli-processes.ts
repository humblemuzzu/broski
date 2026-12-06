/**
 * The CLI's own register of the `claude` processes that run (D28). Each writes `<configRoot>/sessions/<pid>.json`
 * while it runs and removes it at exit (CLI 2.1.336: `pid`, `sessionId`, `procStart`, `kind`, `entrypoint`, `status`
 * of `busy | shell | idle | waiting`, and more): a terminal REPL (`cli`), an IDE or desktop app, `claude -p`
 * (`sdk-cli`) and any SDK app (`sdk-ts`), so every process that writes a session holds it here. A live entry is
 * another writer of its session, unless the session is one this bridge hosts or the process is a CLI this bridge's
 * holders run (whose entry names the session it went on as after `/clear` before the host hears of it), and its status
 * is the session's in the list.
 */

import { type FSWatcher, watch } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { pidExists, processStart } from "../../../adapter-kit/process-identity";
import type { SessionId, SessionStatus } from "../../../contract";
import type { LiveRow } from "../ports/store";
import type { Hosted } from "../ports/terminal";
import type { Clock } from "../ports/time";

/** A dropped file is caught by the watch; a killed process, which leaves its file, by this sweep. */
const SWEEP_MS = 5_000;
const SETTLE_MS = 200;
const MAX_RECORDS = 1_000;
/** An entry is under a kilobyte; one past this is not the CLI's. */
const MAX_RECORD_BYTES = 64 * 1024;
const RECORD_FILE = /^\d+\.json$/;

const Entry = z.object({
	pid: z.int().positive(),
	sessionId: z.string().min(1).max(256),
	entrypoint: z.string().max(256).optional(),
	status: z.string().max(64).optional(),
	procStart: z.string().max(64).optional(),
});
type Entry = z.infer<typeof Entry>;

/** `shell` is idle with a shell of the person's still running. */
const STATUS = new Map<string, SessionStatus>([
	["busy", "running"],
	["waiting", "waiting_for_user"],
	["idle", "idle"],
	["shell", "idle"],
]);
const URGENCY: readonly (SessionStatus | undefined)[] = [undefined, "unknown", "idle", "running", "waiting_for_user"];

export interface CliProcess {
	readonly pid: number;
	readonly status: SessionStatus | undefined;
	/** A person sits at it and can answer its asks: not `claude -p` or an SDK app (`entrypoint` `sdk-*`). */
	readonly attended: boolean;
}

export type ProcessTransition = "entered" | "updated" | "exited";

/** How a process's start reads to `ps -o lstart=` in UTC, as the CLI wrote it into `procStart`; undefined when unknown. */
export type StartOf = (pid: number) => Promise<string | undefined>;

/** The file's text, or undefined when it is longer than an entry can be. */
async function readBounded(path: string): Promise<string | undefined> {
	const handle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return bytesRead > MAX_RECORD_BYTES ? undefined : buffer.toString("utf8", 0, bytesRead);
	} finally {
		await handle.close();
	}
}

function processOf(record: Entry): CliProcess {
	return {
		pid: record.pid,
		status: record.status === undefined ? undefined : STATUS.get(record.status),
		attended: record.entrypoint?.startsWith("sdk-") !== true,
	};
}

/** Two processes on one session: the more urgent status shows, and a person at either can answer. */
function either(one: CliProcess, other: CliProcess): CliProcess {
	const urgent = URGENCY.indexOf(one.status) > URGENCY.indexOf(other.status) ? one : other;
	return { ...urgent, attended: one.attended || other.attended };
}

/** What one read of the register found: the sessions other processes hold, and the session each live process runs. */
interface Register {
	readonly held: Map<SessionId, CliProcess>;
	readonly sessions: Map<number, SessionId>;
}

export class CliProcesses {
	private held = new Map<SessionId, CliProcess>();
	private sessions = new Map<number, SessionId>();
	/** `pid:procStart` → whether that process is the one running now, so `ps` runs once per process. */
	private verified = new Map<string, boolean>();
	private watcher: FSWatcher | undefined;
	private cancelSweep: (() => void) | undefined;
	private cancelSettle: (() => void) | undefined;
	private scans = 0;
	private applied = 0;
	private stopped = true;

	/** `hosted`: the sessions and the processes that are this bridge's own and never another writer. */
	constructor(
		private readonly dir: string,
		private readonly clock: Clock,
		private readonly hosted: Hosted,
		private readonly changed: (sessionId: SessionId, transition: ProcessTransition) => void,
		private readonly startOf: StartOf = processStart,
	) {}

	/** The live process of another writer that holds `sessionId`, read afresh. */
	async holder(sessionId: SessionId): Promise<CliProcess | undefined> {
		await this.scan();
		return this.held.get(sessionId);
	}

	/**
	 * The session the live `claude` process `pid` runs, as the register last read (its watch, and the sweep for a process
	 * killed before it could remove its entry); a hosted session counts, a holder's own process does not.
	 */
	session(pid: number): SessionId | undefined {
		return this.sessions.get(pid);
	}

	/** What the list shows of `sessionId` while another process holds it, as last read; a session hosted since is not. */
	row(sessionId: SessionId): LiveRow | undefined {
		const status = this.hosted.session(sessionId) ? undefined : this.held.get(sessionId)?.status;
		return status === undefined ? undefined : { status };
	}

	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		void this.sweep();
	}

	dispose(): void {
		this.stopped = true;
		this.watcher?.close();
		this.watcher = undefined;
		this.cancelSweep?.();
		this.cancelSettle?.();
		this.held = new Map();
		this.sessions = new Map();
		this.verified.clear();
	}

	private async sweep(): Promise<void> {
		await this.scan();
		if (!this.stopped) this.cancelSweep = this.clock.after(SWEEP_MS, () => void this.sweep());
	}

	private watchDir(): void {
		if (this.watcher || this.stopped) return;
		try {
			const watcher = watch(this.dir, { persistent: false }, () => this.settle());
			watcher.on("error", () => {
				watcher.close();
				if (this.watcher === watcher) this.watcher = undefined;
			});
			this.watcher = watcher;
		} catch {
			// No register yet: the sweep tries again.
		}
	}

	/** A burst of writes is read once. */
	private settle(): void {
		if (this.stopped || this.cancelSettle) return;
		this.cancelSettle = this.clock.after(SETTLE_MS, () => {
			this.cancelSettle = undefined;
			if (!this.stopped) void this.scan();
		});
	}

	private async scan(): Promise<void> {
		this.watchDir();
		const scan = ++this.scans;
		const { held, sessions } = await this.read();
		if (scan < this.applied) return;
		this.applied = scan;
		const before = this.held;
		this.held = held;
		this.sessions = sessions;
		if (this.stopped) return;
		for (const sessionId of new Set([...before.keys(), ...held.keys()])) {
			const was = before.get(sessionId);
			const now = held.get(sessionId);
			if (was === undefined && now !== undefined) this.changed(sessionId, "entered");
			else if (was !== undefined && now === undefined) this.changed(sessionId, "exited");
			else if (was?.status !== now?.status) this.changed(sessionId, "updated");
		}
	}

	private async read(): Promise<Register> {
		let names: string[];
		try {
			names = (await readdir(this.dir)).filter((name) => RECORD_FILE.test(name)).slice(0, MAX_RECORDS);
		} catch {
			return { held: new Map(), sessions: new Map() };
		}
		const records = await Promise.all(names.map((name) => this.record(name)));
		const seen = new Set<string>();
		const held = new Map<SessionId, CliProcess>();
		const sessions = new Map<number, SessionId>();
		for (const record of records) {
			if (record === undefined || this.hosted.process(record.pid)) continue;
			const key = `${record.pid}:${record.procStart ?? ""}`;
			seen.add(key);
			if (!(await this.alive(record, key))) continue;
			sessions.set(record.pid, record.sessionId);
			if (this.hosted.session(record.sessionId)) continue;
			const found = processOf(record);
			const other = held.get(record.sessionId);
			held.set(record.sessionId, other === undefined ? found : either(found, other));
		}
		for (const key of [...this.verified.keys()]) if (!seen.has(key)) this.verified.delete(key);
		return { held, sessions };
	}

	private async record(name: string): Promise<Entry | undefined> {
		try {
			const text = await readBounded(join(this.dir, name));
			if (text === undefined) return undefined;
			const parsed = Entry.safeParse(JSON.parse(text));
			return parsed.success && `${parsed.data.pid}.json` === name ? parsed.data : undefined;
		} catch {
			return undefined;
		}
	}

	/** The pid lives and, when the CLI noted its start, is still that process and not a later one given its number. */
	private async alive(record: Entry, key: string): Promise<boolean> {
		if (!pidExists(record.pid)) return false;
		if (record.procStart === undefined) return true;
		const known = this.verified.get(key);
		if (known !== undefined) return known;
		const start = await this.startOf(record.pid);
		if (start === undefined) return true;
		this.verified.set(key, start === record.procStart);
		return start === record.procStart;
	}
}
