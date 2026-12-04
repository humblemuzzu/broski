/**
 * What agy does after a turn that started a daemon, over the bridge's JSON-RPC layer (`live-rig.ts`), as agy 1.5.24
 * did in a run of its own: it ended the turn while the daemon (`run_command` with `IsDaemon: true`) ran; when the
 * daemon ended it sent the call's `tool_call_update`, a model step of its own and the `usage_update` that closed it,
 * and no answer, there being no prompt. The records are shaped as agy's were, with content of the test's own.
 */

import { describe, expect, test } from "bun:test";
import { WAKE } from "../../backends/antigravity/live/wake";
import { PERMISSION, session, start, TOOL_CALL, update } from "./live-rig";

function daemon(status: "in_progress" | "completed") {
	return update({
		sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
		toolCallId: "call_dev",
		name: "run_command",
		kind: "execute",
		title: "npm run dev",
		status,
		rawInput: { CommandLine: "npm run dev", IsDaemon: true, WaitMsBeforeAsync: 500 },
	});
}

const ANSWER = update({
	sessionUpdate: "agent_message_chunk",
	content: { type: "text", text: "The dev server exited." },
});
const STEP_ENDED = update({ sessionUpdate: "usage_update", used: 16_000, size: 1_048_576 });
/** protocol/v1/tool-calls, "Updating": the call `live-rig.ts` starts, completed. */
const TOOL_DONE = update({ sessionUpdate: "tool_call_update", toolCallId: "call_001", status: "completed" });

/** A session whose turn started a daemon that runs on. */
async function daemonRunning() {
	const rig = session();
	rig.turns.prompt(start("Start the dev server."));
	rig.agy(daemon("in_progress"));
	await rig.ends("end_turn");
	return rig;
}

describe("a daemon agy runs on after the turn", () => {
	test("finishes started in that turn, not stopped, and is the session's work until agy reports its end", async () => {
		const { turns, records, live, agy, violations } = await daemonRunning();
		const finished = records.find((record) => record.event.type === "tool_finished")?.event;
		expect(finished).toMatchObject({ outcome: "completed" });
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(turns.background).toBe(true);
		agy(daemon("completed"));
		expect(turns.background).toBe(false);
		expect(violations()).toEqual([]);
	});

	test("its end, and agy's answer to it with no prompt, are a run of agy's own, over a quiet after agy's step", async () => {
		const { turns, agy, live, clock, types, violations } = await daemonRunning();
		const before = types().length;
		agy(daemon("completed"));
		agy(ANSWER);
		agy(STEP_ENDED);
		turns.stepEnded();
		expect(live.snapshot().run).toBeDefined();
		clock.advance(WAKE.quietMs - 1);
		expect(live.snapshot().run).toBeDefined();
		clock.advance(1);
		expect(live.snapshot().run).toBeUndefined();
		expect(types().slice(before)).toEqual([
			"run_started",
			"tool_started",
			"tool_finished",
			"block_started",
			"block_delta",
			"block_finished",
			"run_finished",
		]);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("goes on while a tool of its runs, past its silence bound, and ends after that tool and agy's next step", async () => {
		const { turns, agy, live, clock, violations } = await daemonRunning();
		agy(daemon("completed"));
		agy(TOOL_CALL);
		turns.stepEnded();
		clock.advance(WAKE.silentMs * 2);
		expect(live.snapshot().run).toBeDefined();
		agy(TOOL_DONE);
		agy(ANSWER);
		agy(STEP_ENDED);
		turns.stepEnded();
		clock.advance(WAKE.quietMs);
		expect(live.snapshot().run).toBeUndefined();
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("goes on while an ask of its waits, past every quiet, and its silence bound too", async () => {
		const { turns, agy, live, clock, asks, violations } = await daemonRunning();
		agy(daemon("completed"));
		agy(PERMISSION);
		turns.stepEnded();
		clock.advance(WAKE.silentMs * 2);
		expect(live.snapshot().run).toBeDefined();
		const ask = live.snapshot().interactions[0];
		expect(ask?.runId).toBe(live.snapshot().run?.runId);
		asks.answer({
			interactionId: ask?.id ?? "",
			reply: { kind: "tool_permission", optionId: "allow-once", grantIds: [] },
		});
		await Bun.sleep(0);
		agy(STEP_ENDED);
		turns.stepEnded();
		clock.advance(WAKE.quietMs);
		expect(live.snapshot().run).toBeUndefined();
		expect(violations()).toEqual([]);
	});

	test("a prompt while agy's own run is on ends that run and starts the person's", async () => {
		const { turns, agy, live, prompts, records, violations } = await daemonRunning();
		agy(daemon("completed"));
		agy(ANSWER);
		const woken = live.snapshot().run?.runId ?? "";
		expect(woken).not.toBe("");
		expect(turns.prompt(start("What happened?"))).toEqual({ status: "accepted", disposition: "started" });
		const ends = records.flatMap((record) => (record.event.type === "run_finished" ? [record.event] : []));
		expect(ends.at(-1)).toEqual({ type: "run_finished", runId: woken, outcome: { kind: "completed" } });
		expect(live.snapshot().run?.runId).not.toBe(woken);
		expect(prompts).toHaveLength(2);
		expect(violations()).toEqual([]);
	});

	test("a prompt while agy's own run waits on its ask is busy, as agy would refuse it", async () => {
		const { turns, agy, prompts } = await daemonRunning();
		agy(daemon("completed"));
		agy(PERMISSION);
		expect(turns.prompt(start("What happened?"))).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
		expect(prompts).toHaveLength(1);
	});

	test("a stop on agy's own run cancels it and ends it aborted once agy is quiet", async () => {
		const { turns, agy, live, clock, counts, violations } = await daemonRunning();
		agy(daemon("completed"));
		agy(ANSWER);
		expect(turns.abort()).toEqual({ status: "accepted" });
		expect(counts.cancels).toBe(1);
		clock.advance(WAKE.quietMs);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "aborted" });
		expect(violations()).toEqual([]);
	});

	test("the session's process going takes its daemons with it", async () => {
		const { turns } = await daemonRunning();
		turns.lose("agy exited");
		expect(turns.background).toBe(false);
	});
});
