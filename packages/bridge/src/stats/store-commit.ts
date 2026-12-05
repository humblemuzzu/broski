import type { Database } from "bun:sqlite";
import type { StatsHarness } from "../contract";
import type { CallKind } from "./core/call";
import { add, type Batch, Tracker } from "./store-batch";
import { rollupDays, rollupHours, rollupSessions } from "./store-rollup";
import { writeCalls, writeCursors, writeLedgers, writeRuns } from "./store-write";

const AGGREGATE_KINDS = "('day', 'hour', 'session')";

/**
 * Writes a batch in one transaction and leaves its aggregates to `rollupDirty`: a cold scan commits thousands of
 * batches into the same busy days, and rebuilding those days after each would cost the square of the history. What
 * the batch touched is recorded in `dirty` by the same transaction, so a crash before the rollup loses nothing; so
 * are the Claude sessions whose ledger residual must be recomputed, until a batch writes it.
 */
export function commitBatch(db: Database, batch: Batch): void {
	const t = new Tracker();
	db.transaction(() => {
		for (const sourceId of batch.resets) dropSource(db, sourceId, t);
		for (const c of batch.clears) clearSession(db, c.harness, c.sessionKey, c.sourceId, c.kind, t);
		writeCursors(db, batch.cursors);
		writeCalls(db, batch.calls, t);
		writeRuns(db, batch.runs, t);
		for (const l of batch.links) link(db, l.harness, l.child, l.parent, t);
		writeLedgers(db, batch.ledgers, t);
		pickBest(db, t);
		markDirty(db, t);
		const done = db.prepare("DELETE FROM dirty WHERE kind = 'residual' AND value = ?");
		for (const sessionKey of batch.residuals) done.run(sessionKey);
	})();
}

function markDirty(db: Database, t: Tracker): void {
	const dirty = db.prepare("INSERT OR IGNORE INTO dirty (kind, harness, value) VALUES (?, ?, ?)");
	for (const [harness, days] of t.days) for (const day of days) dirty.run("day", harness, day);
	for (const [harness, hours] of t.hours) for (const hour of hours) dirty.run("hour", harness, hour);
	for (const session of t.sessions) dirty.run("session", "", session);
	for (const session of t.residuals) dirty.run("residual", "claude", session);
}

/** The Claude sessions whose ledger residual is out of date, oldest mark first. */
export function pendingResiduals(db: Database): string[] {
	return db
		.query<{ value: string }, []>("SELECT value FROM dirty WHERE kind = 'residual' ORDER BY rowid")
		.all()
		.map((r) => r.value);
}

/** Rebuilds the aggregates of everything committed since the last rollup, and forgets it in the same transaction. */
export function rollupDirty(db: Database, now: number): void {
	const rows = db
		.query<{ kind: string; harness: StatsHarness; value: string }, []>(
			`SELECT kind, harness, value FROM dirty WHERE kind IN ${AGGREGATE_KINDS}`,
		)
		.all();
	if (rows.length === 0) return;
	const days = new Map<StatsHarness, Set<string>>();
	const hours = new Map<StatsHarness, Set<string>>();
	const sessions = new Set<string>();
	for (const r of rows) {
		if (r.kind === "day") add(days, r.harness, r.value);
		else if (r.kind === "hour") add(hours, r.harness, r.value);
		else sessions.add(r.value);
	}
	db.transaction(() => {
		rollupDays(db, days);
		rollupHours(db, hours, now);
		rollupSessions(db, sessions);
		db.run(`DELETE FROM dirty WHERE kind IN ${AGGREGATE_KINDS}`);
	})();
}

type Placed = {
	harness: StatsHarness;
	call_key: string;
	day: string;
	hour_key: string;
	session_key: string;
	best: number;
};

function forget(t: Tracker, rows: readonly Placed[]): void {
	for (const r of rows) {
		t.place(r.harness, r.day, r.hour_key, r.session_key);
		if (r.best) t.recheck(r.harness, r.call_key);
	}
}

function dropSource(db: Database, sourceId: number, t: Tracker): void {
	const placed = "SELECT harness, call_key, day, hour_key, session_key, best FROM calls WHERE source_id = ?";
	forget(t, db.query<Placed, [number]>(placed).all(sourceId));
	const runs = "SELECT DISTINCT harness, day FROM runs WHERE source_id = ?";
	for (const r of db.query<{ harness: StatsHarness; day: string }, [number]>(runs).all(sourceId))
		add(t.days, r.harness, r.day);
	for (const r of db
		.query<{ harness: StatsHarness; session_id: string }, [number]>(
			"SELECT harness, session_id FROM ledgers WHERE source_id = ?",
		)
		.all(sourceId))
		t.residuals.add(`${r.harness}:${r.session_id}`);
	for (const table of ["calls", "runs", "ledgers"]) db.run(`DELETE FROM ${table} WHERE source_id = ?`, [sourceId]);
}

function clearSession(
	db: Database,
	harness: StatsHarness,
	sessionKey: string,
	sourceId: number | undefined,
	kind: CallKind | undefined,
	t: Tracker,
): void {
	const args: Array<string | number> = [harness, sessionKey];
	let where = "harness = ? AND session_key = ?";
	if (sourceId !== undefined) {
		where += " AND source_id = ?";
		args.push(sourceId);
	}
	if (kind) {
		where += " AND kind = ?";
		args.push(kind);
	}
	const placed = `SELECT harness, call_key, day, hour_key, session_key, best FROM calls WHERE ${where}`;
	forget(t, db.query<Placed, Array<string | number>>(placed).all(...args));
	db.run(`DELETE FROM calls WHERE ${where}`, args);
	if (kind) return;
	for (const r of db
		.query<{ day: string }, Array<string | number>>(`SELECT DISTINCT day FROM runs WHERE ${where}`)
		.all(...args))
		add(t.days, harness, r.day);
	db.run(`DELETE FROM runs WHERE ${where}`, args);
}

/** Moves a child session's rows under its parent; later rows of the child are written under the parent directly. */
function link(db: Database, harness: StatsHarness, child: string, parent: string, t: Tracker): void {
	if (child === parent) return;
	db.run(
		"INSERT INTO links (harness, child, parent) VALUES (?, ?, ?) ON CONFLICT(harness, child) DO UPDATE SET parent = excluded.parent",
		[harness, child, parent],
	);
	const moved = db
		.query<{ call_key: string; day: string; hour_key: string }, [string, string]>(
			"SELECT call_key, day, hour_key FROM calls WHERE harness = ? AND session_key = ?",
		)
		.all(harness, child);
	if (moved.length === 0) return;
	for (const r of moved) {
		t.place(harness, r.day, r.hour_key, parent);
		t.recheck(harness, r.call_key);
	}
	t.sessions.add(child);
	db.run("UPDATE OR REPLACE calls SET session_key = ? WHERE harness = ? AND session_key = ?", [parent, harness, child]);
	db.run("UPDATE runs SET session_key = ? WHERE harness = ? AND session_key = ?", [parent, harness, child]);
}

/** Of a call's copies, the one with the most output (a finished stream), then the most tokens, then the oldest session's. */
function pickBest(db: Database, t: Tracker): void {
	const clear = db.prepare("UPDATE calls SET best = 0 WHERE harness = ? AND call_key = ? AND best = 1");
	const choose = db.prepare(
		`UPDATE calls SET best = 1 WHERE rowid = (
			SELECT rowid FROM calls WHERE harness = ? AND call_key = ?
			ORDER BY output DESC, (uncached_input + cached_input + cache_write + output) DESC, session_start_ms ASC, source_id ASC LIMIT 1)`,
	);
	const placed = db.prepare("SELECT day, hour_key, session_key FROM calls WHERE harness = ? AND call_key = ?");
	for (const [harness, keys] of t.keys) {
		for (const key of keys) {
			clear.run(harness, key);
			choose.run(harness, key);
			for (const r of placed.all(harness, key) as Array<{ day: string; hour_key: string; session_key: string }>) {
				t.place(harness, r.day, r.hour_key, r.session_key);
			}
		}
	}
}
