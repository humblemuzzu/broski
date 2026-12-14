import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageWindow } from "../contract";
import { AGY_USAGE_KEEP_MS, AGY_USAGE_TIMEOUT_MS, antigravitySource } from "../usage/antigravity-usage";
import { machineSystem, type UsageSystem } from "../usage/system";
import { usageReader } from "../usage/usage-reader";

const START = Date.parse("2026-12-04T06:20:00Z");

const AGY_USAGE_JSON = JSON.stringify({
	conversation_id: "",
	status: "SUCCESS",
	response: "Gemini Models\tWeekly Limit Remaining\t47%\t2026-12-08T09:04:33Z\n",
	duration_seconds: 0,
	num_turns: 0,
	usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Claude and GPT models",
					buckets: [
						{ id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
						{ id: "3p-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-04T11:20:00Z" },
					],
				},
				{
					name: "Gemini Models",
					buckets: [
						{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.465, reset_time: "2026-12-08T09:04:33Z" },
						{ id: "gemini-5h", window: "5h", remaining_fraction: 0.955, reset_time: "2026-12-04T10:21:12Z" },
						{ id: "lite-5h", window: "5h", remaining_fraction: 0.4, disabled: true },
						{ id: "gemini-credits", remaining_amount: 120 },
					],
				},
			],
		},
	},
});

/** `AGY_USAGE_JSON`'s windows, read at `START`: an epoch reset of a bucket never used is no reset. */
const AGY_USAGE_WINDOWS: UsageWindow[] = [
	{
		id: "gemini-5h",
		span: "five_hour",
		scope: "Gemini",
		usedPercent: expect.closeTo(4.5, 5),
		resetsAt: Date.parse("2026-12-04T10:21:12Z"),
		history: [{ at: START, usedPercent: expect.closeTo(4.5, 5) }],
	},
	{
		id: "gemini-weekly",
		span: "week",
		scope: "Gemini",
		usedPercent: expect.closeTo(53.5, 5),
		resetsAt: Date.parse("2026-12-08T09:04:33Z"),
		history: [{ at: START, usedPercent: expect.closeTo(53.5, 5) }],
	},
	{
		id: "3p-5h",
		span: "five_hour",
		scope: "Claude and GPT",
		usedPercent: 25,
		resetsAt: Date.parse("2026-12-04T11:20:00Z"),
		history: [{ at: START, usedPercent: 25 }],
	},
	{ id: "3p-weekly", span: "week", scope: "Claude and GPT", usedPercent: 0 },
];

function fakeSystem(run: UsageSystem["run"], now: () => number = () => START): UsageSystem {
	return { now, run };
}

describe("Antigravity's plan usage, from official `agy usage --json`", () => {
	test("parses Gemini 5h/weekly then Claude and GPT 5h/weekly, skipping unused epoch resets and disabled buckets", async () => {
		const calls: Array<{ argv: readonly string[]; timeoutMs: number }> = [];
		const system = fakeSystem(async (argv, timeoutMs) => {
			calls.push({ argv, timeoutMs });
			return AGY_USAGE_JSON;
		});
		const source = antigravitySource(system, { cliPath: () => "/usr/local/bin/agy", plan: () => "Google AI Ultra" });
		const result = await usageReader([source], () => START).read();
		if (result.status !== "accepted") throw new Error("usage was not read");
		expect(calls).toEqual([{ argv: ["/usr/local/bin/agy", "usage", "--json"], timeoutMs: AGY_USAGE_TIMEOUT_MS }]);
		expect(result.meters).toEqual([
			{
				plan: "antigravity",
				displayName: "Antigravity",
				tier: "Google AI Ultra",
				readAt: START,
				windows: AGY_USAGE_WINDOWS,
			},
		]);
	});

	test("skips a bucket whose remaining quota agy does not know, as 1.5.28 omits it, and reads its siblings", async () => {
		const groups = [
			{
				name: "Gemini Models",
				buckets: [
					{ id: "gemini-weekly", window: "weekly", reset_time: "2026-12-08T09:04:33Z" },
					{ id: "gemini-5h", window: "5h", remaining_fraction: 0.955, reset_time: "2026-12-04T10:21:12Z" },
				],
			},
		];
		const json = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
		const source = antigravitySource(
			fakeSystem(async () => json),
			{ cliPath: () => "/bin/agy", plan: () => "Google AI Pro" },
		);
		expect(await source.read()).toEqual({
			tier: "Google AI Pro",
			windows: [
				{
					window: {
						id: "gemini-5h",
						span: "five_hour",
						scope: "Gemini",
						usedPercent: expect.closeTo(4.5, 5),
						resetsAt: Date.parse("2026-12-04T10:21:12Z"),
					},
					readAt: START,
				},
			],
		});
	});

	test("accepts informational groups without metered buckets, as 1.5.30 handles on shared-pool plans", async () => {
		const groups = [{ name: "Shared Pool" }, { name: "Info Only", buckets: null }];
		const json = JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
		const source = antigravitySource(
			fakeSystem(async () => json),
			{ cliPath: () => "/bin/agy", plan: () => "Google Workspace" },
		);
		expect(await source.read()).toEqual({ tier: "Google Workspace", windows: [] });
	});

	test("returns undefined without spawning when agy is not installed, or when signed out with no known tier", async () => {
		let runs = 0;
		const system = fakeSystem(async () => {
			runs += 1;
			return undefined;
		});
		expect(
			await antigravitySource(system, { cliPath: () => undefined, plan: () => "Google AI Pro" }).read(),
		).toBeUndefined();
		expect(runs).toBe(0);
		expect(
			await antigravitySource(system, { cliPath: () => "/bin/agy", plan: () => undefined }).read(),
		).toBeUndefined();
		expect(runs).toBe(1);
		expect(await antigravitySource(system, { cliPath: () => "/bin/agy", plan: () => "Google AI Pro" }).read()).toEqual({
			problem: "Antigravity could not read plan usage via `agy usage --json`.",
			tier: "Google AI Pro",
		});
	});

	test("caches successful readings for AGY_USAGE_KEEP_MS and reports unreadable output as a problem", async () => {
		let clock = START;
		let runs = 0;
		let nextOutput: string | undefined = AGY_USAGE_JSON;
		const system = fakeSystem(
			async () => {
				runs += 1;
				return nextOutput;
			},
			() => clock,
		);
		const source = antigravitySource(system, { cliPath: () => "/bin/agy", plan: () => "Google AI Ultra" });
		const first = await source.read();
		expect(first && "windows" in first).toBe(true);
		expect(runs).toBe(1);

		clock += AGY_USAGE_KEEP_MS - 1;
		await source.read();
		expect(runs).toBe(1);

		clock += 1;
		nextOutput = "{not json";
		const broken = await source.read();
		expect(runs).toBe(2);
		expect(broken).toMatchObject({ problem: expect.stringContaining("could not parse"), tier: "Google AI Ultra" });
	});
});

describe("a usage command past its timeout", () => {
	test("ends with everything it started, so a child holding its output open cannot keep the read waiting", async () => {
		const dir = mkdtempSync(join(realpathSync(tmpdir()), "broski-usage-run-"));
		try {
			const pidFile = join(dir, "child.pid");
			const system = machineSystem({ PATH: process.env.PATH ?? "" });
			const started = performance.now();
			const script = `sleep 30 & echo $! > ${pidFile}; wait`;
			expect(await system.run(["/bin/sh", "-c", script], 300)).toBeUndefined();
			expect(performance.now() - started).toBeLessThan(10_000);
			const child = Number(readFileSync(pidFile, "utf8").trim());
			expect(() => process.kill(child, 0)).toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
