/**
 * Pi skips a line that is not JSON and opens a file at the last entry it parsed (pi-coding-agent 1.10.0
 * `dist/core/session-manager.js:316-326, 754-765`); it ends a torn last line with `\n` as it opens the file (`:371-372`),
 * after which the line's first bytes alone, which name an entry (`entry-line.ts`), cannot tell it is torn. So the last
 * entries are parsed until one is JSON; a line too long to read is kept, as Pi reads it. What each was found to be is
 * remembered (`line-memo.ts`), so a rebuild reads no unchanged last line again.
 */

import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { parseJson } from "./entry-line";
import { LineMemo, type LineSpan } from "./line-memo";
import type { LineReader } from "./line-scanner";

export class TornTails {
	/** Undefined for a line too long to read. */
	private readonly verdicts = new LineMemo<boolean | undefined>();

	constructor(private readonly read: LineReader) {}

	/** Drops the last of `entries` while it is not JSON; `parsed`, one of them, was parsed whole while indexing. */
	async drop(handle: FileHandle, path: string, stats: Stats, entries: LineSpan[], parsed?: LineSpan): Promise<void> {
		for (let last = entries.at(-1); last !== undefined && last !== parsed; last = entries.at(-1)) {
			const line = last;
			const json = await this.verdicts.value(handle, path, stats, line, async () => {
				const text = await this.read(handle, line.offset, line.length);
				return text === undefined ? undefined : parseJson(text) !== undefined;
			});
			if (json !== false) return;
			entries.pop();
		}
	}
}
