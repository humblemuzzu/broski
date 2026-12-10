/**
 * A session let go to a terminal (D33): offered with nothing changed once the CLI is found, no terminal runs it, no host
 * is busy with it and its folder is known; released, its host ends at once and, once its CLI has exited, a terminal resumes it with the user's
 * own `claude --resume <id>` in the session's folder, where the CLI keeps its transcript.
 */

import { ACCEPTED, isRejected, rejected } from "../../adapter-kit/rejections";
import type { ActionResult, HandoffOffer, Rejected, SessionRef } from "../../contract";
import type { ClaudeCodeParts } from "./backend";
import { isUuid } from "./ids";
import { notFound } from "./open-session";

export async function handoff(parts: ClaudeCodeParts, ref: SessionRef): Promise<HandoffOffer | Rejected> {
	const { sessionId } = ref;
	if (ref.backend !== "claude-code") return notFound(ref);
	if (!isUuid(sessionId)) return rejected("unsupported", "a subagent's conversation cannot go on in a terminal");
	const { cli } = parts.services;
	if (!cli.found) return rejected("backend_error", cli.reason);
	const held = await terminalHolds(parts, sessionId);
	if (held) return held;
	if (parts.live.busy(sessionId)) return rejected("busy", "the session has work under way");
	const cwd = parts.live.cwdOf(sessionId) ?? (await storedCwd(parts, sessionId));
	if (typeof cwd !== "string") return cwd;
	const resume = { cwd, argv: [cli.path, "--resume", sessionId] };
	return { status: "accepted", resume, release: () => release(parts, sessionId) };
}

async function release(parts: ClaudeCodeParts, sessionId: string): Promise<ActionResult> {
	return (await terminalHolds(parts, sessionId)) ?? (await parts.live.handoff(sessionId)) ?? ACCEPTED;
}

async function terminalHolds(parts: ClaudeCodeParts, sessionId: string): Promise<Rejected | undefined> {
	if (!(await parts.terminal.holds(sessionId))) return undefined;
	return rejected("busy", "a terminal runs this session already");
}

async function storedCwd(parts: ClaudeCodeParts, sessionId: string) {
	const stored = await parts.store.locate(sessionId);
	if (isRejected(stored)) return stored;
	return stored.cwd ?? rejected("not_found", "the session records no working directory");
}
