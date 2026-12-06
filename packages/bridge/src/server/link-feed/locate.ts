import type { SessionRef, TerminalFacts } from "../../contract";

/** Where the daemon's question goes: the core, which asks every backend that can recognise a terminal's program. */
export type TerminalLocator = (facts: TerminalFacts) => Promise<SessionRef | undefined>;

/** `link_locate` from the daemon: which conversation the program in front of one of the machine's terminals runs. */
export type LinkLocate = { readonly request: string; readonly facts: TerminalFacts };

export type LinkLocateResult = {
	type: "link_locate_result";
	request: string;
	session?: SessionRef;
};

const MAX_REQUEST_CHARS = 64;
const MAX_AGENT_CHARS = 64;
/** A pid is a positive `pid_t`. */
const MAX_PID = 2 ** 31 - 1;

/** The daemon's question, or null when the frame is not one. */
export function parseLinkLocate(frame: Record<string, unknown>): LinkLocate | null {
	const { request, pid, cwd, agent } = frame;
	if (typeof request !== "string" || !request || request.length > MAX_REQUEST_CHARS) return null;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return null;
	if (cwd !== undefined && typeof cwd !== "string") return null;
	if (agent !== undefined && (typeof agent !== "string" || agent.length > MAX_AGENT_CHARS)) return null;
	return {
		request,
		facts: { pid, ...(cwd !== undefined && { cwd }), ...(agent !== undefined && { agent }) },
	};
}

/** The answer: the session the core found, or none. */
export async function locateResult(locate: TerminalLocator, ask: LinkLocate): Promise<LinkLocateResult> {
	const session = await locate(ask.facts);
	return { type: "link_locate_result", request: ask.request, ...(session !== undefined && { session }) };
}
