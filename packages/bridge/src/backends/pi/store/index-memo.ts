/**
 * What the span index's builds of a file remember of its last lines (`line-memo.ts`), so an unchanged one is not parsed
 * again. Pi reads a last line with no `\n` as an entry when it is JSON and skips it otherwise (pi-coding-agent 1.8.0
 * `dist/core/session-manager.js:316-326, 356-359`), then ends it with `\n` (`:371-372`); a writer mid-append leaves one
 * too. Such a line has no prefix to read (`entry-line.ts`), so it is parsed: once while it is unchanged, again as soon as
 * it grows or the file changes, and once ended with `\n` it is read as any other line.
 */

import type { FileHandle } from "node:fs/promises";
import { type EntryRecords, readEntryRecord } from "../broski-entries";
import { asRecord, type LineKind, lineKind, parseJson } from "./entry-line";
import { LineMemo } from "./line-memo";
import { type LineReader, readText, type ScannedLine } from "./line-scanner";
import { TornTails } from "./torn-tail";

/** What the index takes from a line: its kind, without the parsed record, and the bridge's records it holds. */
export interface LineFacts {
	readonly kind: LineKind | undefined;
	readonly found: { readonly entryId: string; readonly records: EntryRecords } | undefined;
	/** The whole line was parsed, so it is JSON. */
	readonly json: boolean;
}

export class IndexMemo {
	readonly tails: TornTails;
	readonly unterminated = new LineMemo<LineFacts>();

	constructor(readonly read: LineReader = readText) {
		this.tails = new TornTails(read);
	}
}

export async function lineFacts(handle: FileHandle, line: ScannedLine, read: LineReader): Promise<LineFacts> {
	const kind = await lineKind(handle, line, read);
	if (kind === undefined) return { kind: undefined, found: undefined, json: false };
	const bare = { ...kind, record: undefined };
	if (kind.type !== "custom") return { kind: bare, found: undefined, json: kind.record !== undefined };
	const record = kind.record ?? asRecord(parseJson((await read(handle, line.offset, line.length)) ?? ""));
	const found = record === undefined ? undefined : readEntryRecord({ ...record, type: kind.type });
	return { kind: bare, found, json: record !== undefined };
}
