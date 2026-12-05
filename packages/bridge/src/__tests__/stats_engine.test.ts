import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StatsSummary } from "../contract";
import { StatsPricing } from "../stats/pricing";
import { machineStats } from "../stats/service";
import { StatsStore } from "../stats/store";
import { repriceCalls } from "../stats/store-reprice";
import { iso, piTurn, scanned, useStatsEnvs, writeJsonl } from "./helpers/stats-env";

const env = useStatsEnvs();

describe("databases and other agents", () => {
	test("OpenCode 2.x, Grok Build, Gemini CLI and an idle WAL-mode Antigravity database all ingest", async () => {
		const e = env();
		const now = Date.now();
		const oc = new Database(join(e.paths.opencodeHome, "opencode.db"), { create: true });
		oc.run(
			"CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, agent TEXT, time_created INTEGER, time_updated INTEGER)",
		);
		oc.run(
			"CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
		);
		oc.run("INSERT INTO session_v2 VALUES ('ses_1', NULL, ?, 'build', ?, ?)", [e.root, now, now]);
		for (let i = 0; i < 150; i++) {
			oc.run("INSERT INTO session_message VALUES (?, 'ses_1', 'assistant', ?, ?, ?)", [
				`msg_${i}`,
				now - i,
				now,
				JSON.stringify({
					time: { created: now - i },
					model: { providerID: "openai", id: "gpt-5.5" },
					tokens: { input: 4000, output: 1000, reasoning: 200, cache: { read: 1000, write: 0 } },
					cost: 0,
				}),
			]);
		}
		oc.close(false);
		mkdirSync(join(e.paths.grokHome, "sessions", "g-1"), { recursive: true });
		writeJsonl(join(e.paths.grokHome, "sessions", "g-1", "updates.jsonl"), [
			{
				params: {
					sessionId: "g-1",
					_meta: { agentTimestampMs: now },
					update: {
						sessionUpdate: "turn_completed",
						promptId: "p1",
						model: "grok-4.6",
						usage: { inputTokens: 3000, cachedReadTokens: 1000, outputTokens: 500, costUsdTicks: 50_000_000 },
					},
				},
			},
		]);
		mkdirSync(join(e.paths.geminiHome, "proj", "chats"), { recursive: true });
		writeFileSync(
			join(e.paths.geminiHome, "proj", "chats", "session-1.json"),
			JSON.stringify({
				sessionId: "gem-1",
				messages: [
					{
						id: "gm1",
						type: "gemini",
						timestamp: iso(now),
						model: "gemini-2.5-pro",
						tokens: { input: 2000, cached: 500, output: 400, thoughts: 100 },
					},
				],
			}),
		);
		const agyPath = join(e.root, "antigravity-cli", "conversations", "conv-1.db");
		const agy = new Database(agyPath, { create: true });
		agy.run("PRAGMA journal_mode = WAL");
		agy.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB)");
		agy.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
		// steps.metadata: #8 completed_at {#1 seconds}, #9 usage {#2 input 1000, #3 output 200, #5 cache read 500, #11 "r1"}.
		const usage = [0x10, 0xe8, 0x07, 0x18, 0xc8, 0x01, 0x28, 0xf4, 0x03, 0x5a, 0x02, 0x72, 0x31];
		const seconds = Math.floor(now / 1000);
		const ts = [0x08, ...varint(seconds)];
		agy.run("INSERT INTO steps VALUES (1, 15, ?)", [
			new Uint8Array([0x42, ts.length, ...ts, 0x4a, usage.length, ...usage]),
		]);
		agy.close(false);
		for (const suffix of ["-wal", "-shm"]) if (existsSync(`${agyPath}${suffix}`)) unlinkSync(`${agyPath}${suffix}`);

		const engine = await scanned(e);
		try {
			const s = engine.summary({ range: "day" });
			expect(StatsSummary.safeParse(s).success).toBe(true);
			expect(s.harnesses.map((h) => h.harness).sort()).toEqual(["antigravity", "gemini", "grok", "opencode"]);
			const by = (h: string) => s.harnesses.find((x) => x.harness === h);
			expect(by("opencode")?.turns).toBe(150);
			expect(by("opencode")?.tokens.output).toBe(150 * 1200);
			expect(by("gemini")?.tokens).toMatchObject({ uncachedInput: 1500, cachedInput: 500, output: 500 });
			expect(by("grok")?.costUsd).toBeCloseTo(0.005, 12);
			expect(by("antigravity")?.tokens).toMatchObject({ uncachedInput: 1000, cachedInput: 500, output: 200 });
			expect(existsSync(`${agyPath}-shm`)).toBe(false);
		} finally {
			engine.dispose();
		}
	});

	test("Codex subtracts cached input, collapses repeats and prices the priority tier", async () => {
		const e = env();
		const now = iso(Date.now());
		const event = {
			timestamp: now,
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					total_token_usage: {
						input_tokens: 10_000,
						cached_input_tokens: 8_000,
						output_tokens: 1_000,
						reasoning_output_tokens: 400,
						total_tokens: 11_000,
					},
					last_token_usage: {
						input_tokens: 10_000,
						cached_input_tokens: 8_000,
						output_tokens: 1_000,
						reasoning_output_tokens: 400,
					},
				},
			},
		};
		writeJsonl(join(e.paths.codexHome, "sessions", "rollout-2026-00000000-0000-4000-8000-000000000001.jsonl"), [
			{ timestamp: now, type: "session_meta", payload: { id: "codex-1", cwd: e.root, model_provider: "openai" } },
			{ timestamp: now, type: "turn_context", payload: { model: "gpt-5.4", effort: "high" } },
			{
				timestamp: now,
				type: "event_msg",
				payload: { type: "thread_settings_applied", thread_settings: { service_tier: "priority" } },
			},
			event,
			event,
		]);
		const engine = await scanned(e);
		try {
			const s = engine.summary({ range: "week" });
			expect(s.totals.tokens).toMatchObject({
				uncachedInput: 2_000,
				cachedInput: 8_000,
				output: 1_000,
				reasoning: 400,
			});
			expect(s.totals.speedCost.fast).toBeGreaterThan(0);
			expect(s.totals.speedCost.premium).toBeGreaterThan(0);
		} finally {
			engine.dispose();
		}
	});

	test("a rollout with per-response usage records counts them, not its token_count copies; a fork's replay counts once", async () => {
		const e = env();
		const now = iso(Date.now());
		const usage = (input: number, output: number) => ({
			input_tokens: input,
			cached_input_tokens: 0,
			output_tokens: output,
			reasoning_output_tokens: 0,
			total_tokens: input + output,
		});
		const record = (id: string, input: number, output: number) => ({
			timestamp: now,
			type: "token_usage_record",
			payload: { response_id: id, usage: usage(input, output) },
		});
		const count = (total: [number, number], last: [number, number]) => ({
			timestamp: now,
			type: "event_msg",
			payload: { type: "token_count", info: { total_token_usage: usage(...total), last_token_usage: usage(...last) } },
		});
		const lines = (id: string, extra: object[]) => [
			{ timestamp: now, type: "session_meta", payload: { id, cwd: e.root, model_provider: "openai" } },
			{ timestamp: now, type: "turn_context", payload: { model: "gpt-5.4" } },
			record("resp_1", 1000, 10),
			count([1000, 10], [1000, 10]),
			record("resp_2", 2000, 20),
			count([3000, 30], [2000, 20]),
			...extra,
		];
		const dir = join(e.paths.codexHome, "sessions");
		writeJsonl(join(dir, "rollout-a-00000000-0000-4000-8000-00000000000a.jsonl"), lines("codex-a", []));
		writeJsonl(
			join(dir, "rollout-b-00000000-0000-4000-8000-00000000000b.jsonl"),
			lines("codex-b", [record("resp_3", 3000, 30), count([6000, 60], [3000, 30])]),
		);
		const engine = await scanned(e);
		try {
			const t = engine.summary({ range: "week" }).totals;
			expect(t.turns).toBe(3);
			expect(t.tokens).toMatchObject({ uncachedInput: 6000, output: 60 });
		} finally {
			engine.dispose();
		}
	});
});

describe("engine", () => {
	test("the worker serves stats.summary off the main thread", async () => {
		const e = env();
		const now = Date.now();
		writeJsonl(join(e.paths.piSessionsDir, "s1.jsonl"), [
			{ type: "session", id: "w-1", cwd: e.root, timestamp: iso(now) },
			piTurn(now, { input: 5000, output: 1000, cacheRead: 20_000, cost: { total: 0 } }, { model: "claude-sonnet-4-5" }),
		]);
		const service = machineStats(e.paths.piSessionsDir, e.paths.dbPath, () => {}, e.paths, {
			disableRemotePricing: true,
		});
		try {
			const res = await service.summary({ range: "month", refresh: true });
			expect(res.status).toBe("accepted");
			if (res.status === "accepted") {
				expect(res.totals.turns).toBe(1);
				expect(res.totals.tokens.uncachedInput).toBe(5000);
				expect(res.totals.cost.total).toBeCloseTo((5000 * 3 + 1000 * 15 + 20_000 * 0.3) / 1e6, 10);
			}
		} finally {
			await service.dispose();
		}
	});

	test("active time counts only the gaps between turns inside the window", async () => {
		const e = env();
		const start = Date.now() - 10 * 86_400_000;
		const recent = Date.now() - 2 * 3_600_000;
		const turn = (ms: number) =>
			piTurn(ms, { input: 100, output: 10, cost: { total: 0.001 } }, { model: "claude-sonnet-4-6" });
		writeJsonl(join(e.paths.piSessionsDir, "long.jsonl"), [
			{ type: "session", id: "long-1", cwd: e.root, timestamp: iso(start) },
			turn(start + 60_000),
			turn(start + 6 * 60_000),
			turn(recent),
			turn(recent + 4 * 60_000),
		]);
		const engine = await scanned(e);
		try {
			expect(engine.summary({ range: "week" }).totals.activeMs).toBe(4 * 60_000);
			expect(engine.summary({ range: "month" }).totals.activeMs).toBe(9 * 60_000);
		} finally {
			engine.dispose();
		}
	});

	test("a ledger from another schema version is rebuilt, not reused", () => {
		const e = env();
		mkdirSync(dirname(e.paths.dbPath), { recursive: true });
		const old = new Database(e.paths.dbPath, { create: true });
		old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		old.run("INSERT INTO meta VALUES ('schema_version', '3')");
		old.run("CREATE TABLE turns_daily (day TEXT, harness TEXT, cost_total REAL)");
		old.run("INSERT INTO turns_daily VALUES ('2026-11-01', 'pi', 9999)");
		old.close(false);
		const store = new StatsStore(e.paths.dbPath);
		try {
			expect(store.db.query("SELECT COUNT(*) AS n FROM turns_daily").get()).toEqual({ n: 0 });
			expect(store.meta("schema_version")).toBe("4");
		} finally {
			store.close();
		}
	});

	test("new prices re-price stored calls without re-reading their files", async () => {
		const e = env();
		const now = Date.now();
		const file = join(e.paths.piSessionsDir, "unknown.jsonl");
		writeJsonl(file, [
			{ type: "session", id: "r-1", cwd: e.root, timestamp: iso(now) },
			piTurn(now, { input: 1_000_000, cost: { total: 0 } }, { provider: "custom", model: "brand-new-model-x" }),
		]);
		const engine = await scanned(e);
		try {
			expect(engine.summary({ range: "week" }).totals).toMatchObject({ unpricedTurns: 1, cost: { total: 0 } });
			unlinkSync(file);
			const book = engine.pricing.book;
			book.setCatalog(new Map([["custom/brand-new-model-x", { input: 4.5, output: 12 }]]));
			expect(repriceCalls(engine.store.db, book, Date.now())).toBe(1);
			const after = engine.summary({ range: "week" }).totals;
			expect(after.unpricedTurns).toBe(0);
			expect(after.cost.total).toBeCloseTo(4.5, 10);
		} finally {
			engine.dispose();
		}
	});

	test("the prices version follows the catalog's content: a new download of the same cards re-prices nothing", () => {
		const e = env();
		const cachePath = join(e.root, "pricing.json");
		const cached = (cards: object) => {
			writeFileSync(cachePath, JSON.stringify({ version: 2, fetchedAt: Date.now(), cards }));
			return new StatsPricing({ cachePath, disableRemote: true }).version();
		};
		const bundled = new StatsPricing({ disableRemote: true }).version();
		expect(cached({})).toBe(bundled);
		expect(cached({ "custom/brand-new-model-x": { input: 4.5, output: 12 } })).not.toBe(bundled);
	});
});

function varint(n: number): number[] {
	const out: number[] = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v % 0x80) | 0x80);
		v = Math.floor(v / 0x80);
	}
	out.push(v);
	return out;
}
