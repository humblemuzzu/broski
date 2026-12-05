import { promptTokens, totalTokens } from "./core/call";
import type { TurnEvent } from "./types";

const MAX_SESSIONS_TRACKED = 256;
const BUST_MIN_CONTEXT = 20_000;
const CACHE_TTL_5M_MS = 5 * 60_000;
const CACHE_TTL_1H_MS = 60 * 60_000;

interface PrevTurn {
	readonly ms: number;
	readonly context: number;
	readonly model: string;
	readonly ttlMs: number;
}

/**
 * Each session's last main turn, so the next one can be judged a cache bust. Lives as long as the scanner: an
 * incremental scan's first new turn is compared with the last turn the previous scan read.
 */
export class CacheBusts {
	private readonly prev = new Map<string, PrevTurn>();

	/**
	 * A cache bust: a main turn that re-wrote at least half its prompt while reading under half of the previous
	 * turn's, on the same model with no compaction between. Idle when the gap outlived the cache's lifetime. Only an
	 * earlier turn is a previous one: a source read again from its start begins a fresh chain, as a cold read does.
	 */
	check(t: TurnEvent, sessionKey: string): { bust: boolean; idle: boolean } {
		const c = t.call;
		if (c.kind !== "main" || !sessionKey || totalTokens(c.tokens) === 0) return { bust: false, idle: false };
		const context = promptTokens(c.tokens);
		const last = this.prev.get(sessionKey);
		const prev = last && last.ms < c.ms ? last : undefined;
		const bust =
			prev !== undefined &&
			!t.afterCompaction &&
			prev.model === c.model &&
			prev.context >= BUST_MIN_CONTEXT &&
			context > 0 &&
			c.tokens.cacheWrite >= 0.5 * context &&
			c.tokens.cacheRead < 0.5 * prev.context;
		const idle = bust && prev !== undefined && c.ms - prev.ms > prev.ttlMs;
		if (context > 0)
			this.remember(sessionKey, { ms: c.ms, context, model: c.model, ttlMs: ttlOf(c.tokens.cacheWrite1h) });
		return { bust, idle };
	}

	private remember(sessionKey: string, turn: PrevTurn): void {
		this.prev.delete(sessionKey);
		if (this.prev.size >= MAX_SESSIONS_TRACKED) {
			const oldest = this.prev.keys().next().value;
			if (oldest !== undefined) this.prev.delete(oldest);
		}
		this.prev.set(sessionKey, turn);
	}
}

function ttlOf(cacheWrite1h: number): number {
	return cacheWrite1h > 0 ? CACHE_TTL_1H_MS : CACHE_TTL_5M_MS;
}
