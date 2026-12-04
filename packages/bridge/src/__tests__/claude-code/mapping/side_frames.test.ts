/** Frames that are not part of a turn's content: notices, the rate-limit extension and the plan windows it reports. */

import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { planWindowsOf } from "../../../backends/claude-code/mapping/plan-windows";
import { AgentEvent } from "../../../contract";
import { ids } from "./frames";
import { newMapper } from "./helpers";

type System<S extends string> = Extract<SDKMessage, { type: "system"; subtype: S }>;

function map(...frames: SDKMessage[]) {
	const mapper = newMapper();
	return frames.flatMap((frame) => mapper.map(frame)).map((item) => item.event);
}

function valid(events: readonly AgentEvent[]): void {
	for (const event of events) expect(AgentEvent.safeParse(event).success).toBe(true);
}

const informational = (content: string, level: System<"informational">["level"]): SDKMessage => ({
	type: "system",
	subtype: "informational",
	content,
	level,
	...ids(),
});

describe("notices", () => {
	test.each([
		["info", "info"],
		["notice", "info"],
		["suggestion", "info"],
		["warning", "warning"],
	] as const)("an informational line of level %s is a %s notice", (from, to) => {
		expect(map(informational("line", from))).toEqual([{ type: "notice", level: to, text: "line" }]);
	});

	test.each([
		["low", "info"],
		["medium", "info"],
		["high", "warning"],
		["immediate", "warning"],
	] as const)("a notification of priority %s is a %s notice", (priority, level) => {
		expect(map({ type: "system", subtype: "notification", key: "k", text: "hello", priority, ...ids() })).toEqual([
			{ type: "notice", level, text: "hello" },
		]);
	});

	test("an empty line shows nothing, escapes and surrounding blanks are removed", () => {
		expect(map(informational("   ", "info"))).toEqual([]);
		expect(map(informational("\u001B[33m  yellow \u001B[0m", "info"))).toEqual([
			{ type: "notice", level: "info", text: "yellow" },
		]);
	});

	test("local command output is a command activity; a mirror error, a shutdown and a failed plugin install are notices", () => {
		const events = map(
			{ type: "system", subtype: "local_command_output", content: "ran", ...ids() },
			{
				type: "system",
				subtype: "mirror_error",
				error: "disk full",
				key: { projectKey: "p", sessionId: "s" },
				...ids(),
			},
			{ type: "system", subtype: "worker_shutting_down", reason: "host_exit", ...ids() },
			{ type: "system", subtype: "plugin_install", status: "failed", name: "docs", error: "404", ...ids() },
			{ type: "system", subtype: "plugin_install", status: "installed", name: "docs", ...ids() },
		);
		expect(events[0]).toMatchObject({
			type: "activity",
			activity: { kind: "command", title: "Command output", body: { format: "text", text: "ran" } },
		});
		expect(events.slice(1).map((event) => event.type === "notice" && [event.level, event.text])).toEqual([
			["error", "The session could not be mirrored: disk full"],
			["warning", "Claude Code is shutting down: host_exit"],
			["warning", "Installing the plugin docs failed: 404"],
		]);
	});

	test("writes the CLI lost as it exited are an error notice that says what was lost and why", () => {
		const lost = (error_code: "ENOSPC" | "EDQUOT", what: ("transcript" | "global_config")[]): SDKMessage => ({
			type: "system",
			subtype: "session_writes_lost",
			error_code,
			lost: what,
			...ids(),
		});
		const newer = JSON.parse(JSON.stringify(lost("ENOSPC", [])));
		newer.error_code = "EIO";
		newer.lost = ["plugins"];
		const events = map(lost("ENOSPC", ["transcript", "global_config"]), lost("EDQUOT", ["global_config"]), newer);
		expect(events.map((event) => event.type === "notice" && [event.level, event.text])).toEqual([
			[
				"error",
				"Claude Code could not save part of the conversation, so resuming it may miss what was not saved: the disk is full. Free some space on this computer.",
			],
			[
				"error",
				"Claude Code could not save its settings changes (~/.claude.json): the disk quota is used up. Free some space on this computer.",
			],
			["error", "Claude Code could not save some of its files: the disk refused the write (EIO)."],
		]);
	});

	test("a refusal falling back says so; one with no fallback and no words says nothing of its own", () => {
		const fallback: SDKMessage = {
			type: "system",
			subtype: "model_refusal_fallback",
			trigger: "refusal",
			direction: "retry",
			original_model: "opus",
			fallback_model: "sonnet",
			request_id: null,
			content: "",
			...ids(),
		};
		expect(map(fallback)).toEqual([
			{ type: "notice", level: "warning", text: "opus refused the request; continuing with sonnet" },
		]);
		const none: SDKMessage = {
			type: "system",
			subtype: "model_refusal_no_fallback",
			original_model: "opus",
			request_id: null,
			content: "",
			...ids(),
		};
		expect(map(none)).toEqual([]);
		expect(map({ ...none, content: "Declined." })).toEqual([{ type: "notice", level: "warning", text: "Declined." }]);
	});
});

const limit = (info: Extract<SDKMessage, { type: "rate_limit_event" }>["rate_limit_info"]): SDKMessage => ({
	type: "rate_limit_event",
	rate_limit_info: info,
	...ids(),
});

describe("rate limit", () => {
	test("is an extension in the contract's units: milliseconds and a percentage", () => {
		const events = map(
			limit({ status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.853, resetsAt: 1_800_003_600 }),
		);
		expect(events).toEqual([
			{
				type: "extension",
				extension: {
					kind: "rate_limit",
					window: "five_hour",
					status: "allowed_warning",
					usedPercent: 85.3,
					resetsAt: 1_800_003_600_000,
				},
			},
		]);
		valid(events);
	});

	test("a limit with no window names the account, and no number becomes no field", () => {
		expect(map(limit({ status: "rejected" }))).toEqual([
			{ type: "extension", extension: { kind: "rate_limit", window: "account", status: "rejected" } },
		]);
	});

	test("the same window saying the same again is not sent again; a change is", () => {
		const mapper = newMapper();
		const send = (info: Parameters<typeof limit>[0]) => mapper.map(limit(info)).length;
		const rejected = { status: "rejected", rateLimitType: "seven_day", resetsAt: 1_800_000_000 } as const;
		expect([send(rejected), send(rejected), send({ ...rejected, resetsAt: 1_800_000_100 })]).toEqual([1, 0, 1]);
		expect(send({ status: "rejected", rateLimitType: "five_hour", resetsAt: 1_800_000_000 })).toBe(1);
	});

	test("hostile numbers are dropped", () => {
		const [event] = map(
			limit({ status: "allowed", rateLimitType: "five_hour", utilization: Number.NaN, resetsAt: -4 }),
		);
		expect(event).toEqual({
			type: "extension",
			extension: { kind: "rate_limit", window: "five_hour", status: "allowed" },
		});
	});

	test("a window the account goes on past on extra usage says so, with extra usage's own status", () => {
		const events = map(
			limit({ status: "rejected", rateLimitType: "five_hour", isUsingOverage: true, overageStatus: "allowed_warning" }),
		);
		expect(events).toEqual([
			{
				type: "extension",
				extension: {
					kind: "rate_limit",
					window: "five_hour",
					status: "rejected",
					usingOverage: true,
					overageStatus: "allowed_warning",
				},
			},
		]);
		valid(events);
	});
});

describe("plan windows", () => {
	const reading = (info: Parameters<typeof limit>[0], unifiedWindows?: object) => ({ ...info, unifiedWindows });

	test("every window the response reported, from the runtime's unifiedWindows, in percent and milliseconds", () => {
		const unified = {
			five_hour: { utilization: 0.12, resetsAt: 1_800_003_600, status: "allowed" },
			seven_day: { utilization: 0.25, resetsAt: 1_800_300_000, status: "allowed" },
			seven_day_overage_included: { utilization: 0.5, resetsAt: 1_800_300_000 },
		};
		expect(planWindowsOf(reading({ status: "allowed", rateLimitType: "seven_day" }, unified))).toEqual([
			{ id: "five_hour", span: "five_hour", usedPercent: 12, resetsAt: 1_800_003_600_000 },
			{ id: "seven_day", span: "week", usedPercent: 25, resetsAt: 1_800_300_000_000 },
		]);
	});

	test("the declared window when it has a figure: a model's week is scoped to the model; extra usage is no window", () => {
		const opus = { status: "allowed_warning", rateLimitType: "seven_day_opus", utilization: 0.9 } as const;
		expect(planWindowsOf(opus)).toEqual([{ id: "seven_day_opus", span: "week", scope: "Opus", usedPercent: 90 }]);
		expect(planWindowsOf({ status: "rejected", rateLimitType: "overage", utilization: 1 })).toEqual([]);
		expect(planWindowsOf({ status: "allowed", rateLimitType: "five_hour" })).toEqual([]);
		expect(planWindowsOf(reading({ status: "allowed" }, { five_hour: { utilization: "lots" } }))).toEqual([]);
	});
});
