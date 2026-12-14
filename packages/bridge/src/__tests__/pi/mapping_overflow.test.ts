/** Which failures are a context overflow: the ones pi-ai's own `isContextOverflow` reads as one. */

import { describe, expect, test } from "bun:test";
import { isContextOverflow, type AssistantMessage as PiAiAssistantMessage } from "@earendil-works/pi-ai";
import { errorInfo } from "../../backends/pi/mapping/errors";
import { assistant } from "./mapping_fixtures";

const failed = (errorMessage: string, provider = "scripted") =>
	assistant([], { stopReason: "error", errorMessage, provider });

const piAiFailure = (errorMessage: string, provider: string): PiAiAssistantMessage => ({
	role: "assistant",
	content: [],
	api: "openai-completions",
	provider,
	model: "m1",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "error",
	errorMessage,
	timestamp: 1,
});

const overflows = (text: string, provider?: string) => errorInfo(failed(text, provider)).code === "context_overflow";

/**
 * Provider and text: pi-ai 1.10.0's own examples of each pattern (`dist/utils/overflow.js:7-36, 96-116`, upstream
 * `packages/ai/test/overflow.test.ts`), and beside a pattern with a required tail the same words without it.
 */
const CASES: readonly (readonly [string, string])[] = [
	["anthropic", "prompt is too long: 213462 tokens > 200000 maximum"],
	["zai", '{"code":"1261","message":"Prompt too long"}'],
	["zai", '{"code":"1261","message":"Prompt exceeds max length"}'],
	["anthropic", '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}'],
	["anthropic", '400 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}'],
	["anthropic", '400 {"code":"plugin_request_too_large","message":"plugin input rejected"}'],
	["anthropic", "400 invalid_request_error: my_plugin_request_too_large_flag was set"],
	["anthropic", "Unknown error code request_too_large2"],
	[
		"opencode-go",
		'400: {"type":"invalid_request_error","message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes (request_id: gw-1)"}',
	],
	["amazon-bedrock", "Input is too long for requested model."],
	["openai", "Your input exceeds the context window of this model"],
	["openai", "Requested token count exceeds the model's maximum context length of 131072 tokens"],
	["openai", "Input length (265330) exceeds model's maximum context length (262144)."],
	["openai", "Request exceeds the model's maximum context length"],
	["litellm", "litellm.ContextWindowExceededError: ... Context Window exceeded for given call."],
	["google", "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"],
	["xai", "This model's maximum prompt length is 131072 but the request contains 537812 tokens"],
	["groq", "Please reduce the length of the messages or completion"],
	["openrouter", "This endpoint's maximum context length is 131072 tokens. However, you requested about 140000 tokens"],
	["openrouter", "Input length 140000 exceeds the maximum allowed input length of 131072 tokens."],
	["openrouter", "Input length exceeds the maximum allowed input length"],
	["together", "The input (140000 tokens) is longer than the model's context length (131072 tokens)."],
	["together", "Input is longer than the model's context length"],
	["github-copilot", "prompt token count of 140000 exceeds the limit of 128000"],
	["llama-cpp", "the request exceeds the available context size, try increasing it"],
	["lm-studio", "tokens to keep from the initial prompt is greater than the context length"],
	["minimax", "invalid params, context window exceeds limit"],
	["kimi-coding", "Your request exceeded model token limit: 262144 (requested: 300000)"],
	["mistral", "Prompt contains 140000 tokens ... too large for model with 131072 maximum context length"],
	["ds4", "Prompt has 5000 tokens, but the configured context size is 4096 tokens"],
	["ds4", "request contains 5000 tokens but the configured context size is 4096"],
	["zai", "model_context_window_exceeded"],
	["ollama", "prompt too long; exceeded max context length by 300 tokens"],
	["ollama", "error: exceeded context length by 300 tokens"],
	["dashscope", "Range of input length should be [1, 98304]"],
	["openai", "context_length_exceeded"],
	["scripted", "The request has too many tokens"],
	["scripted", "token limit exceeded"],
	["github-copilot", 'github-copilot API error (413): {"message":"failed to parse request","code":""}'],
	["github-copilot", 'github-copilot API error (400): {"message":"failed to parse request","code":""}'],
	["scripted", "413 Request Entity Too Large"],
	["scripted", '400 {"detail":"upstream returned 413"}'],
	["cerebras", "400 status code (no body)"],
	["cerebras", "413 status code (no body)"],
	["opencode-go", "400 status code (no body)"],
	["amazon-bedrock", "Throttling error: Too many tokens, please wait before trying again."],
	["amazon-bedrock", "Service unavailable: The service is temporarily unavailable."],
	["openai", "Rate limit exceeded, please retry after 30 seconds."],
	["ollama", "500 `model runner crashed unexpectedly`"],
];

describe("context overflow", () => {
	test("what pi-ai calls an overflow, and only that, is one", () => {
		const disagreeing = CASES.filter(
			([provider, text]) => overflows(text, provider) !== isContextOverflow(piAiFailure(text, provider)),
		);
		expect(disagreeing).toEqual([]);
	});

	test("a quota or a throttle is that, even in words pi-ai reads as an overflow", () => {
		for (const [code, text] of [
			["rate_limit", "429 Too many tokens per minute, slow down"],
			["quota", "Monthly usage limit reached: too many tokens this month"],
		] as const) {
			expect(isContextOverflow(piAiFailure(text, "scripted"))).toBe(true);
			expect(errorInfo(failed(text)).code).toBe(code);
		}
	});

	test("a 400 with no body is an overflow from Cerebras alone, as pi-ai reads it", () => {
		const bodyless = "400 status code (no body)";
		expect(overflows(bodyless, "cerebras")).toBe(true);
		expect(overflows(bodyless, "opencode-go")).toBe(false);
		expect(overflows(bodyless)).toBe(false);
	});
});
