/**
 * A bridge's end of a holder's socket (`holder.ts`), as the transport a backend reads its hosted agent through. The
 * holder's own frames are read here: `hello` and `live` bracket the replay, `exit` is the agent's end, and `replaced` or
 * a socket that closes without `exit` is this bridge losing the session, not the agent ending. Nothing here signals a
 * process: a pid read from disk may be anyone's by now.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { sep } from "node:path";
import { type JsonlItem, JsonlSplitter } from "../jsonl";
import { type ChildExit, STOP_BUDGET_MS } from "../stdio-child";
import { removeStale } from "./holders";
import { controlLine, controlOf, type HelloFrame, type HolderSignal, socketOf } from "./protocol";

/** Where holders live, and the command that starts one: the bridge binary with the backend's holder subcommand. */
export interface HolderSetup {
	readonly root: string;
	readonly command: readonly string[];
}

/** `detached`: this bridge lost the agent, which may go on under its holder (`replaced`: another bridge took it). */
export type HolderEnd =
	| { readonly kind: "exit"; readonly exit: ChildExit; readonly stderr: string }
	| { readonly kind: "detached"; readonly replaced: boolean };

/** `replay` brackets the records a holder kept for a bridge that never read them. */
export type HeldItem = JsonlItem | { readonly kind: "replay"; readonly replaying: boolean };

export type HeldSink = (item: HeldItem) => void;

const HELLO_DEADLINE_MS = 3_000;
const LAUNCH_DEADLINE_MS = 10_000;
/** The holder's own ladder, and its answer after it; the holder finishes the ladder whether or not this bridge waits. */
const STOP_DEADLINE_MS = STOP_BUDGET_MS + 250;
/** What the holder process itself runs with; the agent's environment reaches it on stdin. */
const HOLDER_ENV = ["PATH", "HOME", "TMPDIR", "LANG"];

type Held = HeldItem | { readonly kind: "end" };

/**
 * What a connect found: a holder that greeted, `absent` when nothing listens on the socket (a holder that is gone),
 * `silent` when something accepted the connection but sent no hello in time, which may be a live holder under load, or
 * `stopping` when the holder is ending its agent, which takes no more input, and goes once it has.
 */
export type Reached = { readonly link: HolderLink; readonly hello: HelloFrame } | "absent" | "silent" | "stopping";

export class HolderLink {
	readonly ended: Promise<HolderEnd>;
	private readonly end = Promise.withResolvers<HolderEnd>();
	private readonly splitter = new JsonlSplitter();
	private readonly hello = Promise.withResolvers<HelloFrame | undefined>();
	private sink: HeldSink | undefined;
	private held: Held[] = [];
	private finished: HolderEnd | undefined;
	private starting = false;
	private stopping = false;
	private connected = false;
	/** The holder answered `stopping` instead of `hello`. */
	private refused = false;

	private constructor(private readonly socket: Socket) {
		this.ended = this.end.promise;
		socket.on("data", (chunk: Buffer) => {
			for (const item of this.splitter.push(chunk)) this.item(item);
		});
		socket.on("error", () => undefined);
		socket.once("connect", () => {
			this.connected = true;
		});
		socket.on("close", () => {
			this.hello.resolve(undefined);
			this.finish({ kind: "detached", replaced: false });
		});
	}

	static async connect(dir: string): Promise<Reached> {
		const link = new HolderLink(createConnection(socketOf(dir)));
		const timer = setTimeout(() => link.socket.destroy(), HELLO_DEADLINE_MS);
		const hello = await link.hello.promise;
		clearTimeout(timer);
		if (hello !== undefined) return { link, hello };
		link.socket.destroy();
		if (link.refused) return "stopping";
		return link.connected ? "silent" : "absent";
	}

	/**
	 * Starts a holder for `spec` and attaches to it; a string says why it could not. The holder gets a directory no holder
	 * ever had, so whatever answers there is the holder this launch started: a session's id names no directory, since
	 * `/clear` moves the session an agent holds while its holder stays where it is.
	 */
	static async launch(setup: HolderSetup, spec: object): Promise<{ link: HolderLink; hello: HelloFrame } | string> {
		mkdirSync(setup.root, { recursive: true, mode: 0o700 });
		const dir = mkdtempSync(`${setup.root}${sep}`);
		const [command = "", ...args] = setup.command;
		const env: Record<string, string> = {};
		for (const name of HOLDER_ENV) if (process.env[name] !== undefined) env[name] = process.env[name] ?? "";
		const child = spawn(command, [...args, dir], {
			detached: true,
			stdio: ["pipe", "ignore", "ignore"],
			env,
			cwd: "/",
		});
		let failed: string | undefined;
		child.on("error", (error) => {
			failed = `the holder could not start: ${error.message}`;
		});
		child.on("exit", (code, signal) => {
			failed ??= `the holder exited (${signal ?? `code ${code}`}) before it listened`;
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(`${JSON.stringify(spec)}\n`);
		child.unref();
		const until = Date.now() + LAUNCH_DEADLINE_MS;
		while (failed === undefined && Date.now() < until) {
			const attached = existsSync(socketOf(dir)) ? await HolderLink.connect(dir) : "absent";
			if (typeof attached !== "string") return attached;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		if (failed === undefined) child.kill("SIGTERM");
		removeStale(dir);
		return failed ?? "the holder did not start in time";
	}

	get running(): boolean {
		return this.finished === undefined;
	}

	/** Records reach `sink` from the next turn on, the replay first. */
	start(sink: HeldSink): this {
		this.starting = true;
		setImmediate(() => {
			this.sink = sink;
			const held = this.held;
			this.held = [];
			for (const item of held) this.pass(item);
		});
		return this;
	}

	write(record: string): void {
		if (this.finished === undefined && !this.stopping) this.socket.write(record);
	}

	pause(): void {
		this.socket.pause();
	}

	resume(): void {
		this.socket.resume();
	}

	/** The holder runs the shutdown ladder; past its budget this bridge lets go instead of waiting on. */
	async stop(): Promise<void> {
		if (!this.starting) this.start(() => undefined);
		if (this.finished !== undefined || this.stopping) {
			await this.ended;
			return;
		}
		this.socket.write(controlLine({ holder: "stop" }));
		this.stopping = true;
		const timer = setTimeout(() => this.socket.destroy(), STOP_DEADLINE_MS);
		await this.ended;
		clearTimeout(timer);
	}

	/** The agent's stdin closed: the first step of a ladder this bridge runs itself. */
	endInput(): void {
		if (this.finished === undefined) this.socket.write(controlLine({ holder: "eof" }));
	}

	/** A signal to the agent's process group: the later steps of that ladder. */
	signal(signal: HolderSignal): void {
		if (this.finished === undefined) this.socket.write(controlLine({ holder: "signal", signal }));
	}

	detach(): void {
		this.socket.destroy();
	}

	private item(item: JsonlItem): void {
		if (item.kind === "oversized") {
			this.pass(item);
			return;
		}
		const control = controlOf(item.text);
		if (control === undefined) this.pass(item);
		else this.control(control);
	}

	private control(frame: Readonly<Record<string, unknown>>): void {
		switch (frame.holder) {
			case "hello":
				this.hello.resolve(helloOf(frame));
				this.pass({ kind: "replay", replaying: true });
				return;
			case "live":
				this.pass({ kind: "replay", replaying: false });
				return;
			case "oversized":
				this.pass({ kind: "oversized", bytes: Number(frame.bytes) });
				return;
			case "exit":
				this.finish({ kind: "exit", exit: exitOf(frame), stderr: String(frame.stderr ?? "") });
				this.socket.destroy();
				return;
			case "replaced":
				this.finish({ kind: "detached", replaced: true });
				this.socket.destroy();
				return;
			case "stopping":
				this.refused = true;
				this.hello.resolve(undefined);
				return;
		}
	}

	private finish(end: HolderEnd): void {
		if (this.finished !== undefined) return;
		this.finished = end;
		this.pass({ kind: "end" });
	}

	private pass(item: Held): void {
		if (this.sink === undefined) this.held.push(item);
		else if (item.kind === "end") this.end.resolve(this.finished ?? { kind: "detached", replaced: false });
		else this.sink(item);
	}
}

function helloOf(frame: Readonly<Record<string, unknown>>): HelloFrame {
	const runStartedAt =
		typeof frame.runStartedAt === "number" && Number.isFinite(frame.runStartedAt) && frame.runStartedAt >= 0
			? Math.trunc(frame.runStartedAt)
			: undefined;
	return {
		holder: "hello",
		version: Number(frame.version),
		sessionId: String(frame.sessionId),
		replayed: Number(frame.replayed),
		truncated: frame.truncated === true,
		...(runStartedAt !== undefined && { runStartedAt }),
		frame,
	};
}

function exitOf(frame: Readonly<Record<string, unknown>>): ChildExit {
	const code = typeof frame.code === "number" ? frame.code : null;
	const signal = typeof frame.signal === "string" ? frame.signal : null;
	return { code, signal, ...(typeof frame.error === "string" && { error: frame.error }) };
}
