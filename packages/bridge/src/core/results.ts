import type { ErrorResponse, ProtocolErrorCode, Rejected, RejectionCode } from "../contract";

export const HELLO_FIRST = "send hello first: no protocol version is agreed yet";

export function rejected(code: RejectionCode, message: string): Rejected {
	return { status: "rejected", rejection: { code, message } };
}

export function protocolError(requestId: string | undefined, code: ProtocolErrorCode, message: string): ErrorResponse {
	return { type: "error", ...(requestId !== undefined && { requestId }), error: { code, message } };
}

export function unsupported(what: string): Rejected {
	return rejected("unsupported", `this backend cannot ${what}`);
}

/** Refusals of an open that may pass by themselves: a later attach can be served. */
const PASSING: ReadonlySet<RejectionCode> = new Set(["backend_error", "busy", "closed"]);

/**
 * The answer to a request that needed a session the adapter would not open: a refusal only the person can lift (a
 * sign-in, a permission) is `refused` in the backend's own words, which say what to do.
 */
export function openFailure(requestId: string, failure: Rejected): ErrorResponse {
	const { code, message } = failure.rejection;
	if (code === "not_found") return protocolError(requestId, "unknown_session", message);
	if (!PASSING.has(code)) return protocolError(requestId, "refused", message);
	return protocolError(requestId, "internal", `the session could not be opened (${code}): ${message}`);
}
