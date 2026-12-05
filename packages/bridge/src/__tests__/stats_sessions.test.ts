import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StatsSummary } from "../contract";
import { StatsPricing } from "../stats/pricing";
import { StatsScanner } from "../stats/scanner";
import { StatsStore } from "../stats/store";
import { iso, piTurn, scanned, useStatsEnvs, writeJsonl } from "./helpers/stats-env";

const env = useStatsEnvs();

describe("Claude Code", () => {
	test("streamed copies count once at their full output; advisor and sub-agent runs; appends resume; deleted history stays", async () => {
		const e = env();
		const now = Date.now();
		const dir = join(e.paths.claudeDirs[0] as string, "proj");
		mkdirSync(join(dir, "sess-1", "subagents"), { recursive: true });
		const line = (id: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
			type: "assistant",
			timestamp: iso(now),
			sessionId: "sess-1",
			cwd: e.root,
			message: { id, model: "claude-sonnet-4-5-20250929", usage },
			...extra,
		});
		const lines = [
			line("msg-1", { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000 }, { requestId: "req-1" }),
			line("msg-1", { input_tokens: 1000, output_tokens: 600, cache_read_input_tokens: 5000 }, { requestId: "req-1" }),
			line(
				"msg-1",
				{ input_tokens: 1000, output_tokens: 600, cache_read_input_tokens: 5000 },
				{ requestId: "req-btw", isSidechain: true },
			),
			line("msg-noreq", { input_tokens: 500, output_tokens: 100 }),
			line("msg-noreq", { input_tokens: 500, output_tokens: 100 }),
			line("msg-adv", {
				input_tokens: 100,
				output_tokens: 50,
				iterations: [{ type: "advisor_message", model: "claude-opus-4-5", input_tokens: 200, output_tokens: 100 }],
			}),
		];
		const main = join(dir, "sess-1.jsonl");
		writeJsonl(main, lines);
		const sub = join(dir, "sess-1", "subagents", "agent-1.jsonl");
		writeFileSync(sub.replace(/\.jsonl$/, ".meta.json"), JSON.stringify({ agentType: "Explore" }));
		writeJsonl(sub, [line("msg-sub", { input_tokens: 400, output_tokens: 80 }, { model: "claude-haiku-4-5" })]);

		const engine = await scanned(e);
		try {
			const s = engine.summary({ range: "week" });
			expect(StatsSummary.safeParse(s).success).toBe(true);
			expect(s.totals.tokens.uncachedInput).toBe(2200);
			expect(s.totals.tokens.output).toBe(930);
			expect(s.totals.tokens.cachedInput).toBe(5000);
			expect(s.subagents.map((a) => [a.name, a.runs]).sort()).toEqual([
				["Explore", 1],
				["advisor", 1],
			]);
			expect(s.totals.sessions).toBe(1);

			writeJsonl(main, [...lines, line("msg-2", { input_tokens: 300, output_tokens: 70 })]);
			await engine.scan();
			expect(engine.summary({ range: "week" }).totals.tokens.uncachedInput).toBe(2500);

			unlinkSync(main);
			await engine.scan();
			expect(engine.summary({ range: "week" }).totals.tokens.uncachedInput).toBe(2500);
		} finally {
			engine.dispose();
		}
	});

	const reply = (e: { root: string }, session: string, id: string, ms: number, output: number) => ({
		type: "assistant",
		timestamp: iso(ms),
		sessionId: session,
		cwd: e.root,
		message: { id, model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: output } },
	});
	const costState = (session: string, models: Record<string, Record<string, number>>) => ({
		type: "cost-state",
		sessionId: session,
		modelUsage: models,
	});

	test("the session's cost-state ledger adds what the transcript never recorded", async () => {
		const e = env();
		const dir = join(e.paths.claudeDirs[0] as string, "proj");
		mkdirSync(dir, { recursive: true });
		writeJsonl(join(dir, "s2.jsonl"), [
			reply(e, "s2", "m1", Date.now(), 400),
			costState("s2", {
				"claude-opus-5-5": { inputTokens: 10, outputTokens: 1000, webSearchRequests: 2 },
				"claude-haiku-5-5": { inputTokens: 5000, outputTokens: 100 },
			}),
		]);
		const engine = await scanned(e);
		try {
			const s = engine.summary({ range: "week" });
			expect(s.totals.tokens.output).toBe(1100);
			expect(s.totals.tokens.uncachedInput).toBe(5010);
			expect(s.totals.turns).toBe(1);
			// Opus: 1,000 output at $20/M and 2 searches at $0.01; Haiku: 5,000 input at $0.10/M and 100 output at $0.50/M.
			expect(s.totals.cost.total).toBeCloseTo(10 * 4e-6 + 1000 * 20e-6 + 0.02 + 5000 * 0.1e-6 + 100 * 0.5e-6, 10);
		} finally {
			engine.dispose();
		}
	});

	test("a scan stopped after the transcript commits leaves the session's residual for the next scan", async () => {
		const e = env();
		const dir = join(e.paths.claudeDirs[0] as string, "proj");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "s3.jsonl");
		writeJsonl(file, [
			reply(e, "s3", "m1", Date.now(), 400),
			costState("s3", { "claude-opus-5-5": { inputTokens: 10, outputTokens: 1000 } }),
		]);
		const store = new StatsStore(e.paths.dbPath);
		const scanner = new StatsScanner(store, new StatsPricing({ disableRemote: true }), e.paths);
		const stopsAfterTranscript = {
			get aborted() {
				return store.getCursor(file) !== undefined;
			},
		} as AbortSignal;
		await scanner.scanAll(stopsAfterTranscript);
		expect(store.pendingResiduals()).toEqual(["claude:s3"]);
		store.close();
		const engine = await scanned(e);
		try {
			expect(engine.summary({ range: "week" }).totals.tokens.output).toBe(1000);
			expect(engine.store.pendingResiduals()).toEqual([]);
		} finally {
			engine.dispose();
		}
	});

	test("of two files' ledgers for one session, the residual follows the larger, whichever is read last", async () => {
		const e = env();
		const dir = join(e.paths.claudeDirs[0] as string, "proj");
		mkdirSync(dir, { recursive: true });
		const ms = Date.now() - 60_000;
		const opus = (outputTokens: number) => ({ "claude-opus-5-5": { inputTokens: 20, outputTokens } });
		writeJsonl(join(dir, "a.jsonl"), [reply(e, "s4", "m1", ms, 500), costState("s4", opus(1000))]);
		writeJsonl(join(dir, "b.jsonl"), [reply(e, "s4", "m2", ms + 1000, 500), costState("s4", opus(2000))]);
		utimesSync(join(dir, "a.jsonl"), new Date(ms), new Date(ms));
		const engine = await scanned(e);
		try {
			expect(engine.summary({ range: "week" }).totals.tokens.output).toBe(2000);
		} finally {
			engine.dispose();
		}
	});
});

describe("pi", () => {
	test("forks, cache pings, recorded costs, and a sub-agent with its own file counted once under its parent", async () => {
		const e = env();
		const t1 = Date.now() - 120_000;
		const t2 = Date.now() - 60_000;
		const parent = join(e.paths.piSessionsDir, "parent.jsonl");
		const parentLines = [
			{ type: "session", id: "pi-parent", cwd: e.root, timestamp: iso(t1) },
			piTurn(t1 + 1000, { input: 2000, output: 1000, cacheRead: 25_000, cost: { total: 0.04 } }),
			{
				type: "custom",
				customType: "cache-ping",
				timestamp: iso(t1 + 1500),
				data: {
					provider: "anthropic",
					model: "claude-opus-5-5",
					usage: { cacheRead: 25_000, output: 1, cost: { total: 0.005 } },
				},
			},
			{
				type: "custom_message",
				customType: "agent-result",
				timestamp: iso(t1 + 2000),
				details: {
					runs: [
						{
							agent: "chad",
							continueId: "chad-1",
							status: "done",
							usage: { input: 500, output: 200, cost: 0.01 },
							messages: [],
						},
					],
				},
			},
		];
		writeJsonl(parent, parentLines);
		writeJsonl(join(e.paths.piSessionsDir, "fork.jsonl"), [
			{ type: "session", id: "pi-fork", cwd: e.root, parentSession: parent, timestamp: iso(t2) },
			parentLines[1],
			piTurn(t2 + 1000, { input: 1000, output: 500, cost: { total: 0 } }),
		]);
		writeJsonl(join(e.paths.piSubSessionsDir, `${iso(t1 + 1600).replace(/[:.]/g, "-")}_chad-1.jsonl`), [
			{ type: "session", id: "chad-1", cwd: e.root, timestamp: iso(t1 + 1600) },
			piTurn(
				t1 + 1700,
				{ input: 500, output: 200, cost: { total: 0.01 } },
				{ provider: "deepseek", model: "deepseek-flash" },
			),
		]);
		const engine = await scanned(e);
		try {
			const s = engine.summary({ range: "week" });
			expect(s.totals.turns).toBe(3);
			expect(s.totals.tokens.uncachedInput).toBe(3500);
			expect(s.totals.tokens.output).toBe(1701);
			expect(s.totals.costSource).toBe("mixed");
			expect(s.totals.sessions).toBe(2);
			expect(s.subagents).toHaveLength(1);
			expect(s.subagents[0]).toMatchObject({ name: "chad", runs: 1, turns: 1 });
			expect(s.subagents[0]?.costUsd).toBeCloseTo(0.01, 12);
		} finally {
			engine.dispose();
		}
	});

	test("a cache bust is judged against the last turn the previous scan read", async () => {
		const e = env();
		const t = Date.now() - 600_000;
		const file = join(e.paths.piSessionsDir, "busts.jsonl");
		writeJsonl(file, [
			{ type: "session", id: "pi-busts", cwd: e.root, timestamp: iso(t) },
			piTurn(t + 1000, { input: 100, output: 10, cacheRead: 90_000, cost: { total: 0.05 } }),
		]);
		const engine = await scanned(e);
		try {
			appendFileSync(
				file,
				`${JSON.stringify(piTurn(t + 2000, { input: 100, output: 10, cacheWrite: 90_000, cost: { total: 0.6 } }))}\n`,
			);
			await engine.scan();
			expect(engine.summary({ range: "week" }).totals.busts).toBe(1);
		} finally {
			engine.dispose();
		}
	});

	test("a session file read again from its start counts the busts a cold read does, no more", async () => {
		const e = env();
		const t = Date.now() - 600_000;
		const file = join(e.paths.piSessionsDir, "steady.jsonl");
		writeJsonl(file, [
			{ type: "session", id: "pi-steady", cwd: e.root, timestamp: iso(t) },
			piTurn(t + 1000, { input: 100, output: 10, cacheWrite: 50_000, cost: { total: 0.3 } }),
			piTurn(t + 2000, { input: 100, output: 10, cacheRead: 50_000, cost: { total: 0.03 } }),
		]);
		const engine = await scanned(e);
		try {
			expect(engine.summary({ range: "week" }).totals.busts).toBe(0);
			const body = readFileSync(file, "utf8");
			writeFileSync(`${file}.tmp`, body);
			renameSync(`${file}.tmp`, file);
			await engine.scan();
			expect(engine.summary({ range: "week" }).totals.busts).toBe(0);
		} finally {
			engine.dispose();
		}
	});
});
