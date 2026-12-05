import type { Database } from "bun:sqlite";
import type { CallKind, Speed, UsageCall } from "./core/call";
import type { PriceBook } from "./core/prices/book";
import { rollupDirty } from "./store-commit";
import { pricedColumns } from "./store-write";

const PAGE = 5_000;

interface StoredCall {
	rowid: number;
	harness: string;
	day: string;
	hour_key: string;
	session_key: string;
	call_key: string;
	ms: number;
	raw_provider: string;
	raw_model: string;
	kind: CallKind;
	agent: string;
	speed_tier: Speed;
	geo: "global" | "us";
	web_searches: number;
	stored_usd: number;
	trust_stored: number;
	uncached_input: number;
	cached_input: number;
	cache_write: number;
	cache_write_1h: number;
	output: number;
	reasoning: number;
	errors: number;
	duration_ms: number;
	price_sig: string;
}

function asCall(r: StoredCall): UsageCall {
	return {
		key: r.call_key,
		ms: r.ms,
		provider: r.raw_provider,
		model: r.raw_model,
		tokens: {
			input: r.uncached_input,
			cacheRead: r.cached_input,
			cacheWrite: r.cache_write,
			cacheWrite1h: r.cache_write_1h,
			output: r.output,
			reasoning: r.reasoning,
		},
		kind: r.kind,
		webSearches: r.web_searches,
		speed: r.speed_tier,
		geo: r.geo,
		storedUsd: r.stored_usd > 0 ? r.stored_usd : undefined,
		trustStored: r.trust_stored === 1,
		effort: undefined,
		error: r.errors > 0,
		aborted: false,
		durationMs: r.duration_ms,
		agent: r.agent || undefined,
	};
}

/**
 * Prices every stored call again from its own tokens, then rebuilds the aggregates it changed; rows whose price
 * signature did not change are left as they are. Each page marks what it changed in `dirty` in its own transaction,
 * so an interrupted re-pricing still rolls up. Returns how many rows changed.
 */
export function repriceCalls(db: Database, book: PriceBook, now: number): number {
	const page = db.prepare(
		`SELECT rowid, harness, day, hour_key, session_key, call_key, ms, raw_provider, raw_model, kind, agent, speed_tier, geo, web_searches, stored_usd, trust_stored,
			uncached_input, cached_input, cache_write, cache_write_1h, output, reasoning, errors, duration_ms, price_sig
		 FROM calls WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`,
	);
	const update = db.prepare(
		`UPDATE calls SET provider = ?, model = ?, cost_input = ?, cost_output = ?, cost_cache_read = ?, cost_cache_write = ?, cost_total = ?,
			speed_premium = ?, cache_savings = ?, cost_source = ?, context_tier = ?, price_sig = ? WHERE rowid = ?`,
	);
	const dirty = db.prepare("INSERT OR IGNORE INTO dirty (kind, harness, value) VALUES (?, ?, ?)");
	let changed = 0;
	let after = 0;
	for (;;) {
		const rows = page.all(after) as StoredCall[];
		if (rows.length === 0) break;
		db.transaction(() => {
			for (const r of rows) {
				const priced = book.price(asCall(r));
				if (priced.sig === r.price_sig) continue;
				update.run(priced.vendor, priced.model, ...pricedColumns(priced), r.rowid);
				dirty.run("day", r.harness, r.day);
				dirty.run("hour", r.harness, r.hour_key);
				if (r.session_key) dirty.run("session", "", r.session_key);
				changed++;
			}
		})();
		after = rows[rows.length - 1]?.rowid ?? after;
	}
	rollupDirty(db, now);
	return changed;
}
