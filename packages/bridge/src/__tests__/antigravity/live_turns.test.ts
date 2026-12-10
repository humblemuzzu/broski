/**
 * A live session's turns, over the bridge's JSON-RPC layer with ACP's documented records (`live-rig.ts`): one prompt in
 * flight, a stop and an ask after it, the session's process going, ACP's stop reasons, and the phone's compaction.
 */

import { describe, expect, test } from "bun:test";
import { isWorkerLoss, runEnded } from "../../backends/antigravity/live/outcomes";
import { CHUNK, PERMISSION, QUESTIONS, session, start, TOOL_CALL, TOOL_PROGRESS, update } from "./live-rig";

/** A chunk as agy 1.5.28 sends it: ACP v1's `ContentChunk` with its step's `messageId`. */
function stepChunk(sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", messageId: string, text: string) {
	return update({ sessionUpdate, messageId, content: { type: "text", text } });
}

/** What agy answered the `session/prompt` in flight when that session's worker was killed. */
const WORKER_EXITED = { code: -32603, message: "The Antigravity process serving this session exited unexpectedly" };

describe("a live session's turns", () => {
	test("one prompt in flight: a run starts as it is sent, a second is busy, a repeat is the first's result", async () => {
		const { turns, prompts, agy, ends, types, violations, live } = session();
		const first = start("Can you analyze this code for potential issues?");
		expect(turns.prompt(first)).toEqual({ status: "accepted", disposition: "started" });
		expect(prompts.map((sent) => sent.prompt)).toEqual([[{ type: "text", text: first.text }]]);
		expect(turns.prompt(start("and this?"))).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
		expect(turns.prompt(first)).toEqual({ status: "accepted", disposition: "started" });
		expect(prompts).toHaveLength(1);
		const echoed = live.snapshot().run?.items[0];
		expect(echoed).toMatchObject({ kind: "user_message", text: first.text, clientRequestId: first.clientRequestId });
		agy(CHUNK);
		agy(TOOL_CALL);
		agy(TOOL_PROGRESS);
		await ends("end_turn");
		expect(types()).toEqual([
			"run_started",
			"user_message",
			"block_started",
			"block_delta",
			"block_finished",
			"tool_started",
			"tool_updated",
			"tool_finished",
			"run_finished",
		]);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
		expect(turns.prompt(start("next"))).toEqual({ status: "accepted", disposition: "started" });
	});

	test("agy's message ids: a step's thinking and text are blocks of its message, and the next step's a message of its own", async () => {
		const { turns, live, agy, ends, records, violations } = session();
		turns.prompt(start("Plan it"));
		agy(stepChunk("agent_thought_chunk", "step-1", "Weighing it"));
		agy(stepChunk("agent_message_chunk", "step-1", "First "));
		agy(stepChunk("agent_message_chunk", "step-1", "part"));
		agy(stepChunk("agent_message_chunk", "step-3", "Second"));
		agy(stepChunk("agent_message_chunk", "", ", on"));
		await ends("end_turn");
		const blocks = records.flatMap(({ event }) => {
			if (event.type !== "block_started") return [];
			const finished = records.find(
				({ event: other }) => other.type === "block_finished" && other.blockId === event.blockId,
			);
			const text = finished?.event.type === "block_finished" ? finished.event.text : undefined;
			return [{ kind: event.kind, messageId: event.messageId, text }];
		});
		expect(blocks).toEqual([
			{ kind: "thinking", messageId: "step-1", text: "Weighing it" },
			{ kind: "text", messageId: "step-1", text: "First part" },
			{ kind: "text", messageId: "step-3", text: "Second, on" },
		]);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "completed" });
		expect(violations()).toEqual([]);
	});

	test("a stop cancels the turn, answers its asks cancelled, keeps what agy streams until the turn ends, and a stop again cancels again", async () => {
		const { turns, live, sent, counts, agy, ends, records, violations } = session();
		turns.prompt(start("Analyze it"));
		agy(CHUNK);
		agy(TOOL_CALL);
		agy(PERMISSION);
		expect(turns.abort()).toEqual({ status: "accepted" });
		expect(counts.cancels).toBe(1);
		// protocol/v1/draft/prompt-turn, "Cancellation": pending permissions are answered `cancelled`
		expect(sent).toEqual([{ jsonrpc: "2.0", id: 5, result: { outcome: { outcome: "cancelled" } } }]);
		expect(live.snapshot().interactions).toEqual([]);
		expect(records.find((record) => record.event.type === "interaction_resolved")?.event).toMatchObject({
			reason: "withdrawn",
		});
		agy(CHUNK);
		expect(live.snapshot().blocks.map((block) => block.text)).toEqual([
			"I'll analyze your code for potential issues. Let me examine it...",
		]);
		expect(turns.abort()).toEqual({ status: "accepted" });
		expect(counts.cancels).toBe(2);
		expect(sent).toHaveLength(1);
		await ends("cancelled");
		expect(live.snapshot().lastOutcome).toEqual({ kind: "aborted" });
		expect(live.snapshot().blocks).toEqual([]);
		expect(live.snapshot().tools).toEqual([]);
		expect(counts.ran).toBe(1);
		expect(violations()).toEqual([]);
	});

	test("an ask agy sends after the stop is answered as the stop answered the others, and the stop is sent again", async () => {
		const { turns, live, sent, counts, agy, ends, types, violations } = session();
		turns.prompt(start("Ask me first"));
		expect(turns.abort()).toEqual({ status: "accepted" });
		agy(QUESTIONS);
		agy(PERMISSION);
		expect(sent).toEqual([
			{ jsonrpc: "2.0", id: 44, result: { action: "cancel" } },
			{ jsonrpc: "2.0", id: 5, result: { outcome: { outcome: "cancelled" } } },
		]);
		expect(counts.cancels).toBe(3);
		expect(live.snapshot().interactions).toEqual([]);
		await ends("cancelled");
		expect(types()).toEqual(["run_started", "user_message", "run_finished"]);
		expect(live.snapshot().lastOutcome).toEqual({ kind: "aborted" });
		expect(violations()).toEqual([]);
	});

	test("the session's process going ends the run failed, and its asks withdrawn", () => {
		const { turns, live, agy, violations } = session();
		turns.prompt(start("Read it"));
		agy(TOOL_CALL);
		agy(PERMISSION);
		turns.lose("agy exited with code 1");
		expect(live.snapshot().lastOutcome).toEqual({
			kind: "error",
			error: { code: "backend_unavailable", message: "the session's agy process stopped: agy exited with code 1" },
		});
		expect(live.snapshot().interactions).toEqual([]);
		expect(violations()).toEqual([]);
	});

	test("agy's answers for a session whose worker went lose the worker; any other internal error fails the turn alone", () => {
		expect(isWorkerLoss(WORKER_EXITED)).toBe(true);
		expect(isWorkerLoss({ code: -32002, message: "Session not found: sess_123" })).toBe(true);
		const other = { code: -32603, message: "Internal error" };
		expect(isWorkerLoss(other)).toBe(false);
		expect(isWorkerLoss({ code: -32002, message: "Resource not found" })).toBe(false);
		expect(isWorkerLoss({ code: -32602, message: "Session not found" })).toBe(false);
		expect(isWorkerLoss({ code: -32602, message: WORKER_EXITED.message })).toBe(false);
		expect(runEnded({ ok: false, failure: other }, false).outcome).toEqual({
			kind: "error",
			error: { code: "unknown", message: "Internal error" },
		});
	});

	test("ACP's other stop reasons: the output limit is a limit, a refusal fails with what it means", async () => {
		const { turns, live, ends, records, violations } = session();
		turns.prompt(start("one"));
		await ends("max_tokens");
		expect(live.snapshot().lastOutcome).toEqual({ kind: "limit", limit: "output_tokens" });
		turns.prompt(start("two"));
		await ends("refusal");
		expect(live.snapshot().lastOutcome).toMatchObject({ kind: "error", error: { code: "content_filter" } });
		expect(records.some((record) => record.event.type === "notice")).toBe(true);
		expect(violations()).toEqual([]);
	});

	test("a compaction is `/compact` as a prompt, shown as a compaction with agy's words as the command's output", async () => {
		const { turns, live, prompts, agy, ends, types, violations } = session();
		live.emit({ type: "usage_updated", usage: { contextTokens: 53_000, contextWindow: 200_000 } });
		expect(turns.compact("keep the API notes")).toEqual({ status: "accepted" });
		expect(prompts[0]?.prompt).toEqual([{ type: "text", text: "/compact keep the API notes" }]);
		expect(turns.prompt(start("go on"))).toMatchObject({ rejection: { code: "busy" } });
		agy(CHUNK);
		await ends("end_turn");
		expect(types().slice(1)).toEqual(["compaction_started", "compaction_finished", "activity"]);
		const finished = live.snapshot();
		expect(finished.compaction).toBeUndefined();
		expect(finished.run).toBeUndefined();
		expect(violations()).toEqual([]);
	});
});
