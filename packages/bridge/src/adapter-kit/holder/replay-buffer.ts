/**
 * The lines a holder keeps for the next bridge, bounded in bytes. What a line is to the agent is its backend's replay
 * log's to say: a `line` is kept as it came, an `ask` waits for a human (until it is resolved or its own time runs out),
 * a `status` is the agent's latest word on something. Past the bound, the lines the log calls repeated (what a later
 * line carries whole) go first; when the rest is still too much, everything but asks and statuses goes, and the replay
 * is marked truncated until the session is next at rest.
 */

export const MAX_REPLAY_BYTES = 64 * 1024 * 1024;

export interface Ask {
	readonly expiresAt: number | undefined;
	/** Ended by the agent with its run, so the session coming to rest takes it out. */
	readonly runBound: boolean;
}

export interface BufferedLine<K extends string> {
	readonly text: string;
	readonly kind: K | "ask" | "status";
	readonly key: string;
	readonly ask?: Ask;
	dropped: boolean;
}

export class ReplayBuffer<K extends string> {
	private lines: BufferedLine<K>[] = [];
	private bytes = 0;
	private askCount = 0;
	private cut = false;

	constructor(
		private readonly now: () => number,
		private readonly repeated: (line: BufferedLine<K>) => boolean,
		private readonly maxBytes = MAX_REPLAY_BYTES,
	) {}

	get truncated(): boolean {
		return this.cut;
	}

	/** Once truncated, only asks and statuses are kept until the session is next at rest. */
	add(line: BufferedLine<K>): void {
		if (this.cut && line.kind !== "ask" && line.kind !== "status") return;
		this.lines.push(line);
		this.bytes += line.text.length;
		if (line.ask !== undefined) this.askCount += 1;
		if (this.bytes > this.maxBytes) this.evict();
	}

	drop(line: BufferedLine<K>): void {
		if (line.dropped) return;
		line.dropped = true;
		this.bytes -= line.text.length;
		if (line.ask !== undefined) this.askCount -= 1;
	}

	/** The ask `key` was answered or withdrawn. */
	resolve(key: string): void {
		for (const line of this.lines) if (line.kind === "ask" && line.key === key) this.drop(line);
	}

	/** At rest: only what `kept` says outlives it, and the replay is whole again. */
	restart(kept: (line: BufferedLine<K>, now: number) => boolean): void {
		const now = this.now();
		for (const line of this.lines) if (!kept(line, now)) this.drop(line);
		this.compact();
		this.cut = false;
	}

	/** What a bridge taking over reads first; `retimed` gives an ask with a deadline what is left of it. */
	replay(retimed: (text: string, remainingMs: number) => string = (text) => text): string[] {
		const now = this.now();
		const lines: string[] = [];
		for (const line of this.lines) {
			if (line.dropped) continue;
			const expiresAt = line.ask?.expiresAt;
			if (expiresAt === undefined) lines.push(line.text);
			else if (expiresAt > now) lines.push(retimed(line.text, expiresAt - now));
		}
		return lines;
	}

	/** The keys of the asks still waiting for an answer. */
	openAsks(): string[] {
		const now = this.now();
		return this.lines
			.filter((line) => line.ask !== undefined && !line.dropped && !expired(line, now))
			.map((line) => line.key);
	}

	asking(): boolean {
		const now = this.now();
		return (
			this.askCount > 0 && this.lines.some((line) => line.ask !== undefined && !line.dropped && !expired(line, now))
		);
	}

	/** First what a later line repeats; then, when the rest alone is too much, all but asks and statuses. */
	private evict(): void {
		for (const line of this.lines) if (this.repeated(line)) this.drop(line);
		this.compact();
		if (this.bytes <= this.maxBytes) return;
		this.cut = true;
		for (const line of this.lines) if (line.kind !== "ask" && line.kind !== "status") this.drop(line);
		this.compact();
	}

	private compact(): void {
		this.lines = this.lines.filter((line) => !line.dropped);
	}
}

export function expired(line: BufferedLine<string>, now: number): boolean {
	const expiresAt = line.ask?.expiresAt;
	return expiresAt !== undefined && expiresAt <= now;
}
