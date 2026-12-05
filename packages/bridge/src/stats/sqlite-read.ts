import { Database } from "bun:sqlite";
import { immutableUri, readTarget, type SqlQuery } from "./core/sqlite";

/**
 * Opens another program's SQLite database without writing to it (see `readTarget`). A live database whose WAL
 * index cannot be read falls back to the file as last checkpointed, the best consistent read left.
 */
export function openReadOnly(path: string): Database {
	if (readTarget(path) === path) {
		try {
			const db = new Database(path, { readonly: true });
			db.run("PRAGMA busy_timeout = 1000");
			db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
			return db;
		} catch {
			// Fall through to the immutable read.
		}
	}
	return new Database(immutableUri(path), { readonly: true });
}

/** Runs `read` against a read-only connection to `path`, closed afterwards. */
export async function withReadOnly<T>(path: string, read: (query: SqlQuery) => Promise<T>): Promise<T> {
	const db = openReadOnly(path);
	try {
		return await read(async (sql) => db.query(sql).all() as Array<Record<string, unknown>>);
	} finally {
		db.close(false);
	}
}

/** A stamp that changes whenever the database or its WAL does. */
export function dbStamp(
	stat: { size: number; mtimeMs: number; ino: number },
	wal: { size: number; mtimeMs: number } | undefined,
): string {
	return `${stat.ino}:${stat.size}:${stat.mtimeMs}${wal ? `:${wal.size}:${wal.mtimeMs}` : ""}`;
}
