import type { Database } from "bun:sqlite";
import type { PricedCall } from "./core/prices/types";
import { add, type CallRow, type LedgerRow, type RunRow, type Tracker } from "./store-batch";
import type { SourceCursor } from "./types";

type Occurrence = { source_id: number; day: string; hour_key: string; session_key: string; best: number };

const CALL_COLUMNS = [
	"harness",
	"call_key",
	"source_id",
	"ms",
	"day",
	"hour_key",
	"session_key",
	"session_start_ms",
	"project_id",
	"project_name",
	"raw_provider",
	"raw_model",
	"provider",
	"model",
	"kind",
	"agent",
	"speed_tier",
	"geo",
	"web_searches",
	"stored_usd",
	"trust_stored",
	"uncached_input",
	"cached_input",
	"cache_write",
	"cache_write_1h",
	"output",
	"reasoning",
	"cost_input",
	"cost_output",
	"cost_cache_read",
	"cost_cache_write",
	"cost_total",
	"speed_premium",
	"cache_savings",
	"cost_source",
	"context_tier",
	"price_sig",
	"turns",
	"errors",
	"duration_ms",
	"busts",
	"idle_busts",
	"bust_cost",
	"best",
] as const;

const UPSERT_CALL = `INSERT INTO calls (${CALL_COLUMNS.join(", ")}) VALUES (${CALL_COLUMNS.map(() => "?").join(", ")})
	ON CONFLICT(harness, call_key, source_id, session_key) DO UPDATE SET ${CALL_COLUMNS.slice(3)
		.map((c) => `${c} = excluded.${c}`)
		.join(", ")}`;

/** Contract cost sources: an agent-recorded price, a computed one, or none. */
function costSource(priced: PricedCall): string {
	if (priced.source === "stored") return "provider_reported";
	if (priced.source === "unpriced") return "unpriced";
	return "api_estimate";
}

/** The row's priced columns, in `CALL_COLUMNS` order from `cost_input`. */
export function pricedColumns(
	p: PricedCall,
): [number, number, number, number, number, number, number, string, string, string] {
	return [
		p.cost.input,
		p.cost.output,
		p.cost.cacheRead,
		p.cost.cacheWrite,
		p.cost.total,
		p.speedPremium,
		p.cacheSavings,
		costSource(p),
		String(p.tierFrom),
		p.sig,
	];
}

/** A call's values in `CALL_COLUMNS` order. */
function callValues(c: CallRow, best: boolean): Array<string | number> {
	const k = c.tokens;
	return [
		c.harness,
		c.key,
		c.sourceId,
		c.ms,
		c.day,
		c.hourKey,
		c.sessionKey,
		c.sessionStartMs,
		c.projectId,
		c.projectName,
		c.rawProvider,
		c.rawModel,
		c.priced.vendor,
		c.priced.model,
		c.kind,
		c.agent,
		c.speed,
		c.geo,
		c.webSearches,
		c.storedUsd,
		c.trustStored ? 1 : 0,
		k.input,
		k.cacheRead,
		k.cacheWrite,
		k.cacheWrite1h,
		k.output,
		k.reasoning,
		...pricedColumns(c.priced),
		c.turns,
		c.errors,
		c.durationMs,
		c.busts,
		c.idleBusts,
		c.bustCost,
		best ? 1 : 0,
	];
}

export function writeCursors(db: Database, cursors: readonly SourceCursor[]): void {
	const stmt = db.prepare(
		`INSERT INTO sources (path, harness, dev, ino, mtime_ms, size, offset, guard_hash, status, parser_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET harness = excluded.harness, dev = excluded.dev, ino = excluded.ino, mtime_ms = excluded.mtime_ms,
		   size = excluded.size, offset = excluded.offset, guard_hash = excluded.guard_hash, status = excluded.status, parser_state = excluded.parser_state`,
	);
	for (const c of cursors)
		stmt.run(c.path, c.harness, c.dev, c.ino, c.mtimeMs, c.size, c.offset, c.guardHash, c.status, c.parserState);
}

/**
 * Upserts each call, one row per source and session: a call another source holds, or another session of the same
 * source (a fork's copy in one database), has its best copy chosen again once the batch is in.
 */
export function writeCalls(db: Database, calls: readonly CallRow[], t: Tracker): void {
	const occurrences = db.prepare(
		"SELECT source_id, day, hour_key, session_key, best FROM calls WHERE harness = ? AND call_key = ?",
	);
	const upsert = db.prepare(UPSERT_CALL);
	for (const c of calls) {
		const rows = occurrences.all(c.harness, c.key) as Occurrence[];
		const others = rows.filter((r) => r.source_id !== c.sourceId || r.session_key !== c.sessionKey);
		for (const r of rows) t.place(c.harness, r.day, r.hour_key, r.session_key);
		t.place(c.harness, c.day, c.hourKey, c.sessionKey);
		if (others.length > 0) t.recheck(c.harness, c.key);
		upsert.run(...callValues(c, others.length === 0));
	}
}

export function writeRuns(db: Database, runs: readonly RunRow[], t: Tracker): void {
	const stmt = db.prepare(
		`INSERT INTO runs (harness, run_key, source_id, ms, day, session_key, agent, failed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(harness, run_key, source_id) DO UPDATE SET ms = excluded.ms, day = excluded.day, session_key = excluded.session_key, agent = excluded.agent, failed = excluded.failed`,
	);
	for (const r of runs) {
		stmt.run(r.harness, r.key, r.sourceId, r.ms, r.day, r.sessionKey, r.agent, r.failed ? 1 : 0);
		add(t.days, r.harness, r.day);
	}
}

/** One ledger per session per source: a resumed or forked copy of a session file carries its own. */
export function writeLedgers(db: Database, ledgers: readonly LedgerRow[], t: Tracker): void {
	const stmt = db.prepare(
		`INSERT INTO ledgers (harness, session_id, source_id, models, cwd) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(harness, session_id, source_id) DO UPDATE SET models = excluded.models, cwd = excluded.cwd`,
	);
	for (const l of ledgers) {
		stmt.run(l.harness, l.sessionId, l.sourceId, l.models, l.cwd);
		t.residuals.add(`${l.harness}:${l.sessionId}`);
	}
}
