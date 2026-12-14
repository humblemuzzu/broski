import { execFile } from "node:child_process";
import type { AgyCli } from "./install";

const CLEAN_TIMEOUT_MS = 15_000;

export type CleanResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

export type ConversationCleaner = (sessionId: string) => Promise<CleanResult>;

export function conversationCleaner(cli: AgyCli, env: Readonly<Record<string, string>>): ConversationCleaner {
	return (sessionId) => cleanConversation(cli, env, sessionId);
}

/** A conversation agy says it does not have is as gone as one it deleted: agy 1.5.30 still exits 1 with this alone. */
function notFound(sessionId: string, stderr: string): boolean {
	return stderr.trim() === `Error: conversation "${sessionId}" not found`;
}

export function cleanConversation(
	cli: AgyCli,
	env: Readonly<Record<string, string>>,
	sessionId: string,
): Promise<CleanResult> {
	if (!cli.found) return Promise.resolve({ ok: false, message: cli.reason });
	return new Promise((resolve) => {
		execFile(
			cli.path,
			["conversations", "clean", "--yes", sessionId],
			{ env, timeout: CLEAN_TIMEOUT_MS, maxBuffer: 64 * 1024 },
			(error, _stdout, stderr) => {
				if (error === null || (error.code === 1 && notFound(sessionId, stderr))) {
					resolve({ ok: true });
					return;
				}
				const detail = stderr.trim() || error.message;
				resolve({ ok: false, message: detail });
			},
		);
	});
}
