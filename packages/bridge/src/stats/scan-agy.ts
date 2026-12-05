import type { AgyConversation } from "./core/readers/agy";
import { type AgyConversationFiles, agyConversations, readAgyConversation } from "./core/readers/agy-db";
import { begin, fail, stampOf, statOf } from "./scan-common";
import type { ScanWriter } from "./scan-writer";
import { withReadOnly } from "./sqlite-read";
import type { StatsStore } from "./store";
import type { SourceProgress } from "./types";

type Retained = Array<{ input: number; cacheRead: number; output: number }>;

/**
 * One conversation as it now is: its database's calls (or, once the database is gone, the transcript's beyond those
 * the ledger kept from it), and a run linked to its parent for a sub-agent's conversation.
 */
async function readConversation(
	store: StatsStore,
	files: AgyConversationFiles,
	mtimeMs: number,
): Promise<AgyConversation> {
	if (files.db) {
		const db = files.db;
		return withReadOnly(db, (query) => readAgyConversation(query, files, mtimeMs, []));
	}
	const retained = store.db
		.prepare(
			"SELECT uncached_input AS input, cached_input AS cacheRead, output FROM calls WHERE source_id = (SELECT id FROM sources WHERE path = ?)",
		)
		.all(files.dbPath) as Retained;
	const known = retained.map((r) => ({ ...r, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0 }));
	return readAgyConversation(undefined, files, mtimeMs, known);
}

function writeConversation(writer: ScanWriter, path: string, id: string, read: AgyConversation): void {
	const sink = writer.sink(path, "antigravity", () => 0);
	writer.reset(sink.sourceId);
	const sessionKey = `antigravity:${id}`;
	for (const call of read.calls) {
		const afterCompaction = call.kind === "compaction";
		sink.turn({ harness: "antigravity", call, sessionKey, sessionId: id, cwd: read.cwd, afterCompaction });
	}
	if (!read.subagent || read.calls.length === 0) return;
	const ms = Math.min(...read.calls.map((c) => c.ms));
	sink.run({ harness: "antigravity", key: id, ms, sessionKey, agent: "subagent", failed: false });
	if (read.parentId) sink.link(sessionKey, `antigravity:${read.parentId}`);
}

/** Antigravity: a conversation re-read whole whenever its database, WAL or brain transcript changed. */
export async function scanAntigravity(
	roots: readonly string[],
	store: StatsStore,
	writer: ScanWriter,
	prog: SourceProgress,
): Promise<boolean> {
	const conversations = agyConversations(roots);
	begin(prog, conversations.length);
	let changed = false;
	const present = new Set<string>();
	for (const files of conversations) {
		const path = files.db ?? files.transcript;
		if (!path) continue;
		present.add(path);
		const stamp = `${stampOf(files.db)}|${stampOf(files.transcript)}`;
		const st = statOf(path);
		if (store.getCursor(path)?.guardHash === stamp || !st) continue;
		try {
			writeConversation(writer, path, files.id, await readConversation(store, files, st.mtimeMs));
			const { dev, ino, mtimeMs, size } = st;
			writer.cursor({
				path,
				harness: "antigravity",
				dev,
				ino,
				mtimeMs,
				size,
				offset: 0,
				guardHash: stamp,
				status: "live",
				parserState: "{}",
			});
			writer.flushIfFull();
			prog.parsedFiles++;
			prog.bytesRead += st.size;
			changed = true;
		} catch (error) {
			fail(prog, error);
		}
	}
	writer.flush();
	store.markMissingRetained("antigravity", present);
	prog.state = "fresh";
	return changed;
}
