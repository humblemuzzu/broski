/**
 * Non-retryable provider subscription and quota errors pi-ai names in `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`
 * (pi-ai 1.10.0 `dist/utils/retry.js:4-34`) classify as `quota`, ahead of `rate_limit` even when returned as HTTP 429.
 */

import { describe, expect, test } from "bun:test";
import { errorInfo } from "../../backends/pi/mapping/errors";
import type { ErrorCode } from "../../contract";
import { assistant } from "./mapping_fixtures";

const codeOf = (text: string): ErrorCode => errorInfo(assistant([], { stopReason: "error", errorMessage: text })).code;

describe("non-retryable provider limit errors", () => {
	test.each([
		["quota", "OpenCode Go plan limit with 429", '429 {"type":"GoUsageLimitError","message":"limit reached"}'],
		["quota", "OpenCode free-tier limit with 429", '429 {"type":"FreeUsageLimitError","message":"limit reached"}'],
		["quota", "Z.ai 1308 numeric code with 429", '429 {"error":{"code":1308,"message":"plan usage limit"}}'],
		["quota", "Z.ai 1308 string code with 429", '429 {"error":{"code": "1308", "message": "plan usage limit"}}'],
		["rate_limit", "longer numeric code does not match Z.ai 1308", '429 {"error":{"code":13080,"message":"too many"}}'],
	] as const)("%s: %s", (code, _label, text) => {
		expect(codeOf(text)).toBe(code);
	});
});
