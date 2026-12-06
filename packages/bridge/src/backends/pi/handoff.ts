/**
 * A session let go to a terminal (README §1.2): offered with nothing changed once `pi` is found, the session has a file
 * and a folder, no terminal `pi` has it and no host is busy with it; released under the session lock, once nothing is
 * in flight, the host's `pi` ends and a terminal resumes the session with the user's own `pi`, the way Pi's own resume
 * command names it: by its id when its file lies in the agent's session folder, else by the file, with `--agent-dir`
 * when the bridge's agent folder is not the default one.
 */

import { join, relative, sep } from "node:path";
import { ACCEPTED, isRejected, rejected } from "../../adapter-kit/rejections";
import type { ActionResult, HandoffOffer, Rejected, SessionRef } from "../../contract";
import type { PiParts } from "./backend";
import { parseChildSessionId } from "./ids";
import { agentDirOf, type PiInstall } from "./pi-install";
import type { StoredSession } from "./ports";

export async function handoff(parts: PiParts, ref: SessionRef): Promise<HandoffOffer | Rejected> {
	if (ref.backend !== "pi") return rejected("not_found", `no Pi session ${ref.backend}/${ref.sessionId}`);
	if (parseChildSessionId(ref.sessionId) !== undefined) {
		return rejected("unsupported", "a subagent's conversation cannot go on in a terminal");
	}
	const { cli } = parts.install;
	if (!cli.found) return rejected("backend_error", cli.reason);
	const stored = await parts.store.locate(ref.sessionId);
	if (isRejected(stored)) return stored;
	const held = terminalHolds(parts, stored);
	if (held) return held;
	if (stored.cwd === undefined) return rejected("not_found", "the session records no working directory");
	if (parts.hosts.isBusy(ref.sessionId)) return rejected("busy", "the session has work under way");
	const resume = { cwd: stored.cwd, argv: [cli.path, ...resumeArgs(parts.install, stored)] };
	return { status: "accepted", resume, release: () => release(parts, stored) };
}

function release(parts: PiParts, stored: StoredSession): Promise<ActionResult> {
	return parts.hosts.whenIdle(stored.sessionId, async (end) => {
		const held = terminalHolds(parts, stored);
		if (held) return held;
		await end();
		return ACCEPTED;
	});
}

function terminalHolds(parts: PiParts, stored: StoredSession): Rejected | undefined {
	if (parts.terminal.registry.holder(stored.path) === undefined) return undefined;
	return rejected("busy", "a terminal runs this session already");
}

function resumeArgs(install: PiInstall, stored: StoredSession): string[] {
	const defaultDir = agentDirOf({ ...install.env, PI_CODING_AGENT_DIR: undefined });
	const ownDir = install.agentDir === defaultDir ? [] : ["--agent-dir", install.agentDir];
	const inside = relative(join(install.agentDir, "sessions"), stored.path);
	const kept = inside !== "" && !inside.startsWith(`..${sep}`) && !inside.startsWith("/");
	return [...ownDir, "--session", kept ? stored.sessionId : stored.path];
}
