import type { StatsHarness } from "../contract";
import type { CallKind, Speed, UsageTokens } from "./core/call";
import type { PricedCall } from "./core/prices/types";
import type { Touched } from "./store-rollup";
import type { SourceCursor } from "./types";

/** One call as one source recorded it, priced and placed. */
export interface CallRow {
	readonly harness: StatsHarness;
	readonly key: string;
	readonly sourceId: number;
	readonly ms: number;
	readonly day: string;
	readonly hourKey: string;
	readonly sessionKey: string;
	/** When the recording session began: of two identical copies, the older session's is the original. */
	readonly sessionStartMs: number;
	readonly projectId: string;
	readonly projectName: string;
	readonly rawProvider: string;
	readonly rawModel: string;
	readonly kind: CallKind;
	readonly agent: string;
	readonly speed: Speed;
	readonly geo: "global" | "us";
	readonly webSearches: number;
	readonly storedUsd: number;
	readonly trustStored: boolean;
	readonly tokens: UsageTokens;
	readonly priced: PricedCall;
	readonly turns: number;
	readonly errors: number;
	readonly durationMs: number;
	readonly busts: number;
	readonly idleBusts: number;
	readonly bustCost: number;
}

export interface RunRow {
	readonly harness: StatsHarness;
	readonly key: string;
	readonly sourceId: number;
	readonly ms: number;
	readonly day: string;
	readonly sessionKey: string;
	readonly agent: string;
	readonly failed: boolean;
}

export interface LedgerRow {
	readonly harness: StatsHarness;
	readonly sessionId: string;
	readonly sourceId: number;
	readonly models: string;
	readonly cwd: string;
}

export interface Batch {
	/** Sources read again from their first byte: every row they produced before is dropped first. */
	readonly resets: readonly number[];
	/**
	 * A session's calls that the batch recomputes whole: one kind (a ledger residual), or with no kind every call and
	 * run the source recorded for the session (an OpenCode session tree read again).
	 */
	readonly clears: ReadonlyArray<{
		readonly harness: StatsHarness;
		readonly sessionKey: string;
		readonly sourceId?: number;
		readonly kind?: CallKind;
	}>;
	readonly cursors: readonly SourceCursor[];
	readonly calls: readonly CallRow[];
	readonly runs: readonly RunRow[];
	/** A child session's spend belongs to its parent session (pi sub-agents with their own session file). */
	readonly links: ReadonlyArray<{ readonly harness: StatsHarness; readonly child: string; readonly parent: string }>;
	readonly ledgers: readonly LedgerRow[];
	/** Claude sessions whose ledger residual this batch writes: they no longer wait for one. */
	readonly residuals: readonly string[];
}

export function emptyBatch(): { -readonly [K in keyof Batch]: Batch[K] extends ReadonlyArray<infer T> ? T[] : never } {
	return { resets: [], clears: [], cursors: [], calls: [], runs: [], links: [], ledgers: [], residuals: [] };
}

export function batchSize(b: Batch): number {
	return (
		b.resets.length +
		b.clears.length +
		b.cursors.length +
		b.calls.length +
		b.runs.length +
		b.links.length +
		b.ledgers.length +
		b.residuals.length
	);
}

export function add<K, V>(map: Map<K, Set<V>>, k: K, v: V): void {
	const set = map.get(k);
	if (set) set.add(v);
	else map.set(k, new Set([v]));
}

/**
 * What one commit touched: the days, hours and sessions to roll up, the calls whose best copy to choose again, and the
 * Claude sessions whose ledger residual is out of date.
 */
export class Tracker implements Touched {
	readonly days = new Map<StatsHarness, Set<string>>();
	readonly hours = new Map<StatsHarness, Set<string>>();
	readonly sessions = new Set<string>();
	readonly keys = new Map<StatsHarness, Set<string>>();
	readonly residuals = new Set<string>();

	place(harness: StatsHarness, day: string, hourKey: string, sessionKey: string): void {
		add(this.days, harness, day);
		add(this.hours, harness, hourKey);
		if (!sessionKey) return;
		this.sessions.add(sessionKey);
		if (harness === "claude") this.residuals.add(sessionKey);
	}

	recheck(harness: StatsHarness, key: string): void {
		add(this.keys, harness, key);
	}
}
