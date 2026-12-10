/** A turn's outcome by `terminal_reason` first (D8); a refusal is an error, never `completed`. */

import type { SDKResultMessage, TerminalReason } from "@anthropic-ai/claude-agent-sdk";
import { type ErrorCode, MAX_TEXT_CHARS, type NoticeEvent, type RunOutcome } from "../../../contract";
import { clip } from "../bounds";
import { isRecord } from "../json";
import { refusalErrorCode, refusalText, type StartupFailure, startupFailureOf } from "../models/startup-failures";
import { phoneText } from "../phone-text";

type Failure = { readonly code: ErrorCode; readonly fallback: string };

/** The turn ended on a failure: `TerminalReason`s that are neither a clean end, an abort nor a limit. */
const FAILURES: ReadonlyMap<TerminalReason, Failure> = new Map<TerminalReason, Failure>([
	[
		"blocking_limit",
		{
			code: "context_overflow",
			fallback: "The conversation reached the context limit",
		},
	],
	[
		"rapid_refill_breaker",
		{
			code: "context_overflow",
			fallback: "The context kept refilling right after compaction",
		},
	],
	[
		"prompt_too_long",
		{
			code: "context_overflow",
			fallback: "The prompt is too long for the model",
		},
	],
	[
		"image_error",
		{
			code: "invalid_request",
			fallback: "An image in the conversation was rejected",
		},
	],
	["model_error", { code: "server", fallback: "The model failed" }],
	["api_error", { code: "server", fallback: "The API request failed" }],
	["malformed_tool_use_exhausted", { code: "tool", fallback: "The model kept sending malformed tool calls" }],
	[
		"structured_output_retry_exhausted",
		{
			code: "invalid_request",
			fallback: "The structured output never matched its schema",
		},
	],
	["tool_deferred_unavailable", { code: "tool", fallback: "A deferred tool call could not be resumed" }],
	["turn_setup_failed", { code: "unknown", fallback: "The turn could not be set up" }],
]);

/** The HTTP status of a failed API request, where the CLI reports one (`SDKResultSuccess.api_error_status`). */
function codeOfStatus(status: number | null | undefined, fallback: ErrorCode): ErrorCode {
	if (status === null) return "network";
	if (status === 401 || status === 403) return "auth";
	if (status === 429) return "rate_limit";
	if (status === 400) return "invalid_request";
	if (status === 404) return "model_unavailable";
	return fallback;
}

/** The CLI's `errors` lines: a success carries them too, in a field its public type leaves out. */
function errorLines(result: SDKResultMessage): string[] {
	const wire: { readonly type: string; readonly errors?: unknown } = result;
	return Array.isArray(wire.errors) ? wire.errors.filter((line): line is string => typeof line === "string") : [];
}

/**
 * What went wrong: the CLI's `errors` where it gave any (excluding auto-mode's `[auto_mode_unchecked]` line, which
 * reaches the phone as a warning notice instead), else a success's `result`.
 */
function messageOf(result: SDKResultMessage, fallback: string): string {
	const lines = errorLines(result).filter((line) => !UNCHECKED_TAG.test(line));
	const said: unknown = lines.length === 0 && result.subtype === "success" ? result.result : lines.join("\n");
	const clean = typeof said === "string" ? phoneText(said).trim() : "";
	return clip(clean === "" ? fallback : clean, MAX_TEXT_CHARS);
}

/** The CLI's tag on its sentence about calls auto mode refused unchecked; a marker for programs, not words for a person. */
const UNCHECKED_TAG = /\s*\[auto_mode_unchecked\]\s*$/;
const UNCHECKED_FALLBACK =
	"Auto mode could not check some actions Claude tried, so they did not run. To run them, use another permission mode.";

/**
 * Auto mode refused calls it could not check (`permission_denials[].auto_mode_unchecked`): the turn still ended on the
 * model's final reply, so the result is a `success` with `is_error`, and only the refused calls went wrong.
 */
function refusedUnchecked(result: SDKResultMessage): boolean {
	if (result.subtype !== "success" || !result.is_error) return false;
	const denials: unknown = result.permission_denials;
	return (
		Array.isArray(denials) && denials.some((denial) => isRecord(denial) && denial.auto_mode_unchecked !== undefined)
	);
}

/** What the person is told of the calls auto mode refused unchecked: the CLI's sentence, which names their tools. */
export function uncheckedNotice(result: SDKResultMessage): NoticeEvent[] {
	if (!refusedUnchecked(result)) return [];
	const said = errorLines(result).find((line) => UNCHECKED_TAG.test(line));
	const text = phoneText(said?.replace(UNCHECKED_TAG, "") ?? "").trim();
	return [{ type: "notice", level: "warning", text: clip(text === "" ? UNCHECKED_FALLBACK : text, MAX_TEXT_CHARS) }];
}

/** The CLI refused to start: said in the phone's words for the reason, never its code or the CLI's text. */
function startupRefusal(failure: StartupFailure): RunOutcome {
	return { kind: "error", error: { code: refusalErrorCode(failure), message: refusalText(failure) } };
}

function failure(result: SDKResultMessage, code: ErrorCode, fallback: string): RunOutcome {
	return {
		kind: "error",
		error: { code, message: messageOf(result, fallback) },
	};
}

/**
 * `terminal_reason` decides first: an interrupt is `aborted` although its subtype is `error_during_execution` and
 * `is_error` is true (`spike/interrupt.test.ts`). A refusal is a `success` result with `is_error` and `stop_reason: "refusal"`. A `success`
 * with `is_error` whose calls auto mode refused unchecked is `completed` (`uncheckedNotice` says what did not run); one
 * with nothing more specific is an error carrying its text; the rest is `completed`.
 */
export function turnOutcome(result: SDKResultMessage): RunOutcome {
	const reason = result.terminal_reason;
	if (reason === "aborted_streaming" || reason === "aborted_tools") return { kind: "aborted" };
	if (reason === "max_turns" || result.subtype === "error_max_turns") return { kind: "limit", limit: "max_turns" };
	if (reason === "budget_exhausted" || result.subtype === "error_max_budget_usd")
		return { kind: "limit", limit: "budget" };
	if (reason === "tool_deferred") return { kind: "deferred" };
	if (result.stop_reason === "refusal") return failure(result, "content_filter", "The model refused the request");
	const refused = startupFailureOf(result);
	if (refused !== undefined) return startupRefusal(refused);
	const known = reason === undefined ? undefined : FAILURES.get(reason);
	if (known !== undefined) {
		const code =
			reason === "api_error" && result.subtype === "success"
				? codeOfStatus(result.api_error_status, known.code)
				: known.code;
		return failure(result, code, known.fallback);
	}
	if (refusedUnchecked(result)) return { kind: "completed" };
	if (result.is_error || result.subtype !== "success")
		return failure(result, "unknown", "The turn ended with an error");
	return { kind: "completed" };
}
