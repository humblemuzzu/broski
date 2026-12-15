/**
 * Reads a Pi session file without writing it: LF-split line spans, the header, each entry by its
 * byte span, migration in memory, and the branch to a leaf walked with a visited set.
 */

import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { MAX_ID_CHARS } from "../../../contract";
import type { EntryRecords } from "../broski-entries";
import { isUsableEntryId } from "../ids";
import { CURRENT_SESSION_VERSION, type SessionEntry, type SessionHeader } from "./entries";
import { asRecord, type LineKind, parseJson, stringOf } from "./entry-line";
import { IndexMemo, type LineFacts, lineFacts } from "./index-memo";
import {
	type LineReader,
	type LineVisitor,
	readText,
	type ScannedLine,
	type ScanSignal,
	scanLines,
} from "./line-scanner";
import { isSessionEntry, positionalId, toCurrentVersion } from "./migration";
import { openRegularFile } from "./open-file";

/** A file's identity at one moment; an index read at another stamp is stale. */
export interface FileStamp {
	readonly size: number;
	readonly mtimeMs: number;
	readonly ino: number;
	readonly ctimeMs: number;
}

export function stampOf(stats: FileStamp): FileStamp {
	return { size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, ctimeMs: stats.ctimeMs };
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
	return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.ctimeMs === b.ctimeMs;
}

/** Where one entry's line lies in the file. */
export interface EntrySpan {
	readonly entryId: string;
	readonly parentId: string | null;
	readonly type: string;
	/** A message's role when the line's first bytes say it. */
	readonly role: string | undefined;
	/** The entry's index among the file's parsed lines, the header being 0. */
	readonly ordinal: number;
	readonly offset: number;
	readonly length: number;
}

/** One pass over a file: its header and every readable entry line, in file order. */
export interface SessionFileIndex {
	readonly path: string;
	readonly stamp: FileStamp;
	readonly header: SessionHeader;
	/** The header's `version`, 1 when it names none. Below 3 the entries are migrated in memory on read. */
	readonly version: number;
	/** Where the header line ends; an append never moves it, Pi's rewrite of an old file does. */
	readonly headerEnd: number;
	readonly entries: readonly EntrySpan[];
	readonly byId: ReadonlyMap<string, number>;
	/** What the bridge's records in the file say about an entry, by the entry's id (`broski-entries.ts`). */
	readonly records: ReadonlyMap<string, EntryRecords>;
}

/**
 * Past this many entries a file is refused instead of indexed, so one session cannot make the index hold hundreds
 * of megabytes of spans (one costs about 200 bytes).
 */
export const MAX_INDEXED_ENTRIES = 1_000_000;

/**
 * The header a line holds, as Pi reads it (`parseSessionEntryLine` and `parseSessionHeaderCandidate`, pi-coding-agent
 * 1.10.0 `dist/core/session-manager.js:316-326, 380-389`): undefined for a line Pi skips, one that is blank, malformed
 * or a JSON value that is false (`null`, `0`, `""`); null for a first entry that is not a session header, which ends
 * the search.
 */
function parseHeader(text: string): SessionHeader | null | undefined {
	const value = parseJson(text);
	if (!value) return undefined;
	const record = asRecord(value);
	if (record === undefined) return null;
	const id = stringOf(record.id);
	if (record.type !== "session" || id === undefined || id.length === 0 || id.length > MAX_ID_CHARS) return null;
	return {
		type: "session",
		id,
		timestamp: stringOf(record.timestamp) ?? "",
		cwd: stringOf(record.cwd) ?? "",
		...versionOf(record.version),
		...(typeof record.parentSession === "string" && { parentSession: record.parentSession }),
	};
}

/**
 * The version Pi's migration acts on. It compares the header's value with `<` and `>=` (`migrateToCurrentVersion`,
 * pi-coding-agent 1.10.0 `dist/core/session-manager.js:75-85`), which convert it as `Number()` does: `"2"` is 2, and a
 * value that converts to no number passes neither test, so nothing is migrated, as for the current version.
 */
function versionOf(value: unknown): { version?: number } {
	if (value === undefined || value === null) return {};
	const version = Number(value);
	return { version: Number.isNaN(version) ? CURRENT_SESSION_VERSION : version };
}

/**
 * The header of the file open as `handle`; undefined when the file is not a Pi session. It is the first line Pi does not
 * skip, wherever it lies, as Pi's session list (`buildSessionInfo`, `:497-521`) and its open (`:1367-1384`, which
 * falls back to the whole file past its 1 MiB bounded scan) find it; only `findById` and `findMostRecentSession` give up
 * at `MAX_SESSION_HEADER_SCAN_BYTES` (`:309, 432-441`), and the bridge finds a session as the list does.
 */
export async function readHeader(handle: FileHandle, size: number): Promise<SessionHeader | undefined> {
	let found: SessionHeader | undefined;
	await scanLines(handle, 0, size, async (line) => {
		const parsed = await headerOfLine(handle, line);
		if (parsed === undefined) return undefined;
		found = parsed ?? undefined;
		return "stop";
	});
	return found;
}

/** `parseHeader` of a line; null for a line too long to read, which is no header. */
async function headerOfLine(
	handle: FileHandle,
	line: ScannedLine,
	read: LineReader = readText,
): Promise<SessionHeader | null | undefined> {
	const text = await read(handle, line.offset, line.length);
	return text === undefined ? null : parseHeader(text);
}

class SpanIndexer {
	header: SessionHeader | undefined;
	version = 3;
	headerEnd = 0;
	readonly entries: EntrySpan[] = [];
	readonly records = new Map<string, EntryRecords>();
	tooMany = false;
	/** The last entry, when its whole line was parsed. */
	parsedLast: EntrySpan | undefined;
	private ordinal = 0;

	constructor(
		private readonly handle: FileHandle,
		private readonly path: string,
		private readonly stats: Stats,
		private readonly memo: IndexMemo,
		private readonly maxEntries = MAX_INDEXED_ENTRIES,
	) {}

	readonly visit: LineVisitor = async (line) => {
		if (this.header === undefined) return this.visitHeader(line);
		const { kind, found, json } = await this.factsOf(line);
		if (kind === undefined) return undefined;
		this.ordinal += 1;
		const span = this.spanOf(kind, line);
		if (span !== undefined) {
			this.entries.push(span);
			this.parsedLast = json ? span : undefined;
		}
		if (found !== undefined) this.records.set(found.entryId, { ...this.records.get(found.entryId), ...found.records });
		if (this.entries.length <= this.maxEntries) return undefined;
		this.tooMany = true;
		return "stop";
	};

	private factsOf(line: ScannedLine): Promise<LineFacts> {
		const find = () => lineFacts(this.handle, line, this.memo.read);
		if (line.terminated) return find();
		return this.memo.unterminated.value(this.handle, this.path, this.stats, line, find);
	}

	private async visitHeader(line: ScannedLine): Promise<ScanSignal> {
		const parsed = await (line.terminated
			? headerOfLine(this.handle, line)
			: this.memo.headers.value(this.handle, this.path, this.stats, line, () =>
					headerOfLine(this.handle, line, this.memo.read),
				));
		if (parsed === null) return "stop";
		if (parsed === undefined) return undefined;
		this.header = parsed;
		this.headerEnd = line.offset + line.length;
		this.version = parsed.version ?? 1;
		return undefined;
	}

	private spanOf(kind: LineKind, line: ScannedLine): EntrySpan | undefined {
		if (kind.type === "session") return undefined;
		const entryId = this.version < 2 ? positionalId(this.ordinal) : kind.id;
		if (entryId === undefined || !isUsableEntryId(entryId)) return undefined;
		const parentId =
			this.version < 2 ? (this.ordinal > 1 ? positionalId(this.ordinal - 1) : null) : (kind.parentId ?? null);
		return {
			entryId,
			parentId,
			type: kind.type,
			role: kind.role,
			ordinal: this.ordinal,
			offset: line.offset,
			length: line.length,
		};
	}
}

/**
 * Undefined for a missing file, an empty one, or one whose first line is not a Pi session header; `too_large` past
 * `MAX_INDEXED_ENTRIES`. A last line with no `\n` is an entry only when it is complete JSON, so a writer mid-append
 * never shows a torn entry; nor does a last line a crash tore and Pi later ended with `\n` (`torn-tail.ts`). `memo`
 * keeps what such last lines were found to be across builds (`index-memo.ts`).
 */
export async function indexSessionFile(
	path: string,
	memo = new IndexMemo(),
	maxEntries = MAX_INDEXED_ENTRIES,
): Promise<SessionFileIndex | "too_large" | undefined> {
	const handle = await openRegularFile(path);
	if (handle === undefined) return undefined;
	try {
		const stats = await handle.stat();
		if (stats.size === 0) return undefined;
		const indexer = new SpanIndexer(handle, path, stats, memo, maxEntries);
		await scanLines(handle, 0, stats.size, indexer.visit);
		if (indexer.tooMany) return "too_large";
		await memo.tails.drop(handle, path, stats, indexer.entries, indexer.parsedLast);
		return indexer.header === undefined ? undefined : fileIndex(path, stats, indexer, indexer.header);
	} finally {
		await handle.close();
	}
}

function fileIndex(path: string, stats: FileStamp, indexer: SpanIndexer, header: SessionHeader): SessionFileIndex {
	const byId = new Map<string, number>();
	indexer.entries.forEach((span, position) => {
		byId.set(span.entryId, position);
	});
	return {
		path,
		stamp: stampOf(stats),
		header,
		version: indexer.version,
		headerEnd: indexer.headerEnd,
		entries: indexer.entries,
		byId,
		records: indexer.records,
	};
}

/**
 * The entries at `spans`, parsed and migrated, aligned with `spans`: undefined for a line that no longer
 * parses, whose id is no longer the span's (the file changed under the index), or whose type is not one Pi writes.
 */
export async function readEntries(
	index: SessionFileIndex,
	spans: readonly EntrySpan[],
): Promise<(SessionEntry | undefined)[]> {
	if (spans.length === 0) return [];
	const handle = await openRegularFile(index.path);
	if (handle === undefined) return spans.map(() => undefined);
	try {
		const entries: (SessionEntry | undefined)[] = [];
		for (const span of spans) entries.push(await entryAt(handle, index, span));
		return entries;
	} finally {
		await handle.close();
	}
}

async function entryAt(
	handle: FileHandle,
	index: SessionFileIndex,
	span: EntrySpan,
): Promise<SessionEntry | undefined> {
	const text = await readText(handle, span.offset, span.length);
	const value = text === undefined ? undefined : parseJson(text);
	if (!isSessionEntry(value) || value.type !== span.type) return undefined;
	if (index.version >= 2 && value.id !== span.entryId) return undefined;
	return toCurrentVersion(index.version, span.ordinal, value);
}

/** The entries from the root to `leafEntryId`, oldest first; a parent cycle or a missing parent ends the walk. */
export function branchTo(index: SessionFileIndex, leafEntryId: string | null): EntrySpan[] {
	const branch: EntrySpan[] = [];
	const seen = new Set<number>();
	let position = leafEntryId === null ? undefined : index.byId.get(leafEntryId);
	while (position !== undefined && !seen.has(position)) {
		seen.add(position);
		const span = index.entries[position];
		if (span === undefined) break;
		branch.push(span);
		position = span.parentId === null ? undefined : index.byId.get(span.parentId);
	}
	return branch.reverse();
}

/**
 * Whether the file is still the one `file` indexed with lines only added: the same inode, no shorter, and the
 * header line ending where it did. Anything else (replaced, truncated, rewritten by Pi's migration) makes
 * the spans, and what was read through them, untrustworthy.
 */
export async function isStillAppendedTo(file: SessionFileIndex): Promise<boolean> {
	const handle = await openRegularFile(file.path);
	if (handle === undefined) return false;
	try {
		const stats = await handle.stat();
		if (stats.ino !== file.stamp.ino || stats.size < file.stamp.size) return false;
		const byte = Buffer.alloc(1);
		const { bytesRead } = await handle.read(byte, 0, 1, file.headerEnd);
		return bytesRead === 1 && byte[0] === 0x0a;
	} finally {
		await handle.close();
	}
}

/** The leaf Pi would open the file at: the last entry in file order (`_buildIndex`, `:754-775`). */
export function lastEntryId(index: SessionFileIndex): string | null {
	return index.entries.at(-1)?.entryId ?? null;
}
