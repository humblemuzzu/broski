/**
 * The plan readers against stand-ins for the machine, and Claude's plan as the readings its hosted sessions reported
 * (Claude Code adapter README D14), kept in a real file in a temp folder.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanUsageResult, UsageWindow } from "../contract";
import { claudePlan } from "../usage/claude-plan";
import type { PlanReading, PlanSource } from "../usage/plan-source";
import type { UsageSystem } from "../usage/system";
import { type HistoryStore, SPAN_MS, UsageHistory } from "../usage/usage-history";
import { FRESH_FOR_MS, machineUsage, usageReader } from "../usage/usage-reader";

const NOW = Date.parse("2026-11-18T18:00:00Z");
const HOUR = 3_600_000;

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(): string {
	const dir = mkdtempSync(join(tmpdir(), "broski-usage-"));
	dirs.push(dir);
	return dir;
}

const SYSTEM: UsageSystem = { now: () => NOW, run: async () => undefined };

const planAt = (path: string, now = NOW) =>
	claudePlan(
		path,
		() => undefined,
		() => now,
	);

const fiveHour = (usedPercent: number): UsageWindow => ({
	id: "five_hour",
	span: "five_hour",
	usedPercent,
	resetsAt: NOW + HOUR,
});
const week = (usedPercent: number): UsageWindow => ({
	id: "seven_day",
	span: "week",
	usedPercent,
	resetsAt: NOW + 72 * HOUR,
});

describe("Claude's plan, as its hosted sessions reported it", () => {
	test("with nothing reported there is no meter; each window is its last reading, as of when it was reported", async () => {
		const plan = planAt(join(temp(), "usage", "claude.json"));
		expect(await plan.source.read()).toBeUndefined();
		plan.note([fiveHour(10), week(25)], NOW - HOUR);
		plan.note([week(30)], NOW - 1_000);
		expect(await plan.source.read()).toEqual({
			windows: [
				{ window: fiveHour(10), readAt: NOW - HOUR },
				{ window: week(30), readAt: NOW - 1_000 },
			],
		});
	});

	test("a restarted bridge reads back what was reported, without a window past its reset", async () => {
		const path = join(temp(), "usage", "claude.json");
		planAt(path).note([fiveHour(40), week(60)], NOW - 2_000);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const restarted = planAt(path);
		expect(await restarted.source.read()).toEqual({
			windows: [
				{ window: fiveHour(40), readAt: NOW - 2_000 },
				{ window: week(60), readAt: NOW - 2_000 },
			],
		});
		const later = planAt(path, NOW + 2 * HOUR);
		expect(await later.source.read()).toEqual({ windows: [{ window: week(60), readAt: NOW - 2_000 }] });
	});

	test("each window's history advances at its own reading, and the meter is as of the newest", async () => {
		let now = NOW;
		const clock = () => now;
		const plan = claudePlan(join(temp(), "usage", "claude.json"), () => undefined, clock);
		const reader = usageReader([plan.source], clock);
		const short = { ...fiveHour(10), resetsAt: NOW + 4 * HOUR };
		plan.note([short, week(20)], NOW);
		await reader.read();
		for (const [later, used] of [
			[3 * HOUR, 25],
			[3.5 * HOUR, 30],
		] as const) {
			now = NOW + later;
			plan.note([week(used)], now);
			await reader.read();
		}
		const result = await reader.read();
		if (result.status !== "accepted") throw new Error("usage was not read");
		expect(result.meters[0]?.readAt).toBe(NOW + 3.5 * HOUR);
		expect(result.meters[0]?.windows.map((window) => [window.id, window.history])).toEqual([
			["five_hour", [{ at: NOW, usedPercent: 10 }]],
			[
				"seven_day",
				[
					{ at: NOW, usedPercent: 20 },
					{ at: NOW + 3.5 * HOUR, usedPercent: 30 },
				],
			],
		]);
	});
});

describe("a window's history", () => {
	const STEP = SPAN_MS.five_hour / 120;
	const resetsAt = NOW + 2 * HOUR;
	const window = (usedPercent: number, reset = resetsAt) =>
		({ id: "five_hour", span: "five_hour", usedPercent, resetsAt: reset }) as const;

	function memoryStore(): HistoryStore & { saved: Record<string, unknown> } {
		const store = {
			saved: {} as Record<string, unknown>,
			load: () => ({}),
			save: (series: Record<string, unknown>) => {
				store.saved = series;
			},
		};
		return store;
	}

	test("keeps a point per step, the latest within one, and starts over with the window", () => {
		const store = memoryStore();
		const history = new UsageHistory(store);
		const record = (usedPercent: number, at: number, reset = resetsAt) =>
			history.record("claude", [{ window: window(usedPercent, reset), readAt: at }], at);
		record(10, NOW);
		record(12, NOW + STEP / 2);
		const [read] = record(15, NOW + STEP * 2);
		expect(read?.history).toEqual([
			{ at: NOW + STEP / 2, usedPercent: 12 },
			{ at: NOW + STEP * 2, usedPercent: 15 },
		]);
		const next = resetsAt + SPAN_MS.five_hour;
		const [restarted] = record(1, resetsAt + STEP, next);
		expect(restarted?.history).toEqual([{ at: resetsAt + STEP, usedPercent: 1 }]);
		expect(store.saved).toEqual({ "claude:five_hour": [{ at: resetsAt + STEP, usedPercent: 1 }] });
	});

	test("what the store kept is where a restarted bridge goes on from", () => {
		const stored = { "claude:five_hour": [{ at: NOW - HOUR, usedPercent: 4 }] };
		const history = new UsageHistory({ load: () => stored, save: () => {} });
		const [read] = history.record("claude", [{ window: window(9), readAt: NOW }], NOW);
		expect(read?.history).toEqual([...stored["claude:five_hour"], { at: NOW, usedPercent: 9 }]);
	});
});

describe("the usage reader", () => {
	function scripted(plan: string, displayName: string, readings: Array<PlanReading | undefined>) {
		let reads = 0;
		const source: PlanSource = {
			plan,
			displayName,
			read: async () => readings[Math.min(reads++, readings.length - 1)],
		};
		return { source, reads: () => reads };
	}

	test("one reading answers for a minute, and a failed read keeps the last windows with why", async () => {
		let now = NOW;
		const window = { id: "weekly_all", span: "week", usedPercent: 10 } as const;
		const claude = scripted("claude", "Claude", [
			{ windows: [{ window }], tier: "Pro" },
			{ problem: "Claude answered 429." },
		]);
		const signedOut = scripted("codex", "Codex", [undefined]);
		const reader = usageReader([claude.source, signedOut.source], () => now);
		const first = await reader.read();
		expect(first).toEqual({
			status: "accepted",
			meters: [{ plan: "claude", displayName: "Claude", tier: "Pro", windows: [window], readAt: NOW }],
		});
		now += FRESH_FOR_MS - 1;
		expect(await reader.read()).toBe(first);
		expect(claude.reads()).toBe(1);
		now += 1;
		const second: PlanUsageResult = await reader.read();
		expect(second).toEqual({
			status: "accepted",
			meters: [
				{
					plan: "claude",
					displayName: "Claude",
					tier: "Pro",
					windows: [window],
					readAt: NOW,
					problem: "Claude answered 429.",
				},
			],
		});
	});

	test("Claude's plan and a source given beside the built-in ones are sampled and answered together", async () => {
		const broskiDir = temp();
		const window = { id: "weekly", span: "week", usedPercent: 30 } as const;
		const codex = scripted("codex", "Codex", [{ windows: [{ window }], tier: "Plus" }]);
		const shadow = scripted("claude", "Not Claude", [{ windows: [] }]);
		const logged: string[] = [];
		const claude = planAt(join(broskiDir, "usage", "claude.json"));
		claude.note([week(20)], NOW - 1_000);
		const usage = machineUsage(
			SYSTEM,
			broskiDir,
			(line) => void logged.push(line),
			claude.source,
			() => undefined,
			[codex.source, shadow.source],
		);
		const stop = usage.sample();
		const result = await usage.read();
		stop();
		if (result.status !== "accepted") throw new Error("usage was not read");
		expect(result.meters.map((meter) => [meter.plan, meter.displayName])).toEqual([
			["claude", "Claude"],
			["codex", "Codex"],
		]);
		expect(result.meters[0]).toMatchObject({
			readAt: NOW - 1_000,
			windows: [{ ...week(20), history: expect.any(Array) }],
		});
		expect(result.meters[1]).toMatchObject({ tier: "Plus", readAt: NOW, windows: [window] });
		expect(codex.reads()).toBe(1);
		expect(shadow.reads()).toBe(0);
		expect(logged).toEqual(["[usage] a second claude plan source is left out"]);
	});
});
