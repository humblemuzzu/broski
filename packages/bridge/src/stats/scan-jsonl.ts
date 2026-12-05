import { stat } from "node:fs/promises";
import type { StatsHarness } from "../contract";
import type { ScanWriter } from "./scan-writer";
import type { SourceSink } from "./sources/sink";
import type { StatsStore } from "./store";
import { canResumeFile, streamJsonl, yieldSlice } from "./stream";
import type { SourceProgress } from "./types";

const SLICE_MS = 100;
const SLICE_BYTES = 16 * 1024 * 1024;

/** How a harness's JSONL files are read: a fresh state per file, a line at a time, resumable from its state. */
export interface JsonlReader<S> {
	init(path: string): S;
	line(state: S, buf: Buffer, sink: SourceSink): void;
	/** When the file's session began, for telling an original from a copy. */
	sessionStart(state: S): number;
}

interface Work {
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
	readonly mtimeMs: number;
	readonly size: number;
	readonly offset: number;
	readonly state: string | undefined;
	readonly known: boolean;
}

/** The files that changed since their cursor, each with where its read starts, newest first. */
async function planWork(
	files: readonly string[],
	store: StatsStore,
	signal?: AbortSignal,
): Promise<Work[] | undefined> {
	const work: Work[] = [];
	for (const path of files) {
		if (signal?.aborted) return undefined;
		const st = await stat(path).catch(() => undefined);
		if (!st) continue;
		const cursor = store.getCursor(path);
		const same = cursor !== undefined && cursor.dev === st.dev && cursor.ino === st.ino;
		if (same && cursor.status === "live" && cursor.mtimeMs === st.mtimeMs && cursor.size === st.size) continue;
		const resume =
			same && !path.endsWith(".zst") && (await canResumeFile(path, cursor.offset, st.size, cursor.guardHash));
		work.push({
			path,
			dev: st.dev,
			ino: st.ino,
			mtimeMs: st.mtimeMs,
			size: st.size,
			offset: resume ? cursor.offset : 0,
			state: resume ? cursor.parserState : undefined,
			known: cursor !== undefined,
		});
	}
	// Newest first, so the recent days are right within seconds of a cold start.
	return work.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Reads one file from its start offset; answers the bytes read, or undefined when the scan was stopped mid-file. */
async function readOne<S>(
	item: Work,
	harness: StatsHarness,
	reader: JsonlReader<S>,
	writer: ScanWriter,
	signal?: AbortSignal,
): Promise<number | undefined> {
	let state: S;
	try {
		state = item.state ? (JSON.parse(item.state) as S) : reader.init(item.path);
	} catch {
		state = reader.init(item.path);
	}
	const sink = writer.sink(item.path, harness, () => reader.sessionStart(state));
	if (item.offset === 0 && item.known) writer.reset(sink.sourceId);
	const res = await streamJsonl(item.path, item.offset, (line) => reader.line(state, line, sink), signal);
	if (signal?.aborted) return undefined;
	const { path, dev, ino, mtimeMs, size } = item;
	const parserState = JSON.stringify(state);
	writer.cursor({
		path,
		harness,
		dev,
		ino,
		mtimeMs,
		size,
		offset: res.offset,
		guardHash: res.guardHash,
		status: "live",
		parserState,
	});
	writer.flushIfFull();
	return res.bytesRead;
}

/**
 * Reads every changed file from where it was left. A file that cannot be resumed (replaced, shrunk, its last
 * read line changed) is read again from its first byte, and everything it produced before is dropped first, so
 * the rewrite of an unchanged transcript counts nothing twice.
 */
export async function scanJsonlFiles<S>(
	harness: StatsHarness,
	files: readonly string[],
	reader: JsonlReader<S>,
	store: StatsStore,
	writer: ScanWriter,
	prog: SourceProgress,
	signal?: AbortSignal,
): Promise<boolean> {
	Object.assign(prog, { files: files.length, parsedFiles: 0, bytesRead: 0, totalBytes: 0, problem: undefined });
	if (files.length === 0) return false;
	prog.state = "refreshing";
	const work = await planWork(files, store, signal);
	if (!work) return false;
	prog.totalBytes = work.reduce((n, w) => n + w.size - w.offset, 0);
	if (work.length > 50) prog.state = "indexing";
	let sliceStart = performance.now();
	let sliceBytes = 0;
	let changed = false;
	for (const item of work) {
		if (signal?.aborted) break;
		try {
			const bytes = await readOne(item, harness, reader, writer, signal);
			if (bytes === undefined) break;
			prog.parsedFiles++;
			prog.bytesRead += bytes;
			sliceBytes += bytes;
			changed = true;
		} catch (err) {
			prog.problem = err instanceof Error ? err.message.slice(0, 160) : String(err);
		}
		if (performance.now() - sliceStart >= SLICE_MS || sliceBytes >= SLICE_BYTES) {
			writer.flush();
			await yieldSlice(8);
			sliceStart = performance.now();
			sliceBytes = 0;
		}
	}
	writer.flush();
	if (!signal?.aborted) store.markMissingRetained(harness, new Set(files));
	prog.state = "fresh";
	return changed;
}
