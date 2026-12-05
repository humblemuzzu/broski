import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import type { StatsFingerprint, StatsHarness } from "../contract";
import type { Batch } from "./store-batch";
import { commitBatch, pendingResiduals, rollupDirty } from "./store-commit";
import { pruneHourly } from "./store-rollup";
import { SCHEMA, SCHEMA_VERSION, TABLES } from "./store-schema";
import { fnv1a, type SourceCursor } from "./types";

/**
 * The stats ledger. `calls` holds every call each source recorded, one row per (call, source); a call recorded by
 * several sources (a fork's copy, a resumed transcript) counts once, through the one row marked `best`. Re-reading
 * a source replaces its rows, so a rewrite, a restart or a second scanner can never count a call twice. The
 * day/hour/project/agent tables the queries read are derived from `calls` and rebuilt for what a batch touched.
 */
export class StatsStore {
	readonly db: Database;

	constructor(dbPath: string) {
		if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
		this.db = new Database(dbPath, { create: true });
		this.db.run("PRAGMA journal_mode = WAL");
		this.db.run("PRAGMA synchronous = NORMAL");
		this.db.run("PRAGMA cache_size = -8000");
		this.db.run("PRAGMA mmap_size = 0");
		this.db.run("PRAGMA temp_store = MEMORY");
		this.db.run("PRAGMA busy_timeout = 5000");
		this.migrate();
	}

	close(): void {
		this.db.close(false);
	}

	fingerprint(anchorPath: string): StatsFingerprint {
		let volumeId = "local";
		try {
			volumeId = String(statSync(anchorPath).dev);
		} catch {
			// The anchor does not exist yet: the host alone identifies the ledger.
		}
		return { hostId: fnv1a(hostname()), volumeId };
	}

	meta(key: string): string | undefined {
		return this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
	}

	setMeta(key: string, value: string): void {
		this.db.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
			key,
			value,
		]);
	}

	/** The source's row id, created on first sight; ids never change, so rows keep pointing at their source. */
	sourceId(path: string, harness: StatsHarness): number {
		const row = this.db.query<{ id: number }, [string]>("SELECT id FROM sources WHERE path = ?").get(path);
		if (row) return row.id;
		this.db.run(
			"INSERT INTO sources (path, harness, dev, ino, mtime_ms, size, offset, guard_hash, status, parser_state) VALUES (?, ?, 0, 0, 0, 0, 0, '', 'live', '')",
			[path, harness],
		);
		return this.db.query<{ id: number }, [string]>("SELECT id FROM sources WHERE path = ?").get(path)?.id ?? 0;
	}

	sourcePath(id: number): string | undefined {
		return this.db.query<{ path: string }, [number]>("SELECT path FROM sources WHERE id = ?").get(id)?.path;
	}

	getCursor(path: string): SourceCursor | undefined {
		const row = this.db
			.query<
				{
					path: string;
					harness: StatsHarness;
					dev: number;
					ino: number;
					mtime_ms: number;
					size: number;
					offset: number;
					guard_hash: string;
					status: "live" | "retained";
					parser_state: string;
				},
				[string]
			>(
				"SELECT path, harness, dev, ino, mtime_ms, size, offset, guard_hash, status, parser_state FROM sources WHERE path = ? AND size > 0",
			)
			.get(path);
		if (!row) return undefined;
		return {
			path: row.path,
			harness: row.harness,
			dev: row.dev,
			ino: row.ino,
			mtimeMs: row.mtime_ms,
			size: row.size,
			offset: row.offset,
			guardHash: row.guard_hash,
			status: row.status,
			parserState: row.parser_state,
		};
	}

	/** Sources gone from disk keep their calls: an agent pruning old transcripts must not erase the history. */
	markMissingRetained(harness: StatsHarness, present: ReadonlySet<string>): void {
		const rows = this.db
			.query<{ path: string }, [string]>("SELECT path FROM sources WHERE harness = ? AND status = 'live'")
			.all(harness);
		const missing = rows.filter((r) => !present.has(r.path));
		if (missing.length === 0) return;
		const stmt = this.db.prepare("UPDATE sources SET status = 'retained' WHERE path = ?");
		this.db.transaction(() => {
			for (const r of missing) stmt.run(r.path);
		})();
	}

	parentOf(harness: StatsHarness, child: string): string | undefined {
		return this.db
			.query<{ parent: string }, [string, string]>("SELECT parent FROM links WHERE harness = ? AND child = ?")
			.get(harness, child)?.parent;
	}

	/** Writes a batch; its aggregates follow at the next `rollup`. */
	commit(batch: Batch): void {
		commitBatch(this.db, batch);
	}

	rollup(now = Date.now()): void {
		rollupDirty(this.db, now);
	}

	/** Claude session keys whose ledger residual must be written again. */
	pendingResiduals(): string[] {
		return pendingResiduals(this.db);
	}

	/**
	 * Drops every row a harness's live sources produced, so the next scan re-reads them with the current parser. What
	 * the rows fed is marked dirty in the same transaction.
	 */
	resetHarness(harness: StatsHarness): void {
		this.db.transaction(() => {
			const live = "SELECT id FROM sources WHERE harness = ? AND status = 'live'";
			const mark = (what: string, table: string, also = "") =>
				this.db.run(
					`INSERT OR IGNORE INTO dirty (kind, harness, value) SELECT DISTINCT ${what} FROM ${table} WHERE source_id IN (${live})${also}`,
					[harness],
				);
			mark("'day', harness, day", "calls");
			mark("'hour', harness, hour_key", "calls");
			mark("'session', '', session_key", "calls", " AND session_key != ''");
			mark("'day', harness, day", "runs");
			for (const table of ["calls", "runs", "ledgers"])
				this.db.run(`DELETE FROM ${table} WHERE source_id IN (${live})`, [harness]);
			this.db.run(
				"UPDATE sources SET size = 0, offset = 0, guard_hash = '', parser_state = '' WHERE harness = ? AND status = 'live'",
				[harness],
			);
		})();
		rollupDirty(this.db, Date.now());
	}

	pruneOldHourly(now = Date.now()): void {
		pruneHourly(this.db, now);
	}

	shrinkMemory(): void {
		this.db.run("PRAGMA shrink_memory");
	}

	private migrate(): void {
		const hasMeta = this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
		const stored = hasMeta
			? this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
			: undefined;
		if (stored !== SCHEMA_VERSION) {
			this.db.transaction(() => {
				for (const table of TABLES) this.db.run(`DROP TABLE IF EXISTS ${table}`);
			})();
		}
		this.db.run(SCHEMA);
		this.db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", [SCHEMA_VERSION]);
	}
}
