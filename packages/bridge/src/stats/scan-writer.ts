import type { StatsHarness } from "../contract";
import type { CacheBusts } from "./cache-busts";
import type { StatsPricing } from "./pricing";
import { ProjectResolver } from "./projects";
import type { SourceSink } from "./sources/sink";
import type { StatsStore } from "./store";
import { type Batch, batchSize, emptyBatch, type RunRow } from "./store-batch";
import { compactKey, localDayKey, type SourceCursor, type TurnEvent, utcHourKey } from "./types";

const MAX_BATCH = 2_000;
/** During a long scan the aggregates catch up this often, so the first days appear while the rest is read. */
const ROLLUP_EVERY_MS = 2_000;

type MutableBatch = ReturnType<typeof emptyBatch>;

/** Collects one scan's rows into batches; every row is priced and placed when it is written. */
export class ScanWriter {
	private batch: MutableBatch = emptyBatch();
	private readonly projects = new ProjectResolver();
	private readonly parents = new Map<string, string | null>();
	private lastRollup = Date.now();

	constructor(
		private readonly store: StatsStore,
		private readonly pricing: StatsPricing,
		private readonly busts: CacheBusts,
	) {}

	sink(path: string, harness: StatsHarness, sessionStartMs: () => number): SourceSink & { readonly sourceId: number } {
		const sourceId = this.store.sourceId(path, harness);
		return {
			path,
			sourceId,
			turn: (t) => this.turn(t, sourceId, sessionStartMs()),
			run: (r) =>
				this.addRun({
					harness: r.harness,
					key: r.key,
					sourceId,
					ms: r.ms,
					day: localDayKey(r.ms),
					sessionKey: this.resolve(r.harness, r.sessionKey),
					agent: r.agent,
					failed: r.failed,
				}),
			link: (child, parent) => {
				this.parents.set(`${harness}\u0000${child}`, parent);
				this.batch.links.push({ harness, child, parent });
				this.flushIfFull();
			},
			ledger: (sessionId, models, cwd) => {
				this.batch.ledgers.push({ harness, sessionId, sourceId, models, cwd });
			},
			dropSource: () => this.reset(sourceId),
		};
	}

	/** Forgets every row a source produced: pending ones here, committed ones when the batch commits. */
	reset(sourceId: number): void {
		const b = this.batch;
		b.calls = b.calls.filter((c) => c.sourceId !== sourceId);
		b.runs = b.runs.filter((r) => r.sourceId !== sourceId);
		b.ledgers = b.ledgers.filter((l) => l.sourceId !== sourceId);
		b.resets.push(sourceId);
	}

	clear(entry: Batch["clears"][number]): void {
		this.batch.clears.push(entry);
	}

	cursor(c: SourceCursor): void {
		this.batch.cursors.push(c);
	}

	/** The session's ledger residual is in this batch (or it has none): the session stops waiting for one. */
	residualWritten(sessionKey: string): void {
		this.batch.residuals.push(sessionKey);
	}

	flushIfFull(): void {
		if (batchSize(this.batch) >= MAX_BATCH) this.flush();
	}

	flush(): void {
		if (batchSize(this.batch) > 0) {
			this.store.commit(this.batch);
			this.batch = emptyBatch();
		}
		if (Date.now() - this.lastRollup >= ROLLUP_EVERY_MS) this.rollup();
	}

	/** Commits what is left and brings every aggregate up to date. */
	finish(): void {
		this.flush();
		this.rollup();
	}

	private rollup(): void {
		this.store.rollup();
		this.lastRollup = Date.now();
	}

	/** A child session's spend goes to its parent's session (pi sub-agents with their own file). */
	private resolve(harness: StatsHarness, sessionKey: string): string {
		if (!sessionKey) return sessionKey;
		const k = `${harness}\u0000${sessionKey}`;
		let parent = this.parents.get(k);
		if (parent === undefined) {
			parent = this.store.parentOf(harness, sessionKey) ?? null;
			this.parents.set(k, parent);
		}
		return parent ?? sessionKey;
	}

	private addRun(r: RunRow): void {
		this.batch.runs.push(r);
		this.flushIfFull();
	}

	private turn(t: TurnEvent, sourceId: number, sessionStartMs: number): void {
		const c = t.call;
		const priced = this.pricing.book.price(c);
		if (priced.source === "unpriced") this.pricing.refreshForUnknown(c.model);
		const project = this.projects.resolve(t.cwd);
		const sessionKey = this.resolve(t.harness, t.sessionKey);
		const counted = c.kind === "main" || c.kind === "subagent";
		const bust = this.busts.check(t, sessionKey);
		this.batch.calls.push({
			harness: t.harness,
			key: compactKey(c.key),
			sourceId,
			ms: c.ms,
			day: localDayKey(c.ms),
			hourKey: utcHourKey(c.ms),
			sessionKey,
			sessionStartMs,
			projectId: project.id,
			projectName: project.name,
			rawProvider: c.provider,
			rawModel: c.model,
			kind: c.kind,
			agent: c.kind === "subagent" ? (c.agent ?? "subagent") : "",
			speed: c.speed,
			geo: c.geo,
			webSearches: c.webSearches,
			storedUsd: c.storedUsd ?? 0,
			trustStored: c.trustStored,
			tokens: c.tokens,
			priced,
			turns: counted ? 1 : 0,
			errors: counted && c.error ? 1 : 0,
			durationMs: c.durationMs,
			busts: bust.bust ? 1 : 0,
			idleBusts: bust.idle ? 1 : 0,
			bustCost: bust.bust ? priced.cost.cacheWrite : 0,
		});
		this.flushIfFull();
	}
}
