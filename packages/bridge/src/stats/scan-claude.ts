import { existsSync, statSync } from "node:fs";
import {
	type ClaudeLedger,
	claudeLedgerResidual,
	claudeStatsArchive,
	type LedgerTotals,
	largestLedger,
	ledgerModelKey,
	sumTotals,
} from "./core/readers/claude";
import type { ScanWriter } from "./scan-writer";
import type { StatsStore } from "./store";

/** Claude Code's `stats-cache.json`: re-read whole when it changes, for the days before the first transcript. */
export function scanClaudeArchive(path: string, store: StatsStore, writer: ScanWriter): boolean {
	if (!existsSync(path)) return false;
	const st = statSync(path);
	const cursor = store.getCursor(path);
	if (cursor && cursor.size === st.size && cursor.mtimeMs === st.mtimeMs) return false;
	const sink = writer.sink(path, "claude", () => 0);
	writer.reset(sink.sourceId);
	writer.flush();
	const firstDay = store.db
		.query<{ d: string | null }, [number]>(
			"SELECT MIN(day) AS d FROM calls WHERE harness = 'claude' AND source_id != ?",
		)
		.get(sink.sourceId)?.d;
	for (const call of claudeStatsArchive(path, firstDay ?? undefined)) {
		sink.turn({ harness: "claude", call, sessionKey: "", sessionId: "", cwd: "", afterCompaction: false });
	}
	writer.cursor({
		path,
		harness: "claude",
		dev: st.dev,
		ino: st.ino,
		mtimeMs: st.mtimeMs,
		size: st.size,
		offset: st.size,
		guardHash: "",
		status: "live",
		parserState: "{}",
	});
	writer.flush();
	return true;
}

type LedgerRow = { source_id: number; models: string; cwd: string };
type TranscriptRow = LedgerTotals & { model: string; last: number };

/**
 * The ledger residual of every session marked as needing one (the mark is committed with whatever changed the
 * session, so an interrupted scan leaves it for the next): what the session's largest `cost-state` holds beyond its
 * transcript calls, written as its `ledger` calls, dated at its last transcript call.
 */
export function scanClaudeResiduals(store: StatsStore, writer: ScanWriter): boolean {
	writer.flush();
	const pending = store.pendingResiduals();
	if (pending.length === 0) return false;
	const ledgersOf = store.db.prepare(
		"SELECT source_id, models, cwd FROM ledgers WHERE harness = 'claude' AND session_id = ?",
	);
	const transcriptOf = store.db.prepare(
		`SELECT raw_model AS model, SUM(uncached_input) AS input, SUM(output) AS output, SUM(cached_input) AS cacheRead, SUM(cache_write) AS cacheWrite,
			SUM(cache_write_1h) AS cacheWrite1h, SUM(web_searches) AS webSearches, MAX(ms) AS last
		 FROM calls WHERE harness = 'claude' AND session_key = ? AND best = 1 AND kind != 'ledger' GROUP BY raw_model`,
	);
	for (const sessionKey of pending) {
		const sessionId = sessionKey.slice("claude:".length);
		writer.clear({ harness: "claude", sessionKey, kind: "ledger" });
		const rows = ledgersOf.all(sessionId) as LedgerRow[];
		writeResidual(store, writer, sessionKey, rows, transcriptOf.all(sessionKey) as TranscriptRow[]);
		writer.residualWritten(sessionKey);
	}
	writer.flush();
	return true;
}

function writeResidual(
	store: StatsStore,
	writer: ScanWriter,
	sessionKey: string,
	rows: readonly LedgerRow[],
	transcript: readonly TranscriptRow[],
): void {
	const sessionId = sessionKey.slice("claude:".length);
	const ledgers: ClaudeLedger[] = rows.map((r) => ({ sessionId, models: JSON.parse(r.models) }));
	const ledger = largestLedger(ledgers);
	const row = ledger ? rows[ledgers.indexOf(ledger)] : undefined;
	const path = row ? store.sourcePath(row.source_id) : undefined;
	if (!ledger || !row || !path) return;
	const totals = new Map<string, LedgerTotals>();
	let last = 0;
	for (const t of transcript) {
		const key = ledgerModelKey(t.model);
		totals.set(key, sumTotals(totals.get(key), t));
		last = Math.max(last, t.last);
	}
	if (last === 0) return;
	const sink = writer.sink(path, "claude", () => 0);
	for (const call of claudeLedgerResidual(ledger, totals, last)) {
		sink.turn({ harness: "claude", call, sessionKey, sessionId, cwd: row.cwd, afterCompaction: false });
	}
}
