import { statSync } from "node:fs";
import { dbStamp } from "./sqlite-read";
import type { SourceProgress } from "./types";

export function statOf(path: string): { size: number; mtimeMs: number; ino: number; dev: number } | undefined {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

/** A stamp of a database and its WAL, "-" when the file is absent. */
export function stampOf(path: string | undefined): string {
	if (!path) return "-";
	const st = statOf(path);
	return st ? dbStamp(st, statOf(`${path}-wal`)) : "-";
}

export function begin(prog: SourceProgress, files: number): void {
	prog.files = files;
	prog.parsedFiles = 0;
	prog.bytesRead = 0;
	prog.totalBytes = 0;
	prog.problem = undefined;
	prog.state = files > 0 ? "refreshing" : "fresh";
}

export function fail(prog: SourceProgress, error: unknown): void {
	prog.problem = error instanceof Error ? error.message.slice(0, 160) : String(error);
}
