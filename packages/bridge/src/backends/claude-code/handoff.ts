/**
 * A session let go to a terminal (D33): its host ends with no idle grace, and once its CLI has exited a terminal resumes
 * it with the user's own `claude --resume <id>` in the session's folder, where the CLI keeps its transcript.
 */

import { isRejected, rejected } from "../../adapter-kit/rejections";
import type { HandoffResult, SessionRef } from "../../contract";
import type { ClaudeCodeParts } from "./backend";
import { isUuid } from "./ids";
import { notFound } from "./open-session";

export async function handoff(parts: ClaudeCodeParts, ref: SessionRef): Promise<HandoffResult> {
	const { sessionId } = ref;
	if (ref.backend !== "claude-code") return notFound(ref);
	if (!isUuid(sessionId)) return rejected("unsupported", "a subagent's conversation cannot go on in a terminal");
	const { cli } = parts.services;
	if (!cli.found) return rejected("backend_error", cli.reason);
	if (parts.terminal.row(sessionId) !== undefined) return rejected("busy", "a terminal runs this session already");
	const cwd = parts.live.cwdOf(sessionId) ?? (await storedCwd(parts, sessionId));
	if (typeof cwd !== "string") return cwd;
	const ended = await parts.live.handoff(sessionId);
	return ended ?? { status: "accepted", cwd, argv: [cli.path, "--resume", sessionId] };
}

async function storedCwd(parts: ClaudeCodeParts, sessionId: string) {
	const stored = await parts.store.locate(sessionId);
	if (isRejected(stored)) return stored;
	return stored.cwd ?? rejected("not_found", "the session records no working directory");
}
