/**
 * The agent of a holder that is gone. A holder killed on its own leaves its agent running with its stdin closed and
 * nobody reading it, which an agent in the middle of a turn does not notice: it would go on running tools for no one,
 * beside the agent a later bridge starts on the same session. No pipe of it can be reached again, so it is ended as a
 * close goes on after the stdin's end: SIGTERM to its process group, then, past the backend's grace, SIGKILL. Only the
 * process `holder.json` names by its pid and its start (`agentStart`) is signalled.
 */

import { pidExists, runsAsStarted } from "../process-identity";
import { EXIT_AFTER_KILL_MS } from "../stdio-child";

const POLL_MS = 25;

/** Resolves once the agent no longer runs, or right away when it is not the process that started at `start`. */
export async function endLeftAgent(pid: number, start: string, termGraceMs: number): Promise<void> {
	if (!(await runsAsStarted(pid, start))) return;
	signalGroup(pid, "SIGTERM");
	if (await goneWithin(pid, termGraceMs)) return;
	if (await runsAsStarted(pid, start)) signalGroup(pid, "SIGKILL");
	await goneWithin(pid, EXIT_AFTER_KILL_MS);
}

/** The agent leads its own group (`StdioChild`), so the tools it started go with it. */
function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Gone meanwhile.
		}
	}
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
	const until = Date.now() + ms;
	while (pidExists(pid)) {
		if (Date.now() >= until) return false;
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
	return true;
}
