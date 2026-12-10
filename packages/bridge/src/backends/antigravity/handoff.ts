/**
 * A session let go to a terminal (README §10): offered with nothing changed once agy is found, no other process holds
 * the session's presence lock, its host is idle and its folder is known; released, its host closes at once, `session/close` ending its
 * worker and the presence lock going, and a terminal goes on with it as the user's own `agy --conversation <id>`, in the
 * session's folder (the home folder for one that kept none, or whose folder is gone).
 */

import { ACCEPTED, rejected } from "../../adapter-kit/rejections";
import type { HandoffOffer, Rejected, SessionRef } from "../../contract";
import type { AgyInstall } from "./install";
import { isDirectory } from "./is-directory";
import type { AgyHosts } from "./live/hosts";
import { isLockableId } from "./live/lock";
import { type AgySessions, notFound } from "./store/sessions";

export interface HandoffParts {
	readonly install: AgyInstall;
	readonly hosts: AgyHosts;
	readonly sessions: AgySessions;
}

const TERMINAL_HOLDS = rejected("busy", "a terminal runs this session already");

export async function handoff(parts: HandoffParts, ref: SessionRef): Promise<HandoffOffer | Rejected> {
	const { sessionId } = ref;
	if (ref.backend !== "antigravity" || !isLockableId(sessionId)) return notFound(sessionId);
	const { cli } = parts.install;
	if (!cli.found) return rejected("backend_error", cli.reason);
	if (parts.hosts.heldElsewhere(sessionId)) return TERMINAL_HOLDS;
	const host = parts.hosts.host(sessionId);
	if (host?.idle() === false) return rejected("busy", "the session has work under way");
	const cwd = host === undefined ? await listedCwd(parts, sessionId) : folder(parts.install, host.cwd);
	if (typeof cwd !== "string") return cwd;
	const resume = { cwd, argv: [cli.path, "--conversation", sessionId] };
	return { status: "accepted", resume, release: async () => (await parts.hosts.letGo(sessionId)) ?? ACCEPTED };
}

/**
 * The folder agy lists for a session the bridge does not host. A hosted one's is its host's, which also has the folder
 * the journal kept for a session agy lists with none.
 */
async function listedCwd(parts: HandoffParts, sessionId: string): Promise<string | Rejected> {
	const found = await parts.sessions.find(sessionId);
	if (!found.ok) return rejected("backend_error", `Antigravity could not list its sessions: ${found.failure.message}`);
	return found.result === undefined ? notFound(sessionId) : folder(parts.install, found.result.cwd);
}

/** agy reports its own start folder, the bridge's `voidDir`, for a session that kept none; a removed folder is none. */
function folder(install: AgyInstall, cwd: string | undefined): string | Rejected {
	if (cwd !== undefined && cwd !== install.voidDir && isDirectory(cwd)) return cwd;
	return install.env.HOME ?? rejected("not_found", "the session keeps no folder to go on in");
}
