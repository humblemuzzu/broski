/**
 * Google AI Ultra plan failures as error classes. Each text is the one Pi's run fails with, worded by pi-ai's own
 * `classifyGoogleInteractionsError` from a response as Google sends it; its message is the run's `errorMessage` as is
 * (pi-ai 1.10.0 `dist/api/google-interactions.js:96-104, 133`, `dist/utils/error-body.js:139-143`).
 */

import { describe, expect, test } from "bun:test";
import { classifyGoogleInteractionsError } from "@earendil-works/pi-ai/api/google-interactions-errors";
import { errorInfo } from "../../backends/pi/mapping/errors";
import type { ErrorCode } from "../../contract";
import { assistant } from "./mapping_fixtures";

const MODEL = "gemini-3-pro";

function piText(status: number, message: string, options: { retryAfter?: number; details?: object[] } = {}): string {
	const headers = new Headers(options.retryAfter === undefined ? {} : { "retry-after": String(options.retryAfter) });
	const body = JSON.stringify({ error: { code: status, message, details: options.details ?? [] } });
	return classifyGoogleInteractionsError({ status, headers, body, modelId: MODEL }).message;
}

function quotaFailure(quotaId: string, quotaValue: string): object {
	return { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId, quotaValue }] };
}

function errorReason(reason: string): object {
	return { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason };
}

const codeOf = (text: string): ErrorCode =>
	errorInfo(assistant([], { stopReason: "error", errorMessage: text, provider: "google-ai-ultra" })).code;

const EXHAUSTED = "Resource has been exhausted (e.g. check quota).";

describe("Google AI Ultra plan failures", () => {
	test.each([
		[
			"quota",
			"the monthly allowance, in Google's words",
			piText(
				429,
				"You've reached your monthly Google AI Ultra allowance in third-party apps. Use the Gemini app until it resets.",
				{ retryAfter: 1_000_000 },
			),
		],
		["quota", "the monthly allowance, in Pi's words", piText(429, EXHAUSTED, { retryAfter: 19_080 })],
		["quota", "the allowance, sanitized", piText(429, `Rate limit exceeded for model ${MODEL} (tokens per month)`)],
		[
			"quota",
			"the allowance by its quota id",
			piText(429, EXHAUSTED, { details: [quotaFailure("GenerateContentInputTokensPerUserPerMonth", "5000000")] }),
		],
		[
			"model_unavailable",
			"a model the plan lacks, though Google speaks of a quota",
			piText(429, "Quota exceeded for metric: generate_content_input_token_count, limit: 0", {
				details: [quotaFailure("GenerateContentInputTokensPerModelPerMinute", "0")],
			}),
		],
		[
			"model_unavailable",
			"a model per-user quota does not cover",
			piText(400, `${MODEL} is not supported for per-user quota.`),
		],
		[
			"model_unavailable",
			"the plan switched off in Pi",
			piText(403, "Generative Language API has not been used in this project.", {
				details: [errorReason("SERVICE_DISABLED")],
			}),
		],
		["rate_limit", "a per-minute limit, which Pi retries", piText(429, EXHAUSTED, { retryAfter: 30 })],
		["auth", "a sign-in that ended", piText(401, "Request had invalid authentication credentials.")],
		["auth", "an account with no eligible plan", piText(402, "The caller does not have an eligible subscription.")],
		["auth", "an account refused the plan", piText(403, "The caller does not have permission.")],
	] as const)("%s: %s", (code, _case, text) => {
		expect(codeOf(text)).toBe(code);
	});

	test("Pi's texts carry the hints the classes are read from", () => {
		expect(piText(429, EXHAUSTED, { retryAfter: 19_080 })).toBe(
			`429 ${EXHAUSTED} Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key until then. Learn more: https://ai.dev/connect`,
		);
		expect(piText(400, `${MODEL} is not supported for per-user quota.`)).toEndWith(
			`${MODEL} is not available on the Google AI Ultra plan. Choose another model.`,
		);
		expect(piText(402, "The caller does not have an eligible subscription.")).toEndWith(
			"Your Google account does not have an eligible Google AI Ultra plan. Upgrade at https://ai.dev/ultra, or use a Gemini API key.",
		);
	});
});
