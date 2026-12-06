/**
 * A hosted `claude` as the SDK sees it (`SpawnedProcess`, the `Options.spawnClaudeCodeProcess` seam), run by its holder
 * (`holder/`) so it outlives this bridge. What the SDK writes on stdin goes over the holder's socket, what the CLI
 * writes comes back as stdout, the replay of a holder taken over first. The SDK's close is asked of the holder step by
 * step, as the SDK runs it on a child of its own (stdin's end, then SIGTERM, then SIGKILL); a kill without that close
 * first is the SDK reaping its processes as the bridge exits, which a held CLI outlives.
 *
 * `release` lets the CLI go on without this bridge, and the query's end is then the SDK's own: its stdout ends and it
 * hears a clean exit, so it frees what it holds and says nothing to the CLI.
 */

import { EventEmitter } from "node:events";
import { constants } from "node:os";
import { PassThrough, Writable } from "node:stream";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { HeldItem, HolderEnd, HolderLink } from "../../../adapter-kit/holder/link";

/** A holder for `spawn`, attached; a string says why there is none. */
export type HolderLaunch = (
	spawn: SpawnOptions,
) => Promise<{ readonly link: HolderLink; readonly cliPid?: number } | string>;

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
type ErrorListener = (error: Error) => void;

export class HeldProcess implements SpawnedProcess {
	readonly stdin: Writable;
	readonly stdout = new PassThrough();
	private readonly events = new EventEmitter();
	private link: HolderLink | undefined;
	private written: string[] = [];
	private inputEnded = false;
	private ended: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
	private letGo = false;
	private lostTo: { readonly replaced: boolean } | undefined;
	private pid: number | undefined;

	constructor(private readonly attach: HolderLaunch) {
		this.stdin = new Writable({
			write: (chunk: Buffer, _encoding, done) => {
				this.toCli(chunk.toString("utf8"));
				done();
			},
			final: (done) => {
				this.endInput();
				done();
			},
		});
	}

	/** The SDK's spawn: the holder is reached in the background, what the SDK writes meanwhile is kept for it. */
	spawned(spawn: SpawnOptions): SpawnedProcess {
		void this.attach(spawn).then(
			(attached) => (typeof attached === "string" ? this.failed(attached) : this.attached(attached)),
			(error: unknown) => this.failed(error instanceof Error ? error.message : String(error)),
		);
		return this;
	}

	/** The CLI's own pid, once its holder said it. */
	get cliPid(): number | undefined {
		return this.pid;
	}

	/** The holder's socket went while the CLI runs on (`replaced`: another bridge took it); the query has ended. */
	get lost(): { readonly replaced: boolean } | undefined {
		return this.lostTo;
	}

	get killed(): boolean {
		return false;
	}

	get exitCode(): number | null {
		return this.ended?.code ?? null;
	}

	get signalCode(): NodeJS.Signals | null {
		return this.ended?.signal ?? null;
	}

	kill(signal: NodeJS.Signals): boolean {
		if (this.inputEnded && !this.letGo && (signal === "SIGTERM" || signal === "SIGKILL")) this.link?.signal(signal);
		return true;
	}

	/** Ends the CLI by its holder's own ladder rather than the SDK's slower one; resolves once the holder told its end. */
	async stop(): Promise<void> {
		if (this.letGo) return;
		await this.link?.stop();
	}

	/** This bridge lets go: the CLI runs on under its holder. */
	release(): void {
		if (this.letGo) return;
		this.letGo = true;
		this.link?.detach();
		this.exit(0, null);
	}

	on(event: "exit", listener: ExitListener): void;
	on(event: "error", listener: ErrorListener): void;
	on(event: "exit" | "error", listener: ExitListener | ErrorListener): void {
		this.events.on(event, listener);
	}

	once(event: "exit", listener: ExitListener): void;
	once(event: "error", listener: ErrorListener): void;
	once(event: "exit" | "error", listener: ExitListener | ErrorListener): void {
		this.events.once(event, listener);
	}

	off(event: "exit", listener: ExitListener): void;
	off(event: "error", listener: ErrorListener): void;
	off(event: "exit" | "error", listener: ExitListener | ErrorListener): void {
		this.events.off(event, listener);
	}

	private toCli(text: string): void {
		if (this.letGo || this.ended !== undefined) return;
		if (this.link === undefined) this.written.push(text);
		else this.link.write(text);
	}

	private endInput(): void {
		this.inputEnded = true;
		if (!this.letGo) this.link?.endInput();
	}

	private attached({ link, cliPid }: { readonly link: HolderLink; readonly cliPid?: number }): void {
		if (this.letGo) {
			link.detach();
			return;
		}
		this.link = link;
		this.pid = cliPid;
		for (const text of this.written.splice(0)) link.write(text);
		if (this.inputEnded) link.endInput();
		link.start((item) => this.fromCli(item));
		void link.ended.then((end) => this.linkEnded(end));
	}

	private fromCli(item: HeldItem): void {
		if (item.kind !== "line" || this.letGo) return;
		if (this.stdout.write(`${item.text}\n`)) return;
		this.link?.pause();
		this.stdout.once("drain", () => this.link?.resume());
	}

	private linkEnded(end: HolderEnd): void {
		if (this.letGo) return;
		if (end.kind === "exit") {
			this.exit(end.exit.code, signalOf(end.exit.signal));
			return;
		}
		this.letGo = true;
		this.lostTo = { replaced: end.replaced };
		this.exit(0, null);
	}

	private failed(why: string): void {
		if (this.letGo) return;
		this.letGo = true;
		this.stdout.end();
		this.events.emit("error", new Error(`Claude Code could not be started under its holder: ${why}`));
	}

	private exit(code: number | null, signal: NodeJS.Signals | null): void {
		if (this.ended !== undefined) return;
		this.ended = { code, signal };
		this.stdout.end();
		this.events.emit("exit", code, signal);
	}
}

function signalOf(name: string | null): NodeJS.Signals | null {
	return name !== null && isSignal(name) ? name : null;
}

function isSignal(name: string): name is NodeJS.Signals {
	return Object.hasOwn(constants.signals, name);
}
