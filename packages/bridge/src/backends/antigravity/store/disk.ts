/**
 * What agy wrote on disk of its conversations, for what its `session/list` leaves out (README §4). agy 1.5.25 lists a
 * conversation whose summary it never filled in with no folder and the zero time `0001-01-01T00:00:00Z`, and a
 * conversation open in a terminal by its last summary, which lags the conversation's own writes. agy's own
 * `agy conversations list` dates a conversation by its files in `conversations/`, and its prompt history
 * (`history.jsonl`: one `{display, timestamp, workspace, conversationId}` per prompt typed in a terminal `agy`) names the
 * folder each prompt was typed in.
 */

import { closeSync, openSync, readSync, type Stats, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export interface AgyDisk {
	/** When agy last wrote the conversation's files, in ms; undefined when it has none. */
	writtenAt(sessionId: string): number | undefined;
	/** The folder a terminal `agy` was in when a prompt of the conversation was last typed there. */
	typedIn(sessionId: string): string | undefined;
}

/** Only the newest prompts are read, so a history agy never trims costs no more than this. */
const MAX_HISTORY_BYTES = 8 * 1024 * 1024;
const CONVERSATION_FILES = [".db", ".pb"];
/** agy names conversations by UUID; nothing else may become part of a path. */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isFileId(sessionId: string): boolean {
	return FILE_ID.test(sessionId);
}

const HistoryEntry = z.object({ conversationId: z.string().min(1), workspace: z.string().min(1) });

/** agy's files under its app data folder (`~/.gemini/antigravity-cli`). */
export function agyDisk(appDataDir: string): AgyDisk {
	const history = new PromptHistory(join(appDataDir, "history.jsonl"));
	const conversations = join(appDataDir, "conversations");
	return {
		writtenAt: (sessionId) => (isFileId(sessionId) ? latestWrite(conversations, sessionId) : undefined),
		typedIn: (sessionId) => history.folderOf(sessionId),
	};
}

function latestWrite(dir: string, sessionId: string): number | undefined {
	const times = CONVERSATION_FILES.flatMap((suffix) => {
		const stats = statOf(join(dir, `${sessionId}${suffix}`));
		return stats?.isFile() ? [Math.floor(stats.mtimeMs)] : [];
	});
	return times.length === 0 ? undefined : Math.max(...times);
}

/** `history.jsonl` by conversation, read again only when its size or time changed. */
class PromptHistory {
	private read: { readonly size: number; readonly mtimeMs: number; readonly folders: Map<string, string> } | undefined;

	constructor(private readonly path: string) {}

	folderOf(sessionId: string): string | undefined {
		const stats = statOf(this.path);
		if (stats === undefined || !stats.isFile()) return undefined;
		if (this.read === undefined || this.read.size !== stats.size || this.read.mtimeMs !== stats.mtimeMs) {
			const folders = foldersIn(tailOf(this.path, stats.size, MAX_HISTORY_BYTES));
			this.read = { size: stats.size, mtimeMs: stats.mtimeMs, folders };
		}
		return this.read.folders.get(sessionId);
	}
}

/** Each conversation's folder as its last prompt names it. */
function foldersIn(text: string): Map<string, string> {
	const folders = new Map<string, string>();
	for (const line of text.split("\n")) {
		const entry = HistoryEntry.safeParse(parsed(line));
		if (entry.success) folders.set(entry.data.conversationId, entry.data.workspace);
	}
	return folders;
}

/** A file of agy's: its last `maxBytes`, from its first whole line; nothing when it cannot be read. */
export function fileTail(path: string, maxBytes: number): string {
	const stats = statOf(path);
	return stats?.isFile() ? tailOf(path, stats.size, maxBytes) : "";
}

function tailOf(path: string, size: number, maxBytes: number): string {
	const length = Math.min(size, maxBytes);
	const bytes = Buffer.alloc(length);
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const read = readSync(fd, bytes, 0, length, size - length);
		const text = bytes.subarray(0, read).toString("utf8");
		return length < size ? text.slice(text.indexOf("\n") + 1) : text;
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function parsed(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}

function statOf(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}
