import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StatsPricingStatus } from "../contract";
import { PriceBook } from "./core/prices/book";
import { LITELLM_URL, MODELS_DEV_URL, mergeCatalogs, parseLitellm, parseModelsDev } from "./core/prices/catalog";
import { CURATED } from "./core/prices/data";
import { bundledCatalog, PRICES_VERSION } from "./core/prices/snapshot";
import type { CatalogCard } from "./core/prices/types";
import { fnv1a } from "./types";

const REFRESH_TTL_MS = 24 * 3_600_000;
const RETRY_FLOOR_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const CACHE_VERSION = 2;

function hashCatalog(cards: ReadonlyMap<string, CatalogCard>): string {
	return fnv1a(JSON.stringify([...cards].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

interface CachedCatalog {
	readonly version: typeof CACHE_VERSION;
	readonly fetchedAt: number;
	readonly cards: Record<string, CatalogCard>;
}

export interface StatsPricingOptions {
	readonly cachePath?: string;
	readonly disableRemote?: boolean;
}

/**
 * The bridge's price book: vendors' own prices from the core, over the public catalogs as bundled, refreshed at
 * most daily and cached on disk. A refresh changes only the catalog layer; curated prices change with the build.
 */
export class StatsPricing {
	readonly book: PriceBook;
	private readonly bundled = bundledCatalog();
	private readonly cachePath: string | undefined;
	private readonly disableRemote: boolean;
	private status: StatsPricingStatus = "bundled";
	private fetchedAt: number | undefined;
	private catalogHash: string;
	private lastAttemptMs = 0;
	private inflight: Promise<boolean> | undefined;
	private readonly tried = new Set<string>();

	constructor(options: StatsPricingOptions = {}) {
		this.cachePath = options.cachePath;
		this.disableRemote = Boolean(options.disableRemote);
		this.book = new PriceBook(CURATED, this.bundled);
		this.catalogHash = hashCatalog(this.bundled);
		this.loadCache();
	}

	info(): { status: StatsPricingStatus; fetchedAt?: number; knownModels: number } {
		return {
			status: this.status,
			...(this.fetchedAt !== undefined && { fetchedAt: this.fetchedAt }),
			knownModels: this.book.catalogSize,
		};
	}

	/** Identifies the prices in force, by content: a download that changes no card changes no stored cost. */
	version(): string {
		return fnv1a(`${PRICES_VERSION}|${this.catalogHash}`);
	}

	needsRefresh(now: number): boolean {
		if (this.disableRemote || now - this.lastAttemptMs < RETRY_FLOOR_MS) return false;
		return this.fetchedAt === undefined || now - this.fetchedAt >= REFRESH_TTL_MS;
	}

	/** Downloads both catalogs; true when the prices changed. A failed download keeps what was loaded. */
	refresh(now = Date.now(), force = false): Promise<boolean> {
		if (this.disableRemote || (!force && !this.needsRefresh(now))) return Promise.resolve(false);
		if (this.inflight) return this.inflight;
		this.lastAttemptMs = now;
		this.inflight = this.download(now).finally(() => {
			this.inflight = undefined;
		});
		return this.inflight;
	}

	/** One early refresh per unknown model, so a model released since the snapshot gets a price on first sight. */
	refreshForUnknown(model: string, now = Date.now()): void {
		if (this.disableRemote || this.tried.has(model) || now - this.lastAttemptMs < RETRY_FLOOR_MS) return;
		this.tried.add(model);
		void this.refresh(now, true);
	}

	private async download(now: number): Promise<boolean> {
		const fetchJson = async (url: string) => {
			const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
			if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
			return (await res.json()) as Record<string, unknown>;
		};
		const [litellm, modelsDev] = await Promise.allSettled([fetchJson(LITELLM_URL), fetchJson(MODELS_DEV_URL)]);
		if (litellm.status === "rejected" && modelsDev.status === "rejected") return false;
		const fresh = mergeCatalogs(
			litellm.status === "fulfilled" ? parseLitellm(litellm.value) : new Map(),
			modelsDev.status === "fulfilled" ? parseModelsDev(modelsDev.value) : new Map(),
		);
		if (fresh.size === 0) return false;
		const before = this.catalogHash;
		this.apply(fresh, now);
		this.status = "fresh";
		this.saveCache(now, fresh);
		return this.catalogHash !== before;
	}

	/** The bundled catalog with every downloaded card over it: a model a download misses keeps its bundled price. */
	private apply(cards: ReadonlyMap<string, CatalogCard>, fetchedAt: number): void {
		const merged = new Map(this.bundled);
		for (const [key, card] of cards) merged.set(key, card);
		this.book.setCatalog(merged);
		this.catalogHash = hashCatalog(merged);
		this.fetchedAt = fetchedAt;
	}

	private loadCache(): void {
		if (!this.cachePath) return;
		try {
			const raw = JSON.parse(readFileSync(this.cachePath, "utf8")) as Partial<CachedCatalog>;
			if (
				raw.version !== CACHE_VERSION ||
				typeof raw.fetchedAt !== "number" ||
				!raw.cards ||
				typeof raw.cards !== "object"
			)
				return;
			this.apply(new Map(Object.entries(raw.cards)), raw.fetchedAt);
			this.status = "cached";
		} catch {
			// No cache yet, or one from another version: the bundled catalog stands until the next refresh.
		}
	}

	private saveCache(fetchedAt: number, cards: ReadonlyMap<string, CatalogCard>): void {
		if (!this.cachePath) return;
		try {
			mkdirSync(dirname(this.cachePath), { recursive: true, mode: 0o700 });
			const tmp = `${this.cachePath}.${process.pid}.tmp`;
			const body: CachedCatalog = { version: CACHE_VERSION, fetchedAt, cards: Object.fromEntries(cards) };
			writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
			renameSync(tmp, this.cachePath);
		} catch {
			// A cache that cannot be written only costs a download at the next start.
		}
	}
}
