/**
 * The holder of one hosted session's agent process: a process of its own session, started by a bridge and outliving
 * it, that keeps the agent's stdin open, reads its stdout without pause and passes both through to whichever bridge is
 * attached on its socket, one at a time, the newest winning. A bridge that attaches is first given what it missed (the
 * backend's replay log). It ends with its agent: asked to (`stop`), by the agent itself, when it has been unattached for
 * too long (`orphan-policy.ts`), or when its directory is gone. What the agent is, and what its records mean, is the
 * backend's (`HolderPlug`); the rest is the same for every backend.
 */

import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import type { Clock } from "../clock";
import { type JsonlItem, JsonlSplitter } from "../jsonl";
import { processStart } from "../process-identity";
import type { ChildExit, RecordSink } from "../stdio-child";
import { BACKLOG_LIMITS, type BacklogLimits, BacklogWatch } from "./backlog";
import { type HeldState, ORPHAN_LIMITS, type OrphanLimits, orphanDeadline } from "./orphan-policy";
import { controlLine, controlOf, type ExitFrame, type HolderSignal, metaOf, socketOf } from "./protocol";

export type HolderClock = Clock;

export const HOLDER_CLOCK: HolderClock = {
	now: () => performance.now(),
	after: (ms, fire) => {
		const timer = setTimeout(fire, ms);
		return () => clearTimeout(timer);
	},
};

/** The agent process, as the kit's `StdioChild` is. */
export interface HeldChild {
	readonly pid: number | undefined;
	readonly exited: Promise<ChildExit>;
	write(record: string): void;
	stop(afterEofMs?: number): Promise<unknown>;
	endInput(): void;
	signal(signal: HolderSignal): void;
	stderrTail(): string;
}

/** What the agent said since the session was last at rest, kept for the next bridge. */
export interface HolderLog {
	/** One line the agent wrote. */
	take(text: string): void;
	/** One whole line a bridge sent the agent. */
	sent(text: string): void;
	replay(): { readonly lines: readonly string[]; readonly truncated: boolean; readonly runStartedAt?: number };
	state(): HeldState;
}

/** One backend's agent under the holder. */
export interface HolderPlug {
	readonly version: number;
	readonly log: HolderLog;
	/** The session the agent holds now. */
	sessionId(): string;
	start(records: RecordSink): HeldChild;
	/** What `hello` carries beside the holder's own fields. */
	hello(child: HeldChild | undefined): Readonly<Record<string, unknown>>;
	/** What `holder.json` carries beside `holderVersion`, the holder's `pid`, `sessionId` and the agent's start. */
	meta(child: HeldChild | undefined): Readonly<Record<string, unknown>>;
	/** What of `meta` may change while the agent runs: `holder.json` is written again whenever it does. */
	metaKey(): string;
	/** Before the holder's own stop: whatever no bridge can answer any more. */
	stopping(child: HeldChild): void;
	/**
	 * How long the agent may take after stdin's end when the holder stops it unasked, which nobody waits on; the
	 * ladder's own first step when undefined. A stop a bridge asks for keeps the ladder, since the bridge waits on it.
	 */
	readonly unaskedStopAfterEofMs?: number;
	/** Whether a bridge is told of an oversized record, which is dropped either way. */
	tellsOversized(item: Extract<JsonlItem, { kind: "oversized" }>): boolean;
}

export interface HolderOptions {
	readonly dir: string;
	readonly plug: HolderPlug;
	readonly clock?: HolderClock;
	readonly limits?: OrphanLimits;
	/** How long an agent that ended before any bridge attached waits for one to hear why. */
	readonly lingerMs?: number;
	/** How often the holder looks for its own directory. */
	readonly watchMs?: number;
	/** When a bridge that has fallen behind is dropped (`backlog.ts`). */
	readonly backlog?: BacklogLimits;
}

export class Holder {
	private readonly clock: HolderClock;
	private readonly limits: OrphanLimits;
	private readonly plug: HolderPlug;
	private readonly server: Server;
	private readonly finished = Promise.withResolvers<void>();
	private child: HeldChild | undefined;
	private client: Socket | undefined;
	private backlog: BacklogWatch | undefined;
	private everAttached = false;
	private exit: ExitFrame | undefined;
	private orphanedAt: number;
	private idleSince: number;
	private wasRunning = false;
	private deadline: number | undefined;
	private cancelOrphan: (() => void) | undefined;
	private watch: ReturnType<typeof setInterval> | undefined;
	private metaKey: string | undefined;
	/** How `ps` reads the agent's start (`process-identity.ts`), so a later bridge knows the agent by more than its pid. */
	private agentStart: string | undefined;
	private stopping = false;
	private ending = false;

	constructor(private readonly options: HolderOptions) {
		this.clock = options.clock ?? HOLDER_CLOCK;
		this.limits = options.limits ?? ORPHAN_LIMITS;
		this.plug = options.plug;
		this.orphanedAt = this.clock.now();
		this.idleSince = this.orphanedAt;
		this.server = createServer((socket) => this.attached(socket));
	}

	/** Resolves once the agent has ended and the holder's directory is gone. */
	get done(): Promise<void> {
		return this.finished.promise;
	}

	/**
	 * Listens first, so a bridge can reach the holder whatever the agent does; then `holder.json`, then the agent. A socket
	 * already in the directory is another holder's, which this one never takes: listening then fails.
	 */
	async start(): Promise<void> {
		const { dir } = this.options;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		const socket = socketOf(dir);
		await new Promise<void>((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(socket, () => resolve());
		});
		chmodSync(socket, 0o600);
		this.writeMeta();
		const child = this.plug.start((item) => this.fromChild(item));
		this.child = child;
		this.writeMeta();
		if (child.pid !== undefined) void this.noteAgentStart(child.pid);
		void child.exited.then((exit) => this.childEnded({ holder: "exit", ...exit, stderr: child.stderrTail() }));
		this.review();
		this.watch = setInterval(() => {
			if (!existsSync(metaOf(dir))) this.stop();
		}, this.options.watchMs ?? 2_000);
		this.watch.unref();
	}

	/** Ends the agent by its shutdown ladder; the holder ends after it. `asked`: a bridge asked for the stop. */
	stop(asked = false): void {
		if (this.stopping) return;
		this.stopping = true;
		const child = this.child;
		if (child === undefined) {
			this.end();
			return;
		}
		this.plug.stopping(child);
		void child.stop(asked ? undefined : this.plug.unaskedStopAfterEofMs);
	}

	/**
	 * A bridge that reaches the holder while it stops its agent is told so and let go: the agent takes no more input
	 * (`StdioChild.write`), and the bridge attached before keeps its place to hear the agent's exit.
	 */
	private attached(socket: Socket): void {
		if (this.stopping && this.exit === undefined) {
			socket.on("error", () => undefined);
			socket.end(controlLine({ holder: "stopping" }));
			return;
		}
		const previous = this.client;
		if (previous !== undefined) {
			this.client = undefined;
			this.send(previous, controlLine({ holder: "replaced" }));
			previous.end();
		}
		this.client = socket;
		this.everAttached = true;
		this.review();
		this.greet(socket);
		this.backlog?.stop();
		this.backlog = new BacklogWatch(socket, this.clock, this.options.backlog ?? BACKLOG_LIMITS, () => socket.destroy());
		const splitter = new JsonlSplitter();
		socket.on("data", (chunk: Buffer) => {
			if (this.client !== socket) return;
			for (const item of splitter.push(chunk)) {
				if (item.kind === "line") this.fromBridgeLine(item.text);
			}
		});
		socket.on("error", () => undefined);
		socket.on("close", () => {
			if (this.client !== socket) return;
			this.client = undefined;
			this.backlog?.stop();
			this.backlog = undefined;
			this.orphanedAt = this.clock.now();
			this.review();
		});
		if (this.exit !== undefined) this.tellAndEnd(socket, this.exit);
	}

	private greet(socket: Socket): void {
		const { lines, truncated, runStartedAt } = this.plug.log.replay();
		const hello = { holder: "hello" as const, version: this.plug.version, sessionId: this.plug.sessionId() };
		socket.write(
			controlLine({
				...hello,
				...this.plug.hello(this.child),
				replayed: lines.length,
				truncated,
				...(runStartedAt !== undefined && { runStartedAt }),
			}),
		);
		for (const line of lines) socket.write(`${line}\n`);
		socket.write(controlLine({ holder: "live" }));
	}

	private fromBridgeLine(line: string): void {
		const control = controlOf(line);
		if (control !== undefined) {
			this.control(control);
			return;
		}
		this.plug.log.sent(line);
		this.child?.write(`${line}\n`);
	}

	private control(frame: Readonly<Record<string, unknown>>): void {
		if (frame.holder === "stop") this.stop(true);
		else if (frame.holder === "eof") this.child?.endInput();
		else if (frame.holder === "signal" && (frame.signal === "SIGTERM" || frame.signal === "SIGKILL")) {
			this.child?.signal(frame.signal);
		}
	}

	private fromChild(item: JsonlItem): void {
		const client = this.client;
		if (item.kind === "oversized") {
			if (client !== undefined && this.plug.tellsOversized(item)) {
				this.send(client, controlLine({ holder: "oversized", bytes: item.bytes }));
			}
			return;
		}
		this.plug.log.take(item.text);
		if (!this.ending && this.plug.metaKey() !== this.metaKey) this.rewriteMeta();
		if (client !== undefined) this.send(client, `${item.text}\n`);
		const { running } = this.plug.log.state();
		if (this.wasRunning && !running) this.idleSince = this.clock.now();
		this.wasRunning = running;
		if (client === undefined) this.review();
	}

	private send(socket: Socket, data: string): void {
		if (socket.destroyed) return;
		socket.write(data);
		if (socket === this.client) this.backlog?.wrote();
	}

	private childEnded(exit: ExitFrame): void {
		this.exit = exit;
		this.cancelOrphan?.();
		const client = this.client;
		if (client !== undefined) this.tellAndEnd(client, exit);
		else if (this.everAttached || this.stopping) this.end();
		else this.clock.after(this.options.lingerMs ?? 10_000, () => this.end());
	}

	private tellAndEnd(socket: Socket, exit: ExitFrame): void {
		this.send(socket, controlLine(exit));
		socket.end(() => this.end());
		this.clock.after(5_000, () => this.end());
	}

	/** While a bridge is attached nothing is due; otherwise the agent is stopped at the policy's deadline. */
	private review(): void {
		if (this.client !== undefined || this.exit !== undefined) {
			this.cancelOrphan?.();
			this.cancelOrphan = undefined;
			this.deadline = undefined;
			return;
		}
		const at = { orphanedAt: this.orphanedAt, idleSince: this.idleSince };
		const deadline = orphanDeadline(this.plug.log.state(), at, this.limits);
		if (deadline === this.deadline) return;
		this.cancelOrphan?.();
		this.deadline = deadline;
		this.cancelOrphan = this.clock.after(Math.max(0, deadline - this.clock.now()), () => this.stop());
	}

	private async noteAgentStart(pid: number): Promise<void> {
		this.agentStart = await processStart(pid);
		if (this.agentStart !== undefined && !this.ending) this.rewriteMeta();
	}

	private writeMeta(): void {
		const { dir } = this.options;
		this.metaKey = this.plug.metaKey();
		const meta = {
			holderVersion: this.plug.version,
			pid: process.pid,
			sessionId: this.plug.sessionId(),
			...this.plug.meta(this.child),
			...(this.agentStart !== undefined && { agentStart: this.agentStart }),
		};
		const temporary = `${metaOf(dir)}.tmp`;
		writeFileSync(temporary, JSON.stringify(meta), { mode: 0o600 });
		renameSync(temporary, metaOf(dir));
	}

	/** A later write fails only once the directory is gone, which ends the holder (`start`'s watch). */
	private rewriteMeta(): void {
		try {
			this.writeMeta();
		} catch {
			this.stop();
		}
	}

	private end(): void {
		if (this.ending) return;
		this.ending = true;
		this.cancelOrphan?.();
		clearInterval(this.watch);
		this.backlog?.stop();
		this.client?.destroy();
		this.server.close();
		rmSync(this.options.dir, { recursive: true, force: true });
		this.finished.resolve();
	}
}
