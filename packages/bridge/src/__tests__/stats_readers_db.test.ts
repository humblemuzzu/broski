import { describe, expect, test } from "bun:test";
import { agyConversation, agyTranscriptCalls } from "../stats/core/readers/agy";
import { type OpencodeRow, opencodeCall, opencodeResidual, reasoningApartModels } from "../stats/core/readers/opencode";

const T0 = Date.parse("2026-11-20T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("OpenCode", () => {
	const row = (created: number, extra: Partial<OpencodeRow> = {}): OpencodeRow => ({
		sessionId: "ses_1",
		created,
		provider: "openai",
		model: "gpt-5.5",
		variant: "high",
		input: 100,
		output: 50,
		reasoning: 20,
		cacheRead: 1000,
		cacheWrite: 0,
		cost: 0.01,
		errorName: "",
		...extra,
	});

	test("reasoning is inside output until 2026-04-06T03:44:46Z and beside it after, or always for a model that reports it beside", () => {
		const before = row(Date.parse("2026-04-06T03:44:45Z"));
		const after = row(Date.parse("2026-04-06T03:44:46Z"));
		expect(opencodeCall(before, new Set(), undefined)?.tokens.output).toBe(50);
		expect(opencodeCall(after, new Set(), undefined)?.tokens.output).toBe(70);
		const beside = row(Date.parse("2026-01-01T00:00:00Z"), {
			provider: "opencode",
			model: "grok-code",
			output: 5,
			reasoning: 30,
		});
		const apart = reasoningApartModels([beside]);
		expect(opencodeCall(beside, apart, undefined)?.tokens.output).toBe(35);
	});

	test("input held the cache reads in the known eras, and the key is the call's start, provider and model", () => {
		const old = opencodeCall(
			row(Date.parse("2025-11-01T00:00:00Z"), { input: 1500, cacheRead: 1000, cacheWrite: 100 }),
			new Set(),
			undefined,
		);
		expect(old?.tokens.input).toBe(400);
		const anthropic = opencodeCall(
			row(Date.parse("2026-03-28T00:00:00Z"), {
				provider: "anthropic",
				model: "claude-opus-4-5",
				input: 1100,
				cacheRead: 1000,
			}),
			new Set(),
			undefined,
		);
		expect(anthropic?.tokens.input).toBe(100);
		const c = opencodeCall(row(T0), new Set(), "explore");
		expect(c).toMatchObject({
			key: `${T0}|openai|gpt-5.5`,
			kind: "subagent",
			agent: "explore",
			effort: "high",
			trustStored: false,
		});
	});

	test("a failed or aborted request is a call even with no tokens; an empty row is not", () => {
		const empty = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		expect(opencodeCall(row(T0, empty), new Set(), undefined)).toBeUndefined();
		expect(opencodeCall(row(T0, { ...empty, errorName: "APIError" }), new Set(), undefined)).toMatchObject({
			error: true,
			aborted: false,
		});
		expect(opencodeCall(row(T0, { ...empty, errorName: "MessageAbortedError" }), new Set(), undefined)).toMatchObject({
			error: false,
			aborted: true,
		});
	});

	test("the session counters' excess over the rows is the residual", () => {
		const rows = [row(T0), row(T0 + 1)];
		const residual = opencodeResidual(
			"ses_1",
			{ input: 260, output: 130, reasoning: 40, cacheRead: 2000, cacheWrite: 50 },
			rows,
			"openai",
			"gpt-5.5",
			T0,
			new Set(),
			undefined,
		);
		expect(residual?.tokens).toEqual({
			input: 60,
			cacheRead: 0,
			cacheWrite: 50,
			cacheWrite1h: 0,
			output: 30,
			reasoning: 0,
		});
		expect(
			opencodeResidual(
				"ses_1",
				{ input: 200, output: 100, reasoning: 40, cacheRead: 2000, cacheWrite: 0 },
				rows,
				"openai",
				"gpt-5.5",
				T0,
				new Set(),
				undefined,
			),
		).toBeUndefined();
	});
});

/** Protobuf wire encoding, enough to build agy's records from their field numbers. */
const pb = {
	varint(n: number): number[] {
		const out: number[] = [];
		let v = n;
		while (v >= 0x80) {
			out.push((v % 0x80) | 0x80);
			v = Math.floor(v / 0x80);
		}
		out.push(v);
		return out;
	},
	int(field: number, n: number): number[] {
		return [...pb.varint(field * 8), ...pb.varint(n)];
	},
	bytes(field: number, b: number[] | Uint8Array): number[] {
		return [...pb.varint(field * 8 + 2), ...pb.varint(b.length), ...b];
	},
	str(field: number, s: string): number[] {
		return pb.bytes(field, [...new TextEncoder().encode(s)]);
	},
	time(field: number, ms: number): number[] {
		return pb.bytes(field, pb.int(1, Math.floor(ms / 1000)));
	},
};

function usageMsg(
	id: string,
	input: number,
	cacheRead: number,
	thinking: number,
	response: number,
	model = 1532,
): number[] {
	return [
		...pb.int(1, model),
		...pb.int(2, input),
		...pb.int(3, thinking + response),
		...pb.int(5, cacheRead),
		...pb.int(6, 24),
		...pb.int(9, thinking),
		...pb.int(10, response),
		...pb.str(11, id),
	];
}

describe("Antigravity", () => {
	test("each call once by response id, dated by its step, named by its generation, retries and compaction included", () => {
		const u1 = usageMsg("resp-1", 1000, 50_000, 300, 200);
		const u2 = usageMsg("resp-2", 800, 60_000, 0, 100);
		const compact = usageMsg("resp-c", 500, 40_000, 0, 900);
		const gen = (u: number[]) =>
			new Uint8Array(
				pb.bytes(1, [
					...pb.int(3, 1532),
					...pb.bytes(4, u),
					...pb.bytes(17, pb.bytes(2, u)),
					...pb.str(19, "gemini-4-neon"),
					...pb.str(21, "Gemini 4 Neon (High)"),
				]),
			);
		const step = (u: number[], ms: number, retries: number[][] = []) =>
			new Uint8Array([...pb.time(8, ms), ...pb.bytes(9, u), ...retries.flatMap((r) => pb.bytes(28, pb.bytes(2, r)))]);
		const conv = agyConversation(
			"conv-1",
			{
				gens: [
					{ idx: 0, data: gen(u1) },
					{ idx: 1, data: gen(u2) },
				],
				steps: [
					{ idx: 3, type: 15, metadata: step(u1, T0) },
					{ idx: 7, type: 15, metadata: step(u2, T0 + 60_000) },
					{
						idx: 9,
						type: 23,
						metadata: new Uint8Array([...pb.time(8, T0 + 120_000), ...pb.bytes(28, pb.bytes(2, compact))]),
					},
				],
				trajectory: new Uint8Array([
					...pb.str(7, "file:///Users/me/My%20Repo"),
					...pb.int(17, 1),
					...pb.str(5, "parent-conv"),
				]),
			},
			0,
		);
		expect(conv.calls.map((c) => [c.key, c.ms, c.model, c.kind, c.tokens.output, c.tokens.reasoning])).toEqual([
			["resp-1", T0, "gemini-4-neon", "subagent", 500, 300],
			["resp-2", T0 + 60_000, "gemini-4-neon", "subagent", 100, 0],
			["resp-c", T0 + 120_000, "gemini-4-neon", "compaction", 900, 0],
		]);
		expect(conv.calls[0]).toMatchObject({ provider: "google", effort: "high", agent: "subagent" });
		expect(conv).toMatchObject({ cwd: "/Users/me/My Repo", subagent: true, parentId: "parent-conv" });
	});

	test("the brain transcript adds only the calls the database lacks, each under its own key though step numbers repeat", () => {
		const known = [{ input: 1000, cacheRead: 50_000, output: 500 }];
		const line = (step: number, ms: number, input: number, cacheRead: number, output: number) =>
			JSON.stringify({
				step_index: step,
				type: "PLANNER_RESPONSE",
				created_at: iso(ms),
				model: "gemini-4-neon-high",
				input_tokens: input,
				cache_read_tokens: cacheRead,
				output_tokens: output,
			});
		const lines = [line(3, T0, 1000, 50_000, 500), line(8, T0 + 1, 70, 9, 7), line(8, T0 + 60_000, 80, 9, 7)];
		const extra = agyTranscriptCalls("conv-1", lines, known, false);
		expect(extra.map((c) => c.tokens.input)).toEqual([70, 80]);
		expect(new Set(extra.map((c) => c.key)).size).toBe(2);
		expect(agyTranscriptCalls("conv-1", lines, known, false).map((c) => c.key)).toEqual(extra.map((c) => c.key));
	});
});
