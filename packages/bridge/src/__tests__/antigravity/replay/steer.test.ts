/**
 * agy's recorded steers and wake-up played to the production host (`host-rig.ts`), each record the host sends agy held
 * to the one the bridge sent in the recording: a steer while the answer streamed, one sent while agy's question waited
 * (the bridge holding it until the question was answered), and a daemon whose end agy answered with no prompt.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "../../../contract";
import { eventually } from "../../helpers/workspace-rig";
import { hostedReplay } from "./host-rig";
import { chunkText, recordsOf } from "./recorded";

const DISMISS = { reply: () => ({ kind: "cancel" as const, stopRun: false }) };
/** Short bounds for the run agy starts itself, as the replay plays agy's frames with no waiting. */
const WAKE = { quietMs: 20, silentMs: 5_000 };

function shownMessages(events: readonly AgentEvent[]): string[] {
	return events.flatMap((event) => (event.type === "user_message" ? [event.text] : []));
}

function texts(agy: Parameters<typeof recordsOf>[0]): string[] {
	return recordsOf(agy, "session/prompt", "client").map((params) => {
		const prompt = params.prompt;
		const [block] = Array.isArray(prompt) ? prompt : [];
		return typeof block === "object" && block !== null && "text" in block ? String(block.text) : "";
	});
}

describe("agy's recorded steers, on the bridge's host", () => {
	test("steer: the second prompt joins the run, agy's end_turn of the first goes on in it, one run ends", async () => {
		const rig = await hostedReplay("steer");
		await rig.asRecorded();
		const events = rig.events();
		expect(texts(rig.front)).toHaveLength(2);
		expect(shownMessages(events)).toEqual(texts(rig.front));
		expect(events.filter((event) => event.type === "run_started")).toHaveLength(1);
		expect(events.filter((event) => event.type === "run_finished")).toHaveLength(1);
		expect(events.at(-1)).toMatchObject({ type: "run_finished", outcome: { kind: "completed" } });
		const shown = events.flatMap((event) => (event.type === "block_finished" ? [event.text] : [])).join("");
		expect(shown).toBe(chunkText(rig.front, "agent_message_chunk"));
	});

	test("steer-during-ask: the question dismissed with cancel, then the steer, and the run ends with its answer", async () => {
		const rig = await hostedReplay("steer-during-ask", DISMISS);
		await rig.asRecorded();
		const events = rig.events();
		expect(shownMessages(events)).toEqual(texts(rig.front));
		expect(events.filter((event) => event.type === "run_finished")).toHaveLength(1);
		expect(rig.host.snapshot()).toMatchObject({ interactions: [], lastOutcome: { kind: "completed" } });
	});
});

describe("agy's recorded wake-up, on the bridge's host", () => {
	test("daemon-wake: the daemon finishes started with the turn, and its end and agy's answer are a system run", async () => {
		const allow = { reply: () => ({ kind: "tool_permission" as const, optionId: "allow", grantIds: [] }) };
		const rig = await hostedReplay("daemon-wake", allow, WAKE);
		await rig.asRecorded();
		await eventually(() => (rig.host.snapshot().run === undefined ? true : undefined), "the system run's end", 2_000);
		const events = rig.events();
		const runs = events.flatMap((event) => (event.type === "run_started" ? [event.trigger] : []));
		expect(runs).toEqual(["prompt", "system"]);
		const started = events.find((event) => event.type === "tool_started" && event.name === "run_command");
		const daemonId = started?.type === "tool_started" ? started.toolCallId : "";
		const first = events.find((event) => event.type === "tool_finished" && event.toolCallId === daemonId);
		expect(first).toMatchObject({ outcome: "completed" });
		const ends = events.flatMap((event) => (event.type === "run_finished" ? [event.outcome] : []));
		expect(ends).toEqual([{ kind: "completed" }, { kind: "completed" }]);
		expect(rig.host.idle()).toBe(true);
	});
});
