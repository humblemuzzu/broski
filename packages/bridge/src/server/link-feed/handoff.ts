import { type HandoffResult, SessionRef } from "../../contract";

/** Where the daemon's request goes: the core, which ends the backend's own process of the session first. */
export type SessionHandoff = (session: SessionRef) => Promise<HandoffResult>;

/** `link_handoff` from the daemon: the person asked to continue a conversation in one of the machine's terminals. */
export type LinkHandoff = { readonly request: string; readonly session: SessionRef };

/** `failed`: anything else that kept the bridge from letting the session go (a backend that did not answer in time). */
export type LinkHandoffError = "busy" | "not_found" | "unsupported" | "failed";

export type LinkHandoffResult =
	| { type: "link_handoff_result"; request: string; cwd: string; argv: readonly string[] }
	| { type: "link_handoff_result"; request: string; error: LinkHandoffError };

const MAX_REQUEST_CHARS = 64;

/** The daemon's request, or null when the frame is not one. */
export function parseLinkHandoff(frame: Record<string, unknown>): LinkHandoff | null {
	const { request, backend, session } = frame;
	if (typeof request !== "string" || !request || request.length > MAX_REQUEST_CHARS) return null;
	const ref = SessionRef.safeParse({ backend, sessionId: session });
	return ref.success ? { request, session: ref.data } : null;
}

/** The answer: how a terminal resumes the session, or why the bridge kept it. */
export async function handoffResult(handoff: SessionHandoff, ask: LinkHandoff): Promise<LinkHandoffResult> {
	const answered = { type: "link_handoff_result", request: ask.request } as const;
	const result = await handoff(ask.session);
	if (result.status === "accepted") return { ...answered, cwd: result.cwd, argv: result.argv };
	const { code } = result.rejection;
	const error = code === "busy" || code === "not_found" || code === "unsupported" ? code : "failed";
	return { ...answered, error };
}
