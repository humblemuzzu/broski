/**
 * How a Pi run ended, as a `RunOutcome`, and Pi's error strings as an
 * `ErrorInfo` (contract README §15: Pi gives failures no class, so the adapter classifies provider text).
 */

import type { ErrorCode, ErrorInfo, RunOutcome } from "../../../contract";
import type { AssistantMessage } from "../messages";
import { phoneText } from "../phone-text";

/** Pi's own wording when a failed message has no text (pi-coding-agent 1.10.0 `dist/core/agent-session.js:3271`). */
const UNKNOWN_ERROR = "Unknown error";

/**
 * pi-ai 1.10.0's `OVERFLOW_PATTERNS` (`dist/utils/overflow.js:38-69`), each as it is there and in its order, so a later
 * pi-ai can be compared line by line.
 */
const OVERFLOW_PATTERNS: readonly RegExp[] = [
	/prompt (?:is )?too long/i,
	/prompt exceeds max length/i,
	/(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i,
	/decoded body exceeds \d+ bytes/i,
	/input is too long for requested model/i,
	/exceeds the context window/i,
	/exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
	/context window exceeded/i,
	/input token count.*exceeds the maximum/i,
	/maximum prompt length is \d+/i,
	/reduce the length of the messages/i,
	/maximum context length is \d+ tokens/i,
	/exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
	/input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
	/exceeds the limit of \d+/i,
	/exceeds the available context size/i,
	/greater than the context length/i,
	/context window exceeds limit/i,
	/exceeded model token limit/i,
	/too large for model with \d+ maximum context length/i,
	/prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
	/model_context_window_exceeded/i,
	/prompt too long; exceeded (?:max )?context length/i,
	/range of input length should be/i,
	/context[_ ]length[_ ]exceeded/i,
	/too many tokens/i,
	/token limit exceeded/i,
	/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
];

/**
 * Pi gives a failure no class, only the provider's text, so the class is read from it, the first pattern that matches
 * winning: a quota error sent as an HTTP 429 is a quota, and a throttle of one API key is a throttle, not a bad key.
 * A status code or a bare word counts only on its own, as in pi-ai's own retry patterns. An overflow is what pi-ai's
 * `isContextOverflow` reads as one, after the quotas and throttles: those include the throttles and Bedrock's
 * unavailable service pi-ai excludes (`overflow.js:80-84`), since Bedrock throttles with "Too many tokens", so a quota
 * or a throttle in words pi-ai would also call an overflow is the quota or the throttle.
 *
 * Pi words a Google AI Ultra plan failure as its status, Google's text and Pi's own hint (pi-ai 1.10.0
 * `dist/api/google-interactions-errors.js:21, 38, 83, 86, 92`), and retries neither a spent allowance nor a model the
 * plan lacks (`dist/utils/retry.js:31-33`). The allowance is a quota; a model the plan lacks, or the plan switched off
 * in Pi, is not available whatever Google's text says of quotas; an account with no eligible plan is an `auth`, shown
 * in Pi's words with where to upgrade. Pi's allowance pattern is bounded here, so a long text cannot make it quadratic.
 */
const CLASSES: readonly (readonly [ErrorCode, RegExp])[] = [
	["model_unavailable", /is not available on the Google AI Ultra plan|Google AI Ultra plan is currently unavailable/i],
	[
		"quota",
		/insufficient[_ ]quota|quota[_ ]exceeded|exceeded your current quota|out of budget|budget[_ -]?(?:limit|exceeded)|\bbilling\b|usage[_ ]limit|GoUsageLimitError|FreeUsageLimitError|"code"\s*:\s*"?1308(?![0-9])|credit balance|available balance|reached (?:your monthly|today's) .{0,100}?(?:allowance|limit)|Monthly Google AI Ultra allowance reached/i,
	],
	[
		"rate_limit",
		/^Throttling error:|rate[_ -]?limit|too many requests|resource[_ ]?exhausted|(?<![a-z0-9])429(?![a-z0-9])/i,
	],
	["server", /^Service unavailable:/i],
	["context_overflow", new RegExp(OVERFLOW_PATTERNS.map((pattern) => pattern.source).join("|"), "i")],
	[
		"auth",
		/(?<![a-z0-9])(?:401|403)(?![a-z0-9])|unauthori[sz]ed|\bforbidden\b|authenticat|api[_ -]?key|permission[_ ]denied|eligible Google AI Ultra plan/i,
	],
	[
		"server",
		/overloaded|server[_ ]?busy|servers are currently busy|high demand|at capacity|(?<![a-z0-9])(?:500|502|503|504|520|524|529)(?![a-z0-9])|server[_ ]?(?:had an )?error|internal[_ ]?error|service[_ ]?(?:is[_ ]?)?(?:temporarily[_ ]?)?unavailable|provider[_ ]?returned[_ ]?(?:an[_ ]?)?error/i,
	],
	[
		"network",
		/network[_ ]?error|connection[_ ]?(?:error|refused|lost|reset|closed)|fetch failed|socket hang up|socket connection was closed|other side closed|getaddrinfo|ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|\btimed? ?out\b|\btimeout\b|\bterminated\b|stream (?:ended|was interrupted|disconnected)|ended without|\bwebsocket\b/i,
	],
];

/**
 * `aborted` from `agent_settled.aborted` first: an abort during a tool can leave a last assistant message that stopped
 * `error`. Else from the run's last assistant message; contract README §7's outcome table lists
 * `stopReason: "aborted"` as `aborted` too.
 */
export function runOutcome(lastAssistant: AssistantMessage | undefined, aborted: boolean): RunOutcome {
	if (aborted) return { kind: "aborted" };
	if (!lastAssistant) return { kind: "completed" };
	switch (lastAssistant.stopReason) {
		case "error":
			return { kind: "error", error: errorInfo(lastAssistant) };
		case "aborted":
			return { kind: "aborted" };
		case "length":
			return { kind: "limit", limit: "output_tokens" };
		case "deferred":
			return { kind: "deferred" };
		case "stop":
		case "toolUse":
		case "pending":
			return { kind: "completed" };
	}
}

export function errorInfo(message: AssistantMessage): ErrorInfo {
	const text = message.errorMessage?.trim() ? message.errorMessage : UNKNOWN_ERROR;
	return { code: errorCode(text, message.provider), message: phoneText(text) };
}

/** A 400 with no body is an overflow from Cerebras alone (pi-ai 1.10.0 `dist/utils/overflow.js:70, 151`). */
const CEREBRAS_BODYLESS_OVERFLOW = /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i;

function errorCode(text: string, provider: string | undefined): ErrorCode {
	for (const [code, pattern] of CLASSES) {
		if (pattern.test(text)) return code;
		if (code === "context_overflow" && provider === "cerebras" && CEREBRAS_BODYLESS_OVERFLOW.test(text)) return code;
	}
	return "unknown";
}
