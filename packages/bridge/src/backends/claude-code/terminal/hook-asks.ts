/**
 * The adapter's side of a terminal's permission ask (D29). An ask is raised on the phone only when the CLI's register
 * names a live process a person sits at for the session (`CliProcess.attended`); `claude -p`, an SDK app, a session this
 * bridge hosts (never in the register) and an unknown process get no answer at once, so the CLI does what it does
 * without the hook. A raised ask marks the session as written before the receiver holds it open (`BridgeCore.hold`), so
 * the open takes the watch-only path, never a resume of a session a terminal is running.
 */

import type { SessionId } from "../../../contract";
import type { TerminalAskHandler } from "../ports/terminal";
import type { CliProcess } from "./cli-processes";
import { isPersonOnlyTool } from "./hook-interaction";
import { personAskShowable } from "./hook-person-asks";
import type { TerminalSessions } from "./terminal-sessions";

export interface HookAskDeps {
	readonly sessions: TerminalSessions;
	/** The register's live process for the session, read afresh. */
	readonly holder: (sessionId: SessionId) => Promise<CliProcess | undefined>;
}

export function createHookAsks(deps: HookAskDeps): TerminalAskHandler {
	return async (ask, signal, hold) => {
		const sessionId = ask.session_id;
		if (isPersonOnlyTool(ask.tool_name) && !personAskShowable(ask)) return undefined;
		if ((await deps.holder(sessionId))?.attended !== true) return undefined;
		const unmark = deps.sessions.markAsked(sessionId);
		try {
			if (!(await hold())) return undefined;
			const session = await deps.sessions.watched(sessionId, signal);
			if (session === undefined) return undefined;
			return (await session.desk.raise(ask, signal)).decision;
		} finally {
			unmark();
		}
	};
}
