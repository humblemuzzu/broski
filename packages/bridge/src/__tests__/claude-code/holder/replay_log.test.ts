/**
 * What a Claude Code holder keeps for the bridge that takes its CLI over (`holder/replay-log.ts`, adapter README D32):
 * the CLI's frames and the bridge's own sends since the session was last at rest, asks while the CLI waits on them, and
 * within its bound. The frames are the shapes CLI 2.1.336 writes (`spike` recordings).
 */

import { describe, expect, test } from "bun:test";
import { ReplayLog } from "../../../backends/claude-code/holder/replay-log";

const SESSION = "11111111-2222-4333-8444-555555555555";
const line = (record: Record<string, unknown>): string => JSON.stringify(record);
const kindsOf = (log: ReplayLog): string[] =>
	log.replay().lines.map((text) => {
		const record = JSON.parse(text);
		return record.state ?? record.subtype ?? record.type;
	});

const state = (value: "running" | "requires_action" | "idle") =>
	line({ type: "system", subtype: "session_state_changed", state: value, session_id: SESSION });
const send = (uuid: string) =>
	line({ type: "user", uuid, message: { role: "user", content: "go" }, parent_tool_use_id: null });
const lifecycle = (uuid: string, value: string) =>
	line({ type: "command_lifecycle", command_uuid: uuid, state: value });
const ask = (requestId: string) =>
	line({ type: "control_request", request_id: requestId, request: { subtype: "can_use_tool", tool_name: "Bash" } });
const answer = (requestId: string) =>
	line({ type: "control_response", response: { subtype: "success", request_id: requestId, response: {} } });
const delta = (event: Record<string, unknown>) => line({ type: "stream_event", event, session_id: SESSION });

function log(maxBytes?: number): ReplayLog {
	return new ReplayLog(() => 0, SESSION, maxBytes);
}

describe("the replay", () => {
	test("is the turn since the session was last at rest, its send first, without the answers to old requests", () => {
		const replay = log();
		replay.sent(send("u-1"));
		replay.take(state("running"));
		replay.take(lifecycle("u-1", "started"));
		replay.take(line({ type: "control_response", response: { subtype: "success", request_id: "init-1" } }));
		replay.take(line({ type: "keep_alive" }));
		replay.take(line({ type: "assistant", message: { id: "m-1", content: [] } }));
		expect(kindsOf(replay)).toEqual(["user", "running", "started", "assistant"]);
		expect(replay.state()).toEqual({ running: true, asking: false });
		expect(replay.runPrompt()).toBe("u-1");
		replay.take(lifecycle("u-1", "completed"));
		replay.take(state("idle"));
		expect(kindsOf(replay)).toEqual([]);
		expect(replay.runPrompt()).toBeUndefined();
	});

	test("keeps across a rest a send the CLI has not finished, which the next turn begins with", () => {
		const replay = log();
		replay.sent(send("u-1"));
		replay.take(state("running"));
		replay.sent(send("u-2"));
		replay.take(lifecycle("u-1", "completed"));
		replay.take(state("idle"));
		expect(kindsOf(replay)).toEqual(["user"]);
		replay.take(state("running"));
		expect(replay.runPrompt()).toBe("u-2");
	});

	test("goes on under the session the CLI's init names after /clear", () => {
		const replay = log();
		const next = "99999999-2222-4333-8444-555555555555";
		replay.take(line({ type: "conversation_reset", new_conversation_id: crypto.randomUUID(), session_id: SESSION }));
		expect(replay.sessionId).toBe(SESSION);
		replay.take(line({ type: "system", subtype: "init", session_id: next }));
		expect(replay.sessionId).toBe(next);
	});
});

describe("asks", () => {
	test("one the CLI waits on is kept until a bridge answers it or the CLI withdraws it", () => {
		const replay = log();
		replay.take(state("requires_action"));
		replay.take(ask("r-1"));
		replay.take(ask("r-2"));
		expect(replay.state()).toEqual({ running: true, asking: true });
		replay.sent(answer("r-1"));
		replay.take(line({ type: "control_cancel_request", request_id: "r-2" }));
		expect(kindsOf(replay)).toEqual(["requires_action"]);
		expect(replay.state().asking).toBe(false);
	});

	test("goes with its run when the session comes to rest", () => {
		const replay = log();
		replay.take(state("running"));
		replay.take(ask("r-1"));
		replay.take(state("idle"));
		expect(kindsOf(replay)).toEqual([]);
		expect(replay.state()).toEqual({ running: false, asking: false });
	});
});

describe("the bound", () => {
	test("goes first to the stream deltas of a message whose whole frame is in, then keeps only the asks", () => {
		const text = "x".repeat(200);
		const replay = log(1_300);
		replay.take(state("running"));
		replay.take(delta({ type: "message_start", message: { id: "m-1" } }));
		for (let index = 0; index < 3; index++) replay.take(delta({ type: "content_block_delta", text }));
		replay.take(line({ type: "assistant", message: { id: "m-1", content: [] } }));
		replay.take(delta({ type: "message_start", message: { id: "m-2" } }));
		expect(kindsOf(replay)).toEqual(["running", "assistant", "stream_event"]);
		expect(replay.replay().truncated).toBe(false);
		replay.take(ask("r-1"));
		replay.take(line({ type: "assistant", message: { id: "m-2", content: [{ type: "text", text: text.repeat(5) }] } }));
		expect(kindsOf(replay)).toEqual(["control_request"]);
		expect(replay.replay().truncated).toBe(true);
		replay.take(state("idle"));
		expect(replay.replay().truncated).toBe(false);
	});
});
