import type { StatsScanState, StatsSummary } from "../contract";
import type { StatsQuery } from "../core/ports";
import { StatsPricing } from "./pricing";
import { querySummary } from "./query";
import { StatsScanner } from "./scanner";
import { StatsStore } from "./store";
import { repriceCalls } from "./store-reprice";
import type { StatsPaths } from "./types";

const PRICES_META = "prices";

/**
 * Owns the SQLite ledger, the price book and the incremental scanner. Runs inside the dedicated stats Worker in
 * production, in-process in tests.
 */
export class StatsEngine {
	readonly store: StatsStore;
	readonly pricing: StatsPricing;
	readonly scanner: StatsScanner;
	private scanInflight: Promise<{ changed: boolean; parsedFiles: number }> | undefined;
	private scanState: StatsScanState = "fresh";
	private lastScanAt = 0;
	private readonly controller = new AbortController();

	constructor(
		private readonly paths: StatsPaths,
		options?: { readonly disableRemotePricing?: boolean },
	) {
		this.store = new StatsStore(paths.dbPath);
		this.pricing = new StatsPricing({
			cachePath: paths.pricingCachePath,
			disableRemote: options?.disableRemotePricing,
		});
		this.scanner = new StatsScanner(this.store, this.pricing, paths);
		this.store.rollup();
		this.scanner.applyParserVersions();
		this.repriceIfStale();
	}

	async scan(refreshPricing = false): Promise<{ changed: boolean; parsedFiles: number }> {
		if (this.scanInflight) return this.scanInflight;
		this.scanState = this.lastScanAt === 0 ? "indexing" : "refreshing";
		this.scanInflight = this.runScan(refreshPricing).finally(() => {
			this.scanInflight = undefined;
			this.scanState = "fresh";
			this.lastScanAt = Date.now();
		});
		return this.scanInflight;
	}

	summary(query: StatsQuery): StatsSummary {
		return querySummary(this.store, this.pricing, {
			range: query.range,
			...(query.harness !== undefined && { harness: query.harness }),
			...(query.timeZone !== undefined && { timeZone: query.timeZone }),
			scanState: this.scanState,
			sources: this.scanner.progress,
			anchorPath: this.paths.dbPath,
		});
	}

	/** Serves from SQLite at once; starts a background scan when stale or asked to refresh. */
	async readSummary(query: StatsQuery, staleAfterMs = 60_000): Promise<StatsSummary> {
		const now = Date.now();
		const isStale = query.refresh === true || this.lastScanAt === 0 || now - this.lastScanAt >= staleAfterMs;
		if (isStale && !this.scanInflight) {
			if (this.lastScanAt === 0) {
				// The first request waits up to 1.5 s for the newest files, so the first render is populated.
				await Promise.race([
					this.scan(Boolean(query.refresh)),
					new Promise<void>((resolve) => {
						setTimeout(resolve, 1_500).unref?.();
					}),
				]);
			} else {
				void this.scan(Boolean(query.refresh));
			}
		}
		return this.summary(query);
	}

	dispose(): void {
		this.controller.abort();
		this.store.close();
	}

	/** Stored costs were computed with other prices than the ones now in force: compute them again. */
	private repriceIfStale(): void {
		const version = this.pricing.version();
		if (this.store.meta(PRICES_META) === version) return;
		repriceCalls(this.store.db, this.pricing.book, Date.now());
		this.store.setMeta(PRICES_META, version);
	}

	private async runScan(refreshPricing: boolean): Promise<{ changed: boolean; parsedFiles: number }> {
		if (refreshPricing || this.pricing.needsRefresh(Date.now())) await this.pricing.refresh(Date.now(), refreshPricing);
		this.repriceIfStale();
		const res = await this.scanner.scanAll(this.controller.signal);
		let parsedFiles = 0;
		for (const p of this.scanner.progress.values()) parsedFiles += p.parsedFiles;
		return { changed: res.changed, parsedFiles };
	}
}
