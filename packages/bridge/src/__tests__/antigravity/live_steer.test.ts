/**
 * A steer, over the bridge's JSON-RPC layer (`live-rig.ts`), as agy 1.5.24 answered one in a run of its own: the prompt
 * before it answered `end_turn` at once while agy streamed on, and its tools ran on, into the steer's turn, whose answer
 * ended the turn; with a question waiting, agy refused the steer with the words below.
 */

import { describe, expect, test } from "bun:test";
import type { PromptInput } from "../../contract";
import { CHUNK, PERMISSION, QUESTIONS, SESSION, session, start, TOOL_CALL, TOOL_PROGRESS } from "./live-rig";

/** agy 1.5.24's answer to a `session/prompt` sent while its question waited. */
const REFUSED_WHILE_ASKING = {
	ok: false as const,
	failure: {
		code: -32603,
		message: `Can't add this prompt to session ${SESSION}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
	},
};

function steer(text: string): PromptInput {
	return { clientRequestId: crypto.randomUUID(), mode: "steer", text, attachments: [] };
}

const settled = () => Bun.sleep(0);

describe("a steer", () => {
	test("joins the run as a second prompt; the first's end_turn goes on into it, and its answer ends the run", async () => {
		const { turns, prompts, agy, live, types, violations } = session();
		turns.prompt(start("Write every number from 1 to 300."));
		agy(CHUNK);
		agy(TOOL_CALL);
		const steering = steer("Stop counting.");
		expect(turns.prompt(steering)).toEqual({ status: "accepted", disposition: "steered" });
		expect(turns.prompt(steering)).toEqual({ status: "accepted", disposition: "steered" });
		expect(prompts.map((sent) => sent.prompt)).toEqual([
			[{ type: "text", text: "Write every number from 1 to 300." }],
			[{ type: "text", text: "Stop counting." }],
		]);
		prompts[0]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(live.snapshot().run).toBeDefined();
		agy(TOOL_PROGRESS);
		agy(CHUNK);
		prompts[1]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(types()).toEqual([
			"run_started",
			"user_message",
			"block_started",
			"block_delta",
			"block_finished",
			"tool_started",
			"user_message",
			"tool_updated",
			"block_started",
			"block_delta",
			"block_finished",
			"tool_finished",
			"run_finished",
		]);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("starts a run when none is on; a queue is the core's; a steer while the turn is stopping is busy", async () => {
		const { turns, ends } = session();
		expect(turns.prompt(steer("Hello."))).toEqual({ status: "accepted", disposition: "started" });
		expect(turns.prompt({ ...steer("Later."), mode: "queue" })).toMatchObject({
			status: "rejected",
			rejection: { code: "unsupported" },
		});
		turns.abort();
		expect(turns.prompt(steer("Now."))).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
		await ends("cancelled");
		expect(turns.compact(undefined)).toEqual({ status: "accepted" });
		expect(turns.prompt(steer("During it."))).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
	});

	test("waits while agy's question does, and goes once the person has answered it, after the answer", async () => {
		const { turns, prompts, agy, live, asks, sent, violations } = session();
		turns.prompt(start("Ask me which approach."));
		agy(QUESTIONS);
		expect(turns.prompt(steer("Prefer the conservative one."))).toEqual({ status: "accepted", disposition: "steered" });
		expect(prompts).toHaveLength(1);
		expect(live.snapshot().run?.items.filter((item) => item.kind === "user_message")).toHaveLength(1);
		const ask = live.snapshot().interactions[0];
		asks.answer({ interactionId: ask?.id ?? "", reply: { kind: "cancel", stopRun: false } });
		await settled();
		expect(sent).toEqual([{ jsonrpc: "2.0", id: 44, result: { action: "cancel" } }]);
		expect(prompts.map((sent) => sent.prompt)).toEqual([
			[{ type: "text", text: "Ask me which approach." }],
			[{ type: "text", text: "Prefer the conservative one." }],
		]);
		prompts[0]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		prompts[1]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("agy refused as an ask came first is held again, shown once, and sent once the ask is answered", async () => {
		const { turns, prompts, agy, live, asks, records, violations } = session();
		turns.prompt(start("Read the config."));
		turns.prompt(steer("Then the README."));
		agy(TOOL_CALL);
		agy(PERMISSION);
		prompts[1]?.answer(REFUSED_WHILE_ASKING);
		await settled();
		expect(prompts).toHaveLength(2);
		expect(live.snapshot().run).toBeDefined();
		const ask = live.snapshot().interactions[0];
		asks.answer({
			interactionId: ask?.id ?? "",
			reply: { kind: "tool_permission", optionId: "allow-once", grantIds: [] },
		});
		await settled();
		expect(prompts.map((sent) => sent.prompt.length)).toEqual([1, 1, 1]);
		expect(prompts[2]?.prompt).toEqual([{ type: "text", text: "Then the README." }]);
		const shown = records.filter((record) => record.event.type === "user_message");
		expect(shown).toHaveLength(2);
		prompts[0]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		prompts[2]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("a stop hands a steer still held back to the person, unsent", async () => {
		const { turns, prompts, agy, records, ends, live, violations } = session();
		turns.prompt(start("Ask me first."));
		agy(QUESTIONS);
		turns.prompt(steer("Actually, do the API first."));
		turns.abort();
		expect(records.find((record) => record.event.type === "input_returned")?.event).toEqual({
			type: "input_returned",
			texts: ["Actually, do the API first."],
		});
		await ends("cancelled");
		expect(prompts).toHaveLength(1);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "aborted" });
		expect(violations()).toEqual([]);
	});

	test("agy ending its turn while a steer was held carries the run on with the steer", async () => {
		const { turns, prompts, agy, live, violations } = session();
		turns.prompt(start("Ask me first."));
		agy(QUESTIONS);
		turns.prompt(steer("And then summarise."));
		prompts[0]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(live.snapshot().interactions).toEqual([]);
		expect(prompts[1]?.prompt).toEqual([{ type: "text", text: "And then summarise." }]);
		expect(live.snapshot().run).toBeDefined();
		prompts[1]?.answer({ ok: true, result: { stopReason: "end_turn" } });
		await settled();
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});
});
