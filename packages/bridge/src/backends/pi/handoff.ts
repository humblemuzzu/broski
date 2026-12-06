/**
 * A session let go to a terminal (README §1.2): under the session lock, once nothing is in flight, the host's `pi` ends
 * and a terminal resumes the session with the user's own `pi`, the way Pi's own resume command names it: by its id when
 * its file lies in the agent's session folder, else by the file, with `--agent-dir` when the bridge's agent folder is not
 * the default one.
 */

import { join, relative, sep } from "node:path";
import { isRejected, rejected } from "../../adapter-kit/rejections";
import type { HandoffResult, SessionRef } from "../../contract";
import type { PiParts } from "./backend";
import { parseChildSessionId } from "./ids";
import { agentDirOf, type PiInstall } from "./pi-install";
import type { StoredSession } from "./ports";

export async function handoff(parts: PiParts, ref: SessionRef): Promise<HandoffResult> {
	if (ref.backend !== "pi") return rejected("not_found", `no Pi session ${ref.backend}/${ref.sessionId}`);
	if (parseChildSessionId(ref.sessionId) !== undefined) {
		return rejected("unsupported", "a subagent's conversation cannot go on in a terminal");
	}
	const { cli } = parts.install;
	if (!cli.found) return rejected("backend_error", cli.reason);
	return parts.hosts.whenIdle(ref.sessionId, async (release) => {
		const stored = await parts.store.locate(ref.sessionId);
		if (isRejected(stored)) return stored;
		if (parts.terminal.registry.holder(stored.path) !== undefined) {
			return rejected("busy", "a terminal runs this session already");
		}
		if (stored.cwd === undefined) return rejected("not_found", "the session records no working directory");
		await release();
		return { status: "accepted", cwd: stored.cwd, argv: [cli.path, ...resumeArgs(parts.install, stored)] };
	});
}

function resumeArgs(install: PiInstall, stored: StoredSession): string[] {
	const defaultDir = agentDirOf({ ...install.env, PI_CODING_AGENT_DIR: undefined });
	const ownDir = install.agentDir === defaultDir ? [] : ["--agent-dir", install.agentDir];
	const inside = relative(join(install.agentDir, "sessions"), stored.path);
	const kept = inside !== "" && !inside.startsWith(`..${sep}`) && !inside.startsWith("/");
	return [...ownDir, "--session", kept ? stored.sessionId : stored.path];
}
