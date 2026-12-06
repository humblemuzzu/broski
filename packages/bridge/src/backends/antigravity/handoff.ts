/**
 * A session let go to a terminal (README §10): its host closes at once, `session/close` ending its worker and the
 * presence lock going, and a terminal goes on with it as the user's own `agy --conversation <id>`, in the session's
 * folder (the home folder for one that kept none).
 */

import { rejected } from "../../adapter-kit/rejections";
import type { HandoffResult, Rejected, SessionRef } from "../../contract";
import type { AgyInstall } from "./install";
import type { AgyHosts } from "./live/hosts";
import { isLockableId } from "./live/lock";
import { type AgySessions, notFound } from "./store/sessions";

export interface HandoffParts {
	readonly install: AgyInstall;
	readonly hosts: AgyHosts;
	readonly sessions: AgySessions;
}

export async function handoff(parts: HandoffParts, ref: SessionRef): Promise<HandoffResult> {
	const { sessionId } = ref;
	if (ref.backend !== "antigravity" || !isLockableId(sessionId)) return notFound(sessionId);
	const { cli } = parts.install;
	if (!cli.found) return rejected("backend_error", cli.reason);
	const cwd = await cwdOf(parts, sessionId);
	if (typeof cwd !== "string") return cwd;
	const kept = await parts.hosts.letGo(sessionId);
	return kept ?? { status: "accepted", cwd, argv: [cli.path, "--conversation", sessionId] };
}

/** The folder the session works in: the hosted one's, else the one agy lists. */
async function cwdOf(parts: HandoffParts, sessionId: string): Promise<string | Rejected> {
	const hosted = parts.hosts.row(sessionId)?.cwd;
	if (hosted !== undefined) return folder(parts.install, hosted);
	const found = await parts.sessions.find(sessionId);
	if (!found.ok) return rejected("backend_error", `Antigravity could not list its sessions: ${found.failure.message}`);
	return found.result === undefined ? notFound(sessionId) : folder(parts.install, found.result.cwd);
}

/** agy reports its own start folder, the bridge's `voidDir`, for a session that kept none. */
function folder(install: AgyInstall, cwd: string | undefined): string | Rejected {
	if (cwd !== undefined && cwd !== install.voidDir) return cwd;
	return install.env.HOME ?? rejected("not_found", "the session keeps no folder to go on in");
}
