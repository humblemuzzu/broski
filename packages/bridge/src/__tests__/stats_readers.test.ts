import { describe, expect, test } from "bun:test";
import {
	addToTranscript,
	claudeEntryUsage,
	claudeLedgerResidual,
	type LedgerTotals,
} from "../stats/core/readers/claude";
import { initPiState, type PiContext, piEntryUsage } from "../stats/core/readers/pi";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const ctx = (children: string[] = [], parents: string[] = []): PiContext => ({
	parentExists: (p) => parents.includes(p),
	childExists: (id) => children.includes(id),
});
const assistantAt = (ms: number, usage: Record<string, unknown>, stopReason: string) => ({
	type: "message",
	timestamp: iso(ms),
	message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", usage, stopReason },
});

describe("pi", () => {
	const assistant = (ms: number, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		type: "message",
		timestamp: iso(ms),
		message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", timestamp: ms, usage, ...extra },
	});

	test("every usage-bearing entry kind counts; reasoning stays inside output", () => {
		const state = initPiState();
		piEntryUsage(state, { type: "session", id: "s", cwd: "/w", timestamp: iso(T0) }, ctx());
		const entries = [
			assistant(T0 + 1, {
				input: 10,
				output: 20,
				reasoning: 5,
				cacheRead: 30,
				cacheWrite: 40,
				cacheWrite1h: 40,
				cost: { total: 0.5 },
			}),
			{ type: "compaction", timestamp: iso(T0 + 2), usage: { input: 100, output: 10, cost: { total: 0.1 } } },
			{ type: "branch_summary", timestamp: iso(T0 + 3), usage: { input: 7, output: 1 } },
			{
				type: "usage",
				kind: "cache_warm",
				provider: "anthropic",
				model: "claude-opus-5-5",
				timestamp: iso(T0 + 4),
				usage: { cacheRead: 1000, output: 1 },
			},
			{
				type: "custom",
				customType: "cache-ping",
				timestamp: iso(T0 + 5),
				data: { provider: "anthropic", model: "claude-opus-5-5", usage: { cacheRead: 2000, output: 1 } },
			},
			{
				type: "message",
				timestamp: iso(T0 + 6),
				message: { role: "toolResult", toolName: "web_search", usage: { input: 50, output: 5 } },
			},
		];
		const calls = entries.flatMap((e) => piEntryUsage(state, e, ctx()).calls);
		expect(calls.map((c) => c.kind)).toEqual([
			"main",
			"compaction",
			"compaction",
			"cache-ping",
			"cache-ping",
			"nested",
		]);
		expect(calls[0]?.tokens).toEqual({
			input: 10,
			cacheRead: 30,
			cacheWrite: 40,
			cacheWrite1h: 40,
			output: 20,
			reasoning: 5,
		});
		expect(calls[0]?.storedUsd).toBe(0.5);
		expect(calls[0]?.trustStored).toBe(true);
		expect(calls[5]?.model).toBe("");
	});

	test("an imported session counts nothing, and a fork's copied prefix is the parent's", () => {
		const imported = initPiState();
		piEntryUsage(imported, { type: "session_info", timestamp: iso(T0), name: "[opencode] fix the build" }, ctx());
		expect(piEntryUsage(imported, assistant(T0 + 1, { input: 1, output: 1 }), ctx()).calls).toEqual([]);
		const fork = initPiState();
		piEntryUsage(
			fork,
			{ type: "session", id: "f", parentSession: "/p.jsonl", timestamp: iso(T0 + 10) },
			ctx([], ["/p.jsonl"]),
		);
		expect(piEntryUsage(fork, assistant(T0 + 1, { input: 1, output: 1 }), ctx()).calls).toEqual([]);
		expect(
			piEntryUsage(fork, { ...assistant(T0 + 11, { input: 1, output: 1 }), timestamp: iso(T0 + 11) }, ctx()).calls,
		).toHaveLength(1);
	});

	test("a sub-agent run with its own session file is counted there; a run without one, from its embedded replies", () => {
		const reply = {
			role: "assistant",
			provider: "deepseek",
			model: "deepseek-flash",
			timestamp: T0 + 50,
			usage: { input: 9, output: 3, cost: { total: 0.001 } },
		};
		const nested = {
			role: "toolResult",
			toolName: "finder",
			details: { agent: "finder", usage: { input: 4, output: 2, cost: 0.0004 }, model: "deepseek/deepseek-flash" },
		};
		const entry = {
			type: "custom_message",
			customType: "agent-result",
			timestamp: iso(T0 + 60),
			details: {
				runs: [
					{
						agent: "delegate",
						continueId: "delegate-1",
						status: "done",
						usage: { input: 100, output: 50, cost: 0.2 },
						messages: [],
					},
					{
						agent: "chad",
						continueId: "chad-2",
						status: "error",
						usage: { input: 70, output: 7, cost: 0.07 },
						model: "anthropic/claude-sonnet-5-5",
					},
					{ agent: "Task", status: "done", usage: { input: 9, output: 3, cost: 0.001 }, messages: [reply, nested] },
				],
			},
		};
		const usage = piEntryUsage(initPiState(), entry, ctx(["delegate-1"]));
		expect(usage.runs.map((r) => [r.agent, r.failed, r.calls.length])).toEqual([
			["delegate", false, 0],
			["chad", true, 1],
			["Task", false, 1],
			["finder", false, 1],
		]);
		expect(usage.children).toEqual(["delegate-1", "chad-2"]);
		expect(usage.calls.map((c) => [c.agent, c.model, c.tokens.input])).toEqual([
			["chad", "claude-sonnet-5-5", 70],
			["Task", "deepseek-flash", 9],
			["finder", "deepseek-flash", 4],
		]);
	});

	test("an embedded reply has the key of the same reply in the child's own file", () => {
		const msg = {
			role: "assistant",
			provider: "anthropic",
			model: "claude-opus-5-5",
			timestamp: T0,
			usage: { input: 1, output: 2, cost: { total: 0.1 } },
		};
		const child = initPiState("delegate-9");
		const own = piEntryUsage(child, { type: "message", timestamp: iso(T0), message: msg }, ctx()).calls[0];
		const run = { agent: "delegate", status: "done", usage: { input: 1, output: 2, cost: 0.1 }, messages: [msg] };
		const embed = piEntryUsage(
			initPiState(),
			{ type: "custom_message", customType: "agent-result", timestamp: iso(T0 + 5), details: { runs: [run] } },
			ctx(),
		).calls[0];
		expect(own?.kind).toBe("subagent");
		expect(own?.agent).toBe("delegate");
		expect(embed?.key).toBe(own?.key);
	});

	test("a failed or aborted reply is a call even with no tokens; an empty one is not", () => {
		const state = initPiState();
		const reply = (stopReason: string) =>
			piEntryUsage(state, assistantAt(T0, { input: 0, output: 0, cost: { total: 0 } }, stopReason), ctx()).calls;
		expect(reply("stop")).toEqual([]);
		expect(reply("error").map((c) => [c.error, c.aborted])).toEqual([[true, false]]);
		expect(reply("aborted").map((c) => [c.error, c.aborted])).toEqual([[false, true]]);
	});

	test("pi's stored cost is trusted except for xAI prompts from 200k and post-cut Sonnet 5.5 reads", () => {
		const s = initPiState();
		const grok = (input: number) =>
			piEntryUsage(
				s,
				{
					type: "message",
					timestamp: iso(T0),
					message: {
						role: "assistant",
						provider: "xai",
						model: "grok-4.6",
						timestamp: T0,
						usage: { input, cost: { total: 1 } },
					},
				},
				ctx(),
			).calls[0];
		expect(grok(199_999)?.trustStored).toBe(true);
		expect(grok(200_000)?.trustStored).toBe(false);
		const sonnet = piEntryUsage(
			s,
			{
				type: "message",
				timestamp: iso(T0),
				message: {
					role: "assistant",
					provider: "anthropic",
					model: "claude-sonnet-5-5",
					timestamp: T0,
					usage: { cacheRead: 1, cost: { total: 1 } },
				},
			},
			ctx(),
		).calls[0];
		expect(sonnet?.trustStored).toBe(false);
	});
});

describe("Claude Code", () => {
	const line = (id: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		type: "assistant",
		timestamp: iso(T0),
		sessionId: "s1",
		cwd: "/w",
		requestId: `r-${id}`,
		message: { id, model: "claude-opus-5-5", usage },
		...extra,
	});

	test("message.id is the call; web search, US-only and fast speed are read; advisor iterations are their own calls", () => {
		const usage = claudeEntryUsage(
			{},
			line("m1", {
				input_tokens: 5,
				output_tokens: 100,
				cache_read_input_tokens: 1000,
				cache_creation_input_tokens: 200,
				cache_creation: { ephemeral_1h_input_tokens: 150 },
				server_tool_use: { web_search_requests: 2 },
				inference_geo: "us",
				speed: "fast",
				iterations: [
					{ type: "message" },
					{ type: "advisor_message", model: "claude-fable-5-2", input_tokens: 40, output_tokens: 4 },
				],
			}),
		);
		const [main, advisor] = usage.calls;
		expect(main).toMatchObject({ key: "m1", webSearches: 2, geo: "us", speed: "fast", kind: "main" });
		expect(main?.tokens).toEqual({
			input: 5,
			cacheRead: 1000,
			cacheWrite: 200,
			cacheWrite1h: 150,
			output: 100,
			reasoning: 0,
		});
		expect(advisor).toMatchObject({
			key: "m1:advisor:1",
			model: "claude-fable-5-2",
			kind: "subagent",
			agent: "advisor",
		});
	});

	test("a sub-agent transcript's calls are the sub-agent's; synthetic lines are skipped", () => {
		const calls = claudeEntryUsage({ subagent: "Explore" }, line("m2", { input_tokens: 1, output_tokens: 1 })).calls;
		expect(calls[0]).toMatchObject({ kind: "subagent", agent: "Explore" });
		expect(claudeEntryUsage({}, { ...line("m3", {}), message: { id: "m3", model: "<synthetic>" } }).calls).toEqual([]);
	});

	test("the ledger residual is what cost-state counted beyond the transcript, per model, never negative", () => {
		const ledger = claudeEntryUsage(
			{},
			{
				type: "cost-state",
				sessionId: "s1",
				modelUsage: {
					"claude-opus-5-5[1m]": {
						inputTokens: 100,
						outputTokens: 1000,
						cacheReadInputTokens: 5000,
						cacheCreationInputTokens: 300,
						cacheCreationEphemeral1hInputTokens: 300,
						webSearchRequests: 3,
					},
					"claude-haiku-5-5": { inputTokens: 40, outputTokens: 20 },
				},
			},
		).ledger;
		expect(ledger?.models["claude-opus-5-5"]?.output).toBe(1000);
		const transcript = new Map<string, LedgerTotals>();
		for (const c of claudeEntryUsage(
			{},
			line("m1", {
				input_tokens: 100,
				output_tokens: 400,
				cache_read_input_tokens: 6000,
				server_tool_use: { web_search_requests: 1 },
			}),
		).calls) {
			addToTranscript(transcript, c);
		}
		const residual = claudeLedgerResidual(ledger!, transcript, T0);
		expect(
			residual.map((c) => [
				c.model,
				c.tokens.input,
				c.tokens.output,
				c.tokens.cacheRead,
				c.tokens.cacheWrite,
				c.tokens.cacheWrite1h,
				c.webSearches,
			]),
		).toEqual([
			["claude-opus-5-5", 0, 600, 0, 300, 300, 2],
			["claude-haiku-5-5", 40, 20, 0, 0, 0, 0],
		]);
		expect(residual.every((c) => c.kind === "ledger")).toBe(true);
	});
});
