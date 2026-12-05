import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { StatsHarness } from "../contract";
import {
	type OpencodeTree,
	opencodeDatabases,
	opencodeLegacyStamp,
	opencodeMessageIds,
	readOpencodeDb,
	readOpencodeLegacy,
} from "./core/readers/opencode-db";
import { begin, fail, stampOf, statOf } from "./scan-common";
import type { ScanWriter } from "./scan-writer";
import { parseGeminiSessionFile } from "./sources/gemini";
import { withReadOnly } from "./sqlite-read";
import type { StatsStore } from "./store";
import { walkFiles } from "./stream";
import type { SourceProgress } from "./types";

interface OpencodeCursorState {
	readonly watermark: number;
	readonly apart: string[];
}

/**
 * Replaces what `path` held for each tree with the tree as it now is: its sessions' calls, and a run per child
 * session. A fork's copy of its parent's call keeps a row of its own, under the fork; of the two, the best copy (the
 * older session's, when they are equal) counts, so the fork's takes over if the parent's goes.
 */
function writeTrees(writer: ScanWriter, path: string, sourceId: number, trees: readonly OpencodeTree[]): void {
	for (const tree of trees) {
		const sessionKey = `opencode:${tree.rootId}`;
		writer.clear({ harness: "opencode", sessionKey, sourceId });
		const sink = writer.sink(path, "opencode", () => tree.created);
		for (const session of tree.sessions) {
			const cwd = tree.dir || session.dir;
			for (const call of session.calls) {
				sink.turn({ harness: "opencode", call, sessionKey, sessionId: tree.rootId, cwd, afterCompaction: false });
			}
			if (session.agent) {
				sink.run({
					harness: "opencode",
					key: session.id,
					ms: session.created,
					sessionKey,
					agent: session.agent,
					failed: false,
				});
			}
		}
	}
}

/**
 * The JSON trees OpenCode left before SQLite, one source per OpenCode home. A message a database also holds is read
 * from the database only; if a database cannot be read, the trees wait for the next scan rather than risk a copy.
 */
async function scanOpencodeLegacy(
	home: string,
	dbs: readonly string[],
	store: StatsStore,
	writer: ScanWriter,
	apart: readonly string[],
): Promise<boolean> {
	const path = join(home, "legacy-json");
	const stamp = opencodeLegacyStamp(home);
	if (stamp === "none" || store.getCursor(path)?.guardHash === stamp) return false;
	const inDatabases = new Set<string>();
	try {
		for (const db of dbs) for (const id of await withReadOnly(db, opencodeMessageIds)) inDatabases.add(id);
	} catch {
		return false;
	}
	const st = statSync(home);
	const sink = writer.sink(path, "opencode", () => 0);
	writer.reset(sink.sourceId);
	writeTrees(writer, path, sink.sourceId, readOpencodeLegacy(home, apart, inDatabases));
	writer.cursor({
		path,
		harness: "opencode",
		dev: st.dev,
		ino: st.ino,
		mtimeMs: st.mtimeMs,
		size: 1,
		offset: 0,
		guardHash: stamp,
		status: "live",
		parserState: "{}",
	});
	writer.flush();
	return true;
}

function priorOf(parserState: string | undefined): OpencodeCursorState {
	if (!parserState) return { watermark: 0, apart: [] };
	try {
		const state = JSON.parse(parserState) as Partial<OpencodeCursorState>;
		return { watermark: state.watermark ?? 0, apart: state.apart ?? [] };
	} catch {
		return { watermark: 0, apart: [] };
	}
}

/** One database's changed trees; answers the models it has seen reporting reasoning beside output. */
async function scanOpencodeDb(
	path: string,
	store: StatsStore,
	writer: ScanWriter,
	prog: SourceProgress,
): Promise<{ changed: boolean; apart: readonly string[] }> {
	const st = statOf(path);
	if (!st) return { changed: false, apart: [] };
	const stamp = stampOf(path);
	const cursor = store.getCursor(path);
	const replaced = cursor !== undefined && (cursor.ino !== st.ino || cursor.dev !== st.dev);
	const prior = priorOf(replaced ? undefined : cursor?.parserState);
	if (cursor?.guardHash === stamp) return { changed: false, apart: prior.apart };
	try {
		const read = await withReadOnly(path, (query) => readOpencodeDb(query, prior.watermark, prior.apart, Date.now()));
		const sink = writer.sink(path, "opencode", () => 0);
		if (replaced) writer.reset(sink.sourceId);
		writeTrees(writer, path, sink.sourceId, read?.trees ?? []);
		const state: OpencodeCursorState = {
			watermark: read?.watermark ?? prior.watermark,
			apart: read?.apart ?? prior.apart,
		};
		writer.cursor({
			path,
			harness: "opencode",
			dev: st.dev,
			ino: st.ino,
			mtimeMs: st.mtimeMs,
			size: st.size,
			offset: 0,
			guardHash: stamp,
			status: "live",
			parserState: JSON.stringify(state),
		});
		writer.flush();
		prog.parsedFiles++;
		prog.bytesRead += st.size;
		return { changed: true, apart: state.apart };
	} catch (error) {
		fail(prog, error);
		return { changed: false, apart: prior.apart };
	}
}

/**
 * OpenCode: the session trees changed since the last read, each re-read whole. A replaced database (new inode)
 * is read from scratch. A read that fails keeps the old watermark, so nothing is skipped.
 */
export async function scanOpencode(
	home: string,
	store: StatsStore,
	writer: ScanWriter,
	prog: SourceProgress,
): Promise<boolean> {
	const dbs = opencodeDatabases(home);
	begin(prog, dbs.length);
	let changed = false;
	const apart = new Set<string>();
	for (const path of dbs) {
		const out = await scanOpencodeDb(path, store, writer, prog);
		changed ||= out.changed;
		for (const model of out.apart) apart.add(model);
	}
	if (await scanOpencodeLegacy(home, dbs, store, writer, [...apart])) changed = true;
	prog.state = "fresh";
	return changed;
}

/** gemini-cli (`~/.gemini/tmp/<project>/chats/*.json`) rewrites a session file whole: a changed file replaces what it held. */
export async function scanGemini(
	root: string,
	store: StatsStore,
	writer: ScanWriter,
	prog: SourceProgress,
): Promise<boolean> {
	const harness: StatsHarness = "gemini";
	if (!existsSync(root)) {
		begin(prog, 0);
		return false;
	}
	const files = await walkFiles([root], (f) => f.includes("/chats/") && f.endsWith(".json"));
	begin(prog, files.length);
	let changed = false;
	for (const path of files) {
		const st = statOf(path);
		if (!st) continue;
		const cursor = store.getCursor(path);
		if (cursor && cursor.size === st.size && cursor.mtimeMs === st.mtimeMs) continue;
		const sink = writer.sink(path, harness, () => 0);
		writer.reset(sink.sourceId);
		parseGeminiSessionFile(sink);
		writer.cursor({
			path,
			harness,
			dev: st.dev,
			ino: st.ino,
			mtimeMs: st.mtimeMs,
			size: st.size,
			offset: st.size,
			guardHash: "",
			status: "live",
			parserState: "{}",
		});
		writer.flushIfFull();
		prog.parsedFiles++;
		changed = true;
	}
	writer.flush();
	store.markMissingRetained(harness, new Set(files));
	prog.state = "fresh";
	return changed;
}
