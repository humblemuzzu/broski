import type { Located, SessionRef, TerminalFacts } from "../../contract";

/** Where the daemon's question goes: the core, which asks every backend that can recognise a terminal's program. */
export type TerminalLocator = (facts: TerminalFacts) => Promise<Located>;

/** `link_locate` from the daemon: which conversation the program in front of one of the machine's terminals runs. */
export type LinkLocate = { readonly request: string; readonly facts: TerminalFacts };

/** The session found, none (neither field), or `unknown` when the bridge could not tell, which keeps a link. */
export type LinkLocateResult = {
	type: "link_locate_result";
	request: string;
	session?: SessionRef;
	unknown?: true;
};

const MAX_REQUEST_CHARS = 64;
const MAX_AGENT_CHARS = 64;
/** A process group's id is a positive `pid_t`. */
const MAX_GROUP = 2 ** 31 - 1;

/** The daemon's question, or null when the frame is not one. */
export function parseLinkLocate(frame: Record<string, unknown>): LinkLocate | null {
	const { request, group, cwd, agent } = frame;
	if (typeof request !== "string" || !request || request.length > MAX_REQUEST_CHARS) return null;
	if (typeof group !== "number" || !Number.isInteger(group) || group <= 0 || group > MAX_GROUP) return null;
	if (cwd !== undefined && typeof cwd !== "string") return null;
	if (agent !== undefined && (typeof agent !== "string" || agent.length > MAX_AGENT_CHARS)) return null;
	return {
		request,
		facts: { group, ...(cwd !== undefined && { cwd }), ...(agent !== undefined && { agent }) },
	};
}

/** The answer: the session the core found, none, or that it could not tell. */
export async function locateResult(locate: TerminalLocator, ask: LinkLocate): Promise<LinkLocateResult> {
	const located = await locate(ask.facts);
	const result: LinkLocateResult = { type: "link_locate_result", request: ask.request };
	if (located === "unknown") return { ...result, unknown: true };
	return located === undefined ? result : { ...result, session: located };
}
