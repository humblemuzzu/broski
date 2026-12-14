/**
 * What a session file's line was found to be, kept so an index build does not parse an unchanged line again. Pi only
 * appends to a session file, except `_rewriteFile` (pi-coding-agent 1.10.0 `dist/core/session-manager.js:776-787`),
 * which truncates it and writes it again under the same inode. So a finding holds while the file is the same one
 * (device and inode), was never seen shorter, and the line, at the same offset and of the same length, still ends in
 * the same bytes.
 */

import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { readBytes } from "./line-scanner";

/** Session files remembered, and lines in each. */
const MAX_FILES = 16;
const MAX_LINES = 16;
const TAIL_BYTES = 64;

export interface LineSpan {
	readonly offset: number;
	readonly length: number;
}

interface Finding<T> {
	readonly tail: string;
	readonly value: T;
}

interface FileFindings<T> {
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly lines: Map<string, Finding<T>>;
}

export class LineMemo<T> {
	private readonly files = new Map<string, FileFindings<T>>();

	/** What `find` makes of `line` in the file at `path`, open as `handle` and as `stats` describe it now. */
	async value(handle: FileHandle, path: string, stats: Stats, line: LineSpan, find: () => Promise<T>): Promise<T> {
		const lines = this.linesOf(path, stats);
		const key = `${line.offset}:${line.length}`;
		const tailLength = Math.min(TAIL_BYTES, line.length);
		const tail = (await readBytes(handle, line.offset + line.length - tailLength, tailLength))?.toString("latin1");
		const known = lines.get(key);
		lines.delete(key);
		if (known !== undefined && known.tail === tail) {
			lines.set(key, known);
			return known.value;
		}
		const value = await find();
		if (tail === undefined) return value;
		lines.set(key, { tail, value });
		for (const oldest of lines.keys()) {
			if (lines.size <= MAX_LINES) break;
			lines.delete(oldest);
		}
		return value;
	}

	/** What is known of the file's lines, forgotten when it is another file or shorter than it was last seen. */
	private linesOf(path: string, stats: Stats): Map<string, Finding<T>> {
		const known = this.files.get(path);
		this.files.delete(path);
		const same = known?.dev === stats.dev && known.ino === stats.ino && known.size <= stats.size;
		const lines = known !== undefined && same ? known.lines : new Map<string, Finding<T>>();
		this.files.set(path, { dev: stats.dev, ino: stats.ino, size: stats.size, lines });
		for (const oldest of this.files.keys()) {
			if (this.files.size <= MAX_FILES) break;
			this.files.delete(oldest);
		}
		return lines;
	}
}
