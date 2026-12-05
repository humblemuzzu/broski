/**
 * Pi skips a line that is not JSON and opens a file at the last entry it parsed (pi-coding-agent 1.8.0
 * `dist/core/session-manager.js:316-326, 754-765`); it ends a torn last line with `\n` as it opens the file (`:371-372`),
 * after which the line's first bytes alone, which name an entry (`entry-line.ts`), cannot tell it is torn. So the last
 * entries are parsed until one is JSON; a line too long to read is kept, as Pi reads it.
 *
 * Pi only appends to a session file, except `_rewriteFile` (`:776-787`), which truncates it and writes it again under
 * the same inode. So what a line was found to be holds while the file is the same one (device and inode), was never
 * seen shorter, and the line still ends in the same bytes; a rebuild then reads no unchanged last line again.
 */

import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { parseJson } from "./entry-line";
import { readBytes, readText } from "./line-scanner";

/** Session files remembered, and lines in each. */
const MAX_FILES = 16;
const MAX_LINES = 16;
const TAIL_BYTES = 64;

export interface LineSpan {
	readonly offset: number;
	readonly length: number;
}

export type LineReader = (handle: FileHandle, offset: number, length: number) => Promise<string | undefined>;

interface Verdict {
	readonly tail: string | undefined;
	readonly json: boolean;
}

interface FileVerdicts {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly lines: Map<string, Verdict>;
}

export class TornTails {
	private readonly files = new Map<string, FileVerdicts>();

	constructor(private readonly read: LineReader = readText) {}

	/** Drops the last of `entries` while it is not JSON. */
	async drop(handle: FileHandle, path: string, stats: Stats, entries: LineSpan[]): Promise<void> {
		const lines = this.linesOf(path, stats);
		for (let last = entries.at(-1); last !== undefined; last = entries.at(-1)) {
			if ((await this.isJson(handle, lines, last)) !== false) return;
			entries.pop();
		}
	}

	/** What is known of the file's lines, forgotten when it is another file or shorter than it was last seen. */
	private linesOf(path: string, stats: Stats): Map<string, Verdict> {
		const known = this.files.get(path);
		this.files.delete(path);
		const same = known?.dev === stats.dev && known.ino === stats.ino && known.size <= stats.size;
		const lines = known !== undefined && same ? known.lines : new Map<string, Verdict>();
		this.files.set(path, { dev: stats.dev, ino: stats.ino, size: stats.size, lines });
		for (const oldest of this.files.keys()) {
			if (this.files.size <= MAX_FILES) break;
			this.files.delete(oldest);
		}
		return lines;
	}

	/** Undefined for a line too long to read. */
	private async isJson(handle: FileHandle, lines: Map<string, Verdict>, line: LineSpan): Promise<boolean | undefined> {
		const key = `${line.offset}:${line.length}`;
		const tailLength = Math.min(TAIL_BYTES, line.length);
		const tail = (await readBytes(handle, line.offset + line.length - tailLength, tailLength))?.toString("latin1");
		const known = lines.get(key);
		lines.delete(key);
		if (known !== undefined && known.tail === tail) {
			lines.set(key, known);
			return known.json;
		}
		const text = await this.read(handle, line.offset, line.length);
		if (text === undefined) return undefined;
		const json = parseJson(text) !== undefined;
		lines.set(key, { tail, json });
		for (const oldest of lines.keys()) {
			if (lines.size <= MAX_LINES) break;
			lines.delete(oldest);
		}
		return json;
	}
}
