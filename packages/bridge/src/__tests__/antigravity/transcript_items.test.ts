/**
 * A `session/load` replay's updates as transcript items (`store/transcript-items.ts`), read through the bridge's own
 * reader of them: chunks carrying ACP v1's `ContentChunk.messageId` as agy 1.5.28 replays them (its step's,
 * `step-<n>`), and chunks without one, as an earlier agy replays them.
 */

import { describe, expect, test } from "bun:test";
import { SessionUpdate } from "../../backends/antigravity/acp/frames";
import { ReplayItems } from "../../backends/antigravity/store/transcript-items";
import { MAX_ID_CHARS } from "../../contract";

const SESSION = "sess_abc123def456";
const AT = 1_000;

type ChunkKind = "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk";

function replayed(chunks: ReadonlyArray<readonly [ChunkKind, string, string?]>) {
	const items = new ReplayItems();
	for (const [sessionUpdate, text, messageId] of chunks) {
		items.add(SessionUpdate.parse({ sessionUpdate, content: { type: "text", text }, messageId }));
	}
	return items.items(SESSION, AT).map((item) => {
		if (item.kind === "block") return { block: item.block, messageId: item.messageId, text: item.text };
		return item.kind === "user_message" ? { user: item.text } : { kind: item.kind };
	});
}

describe("a replay's chunks as transcript items", () => {
	test("a block carries agy's message id; a step's thinking and text share it, and two steps are two blocks", () => {
		const items = replayed([
			["user_message_chunk", "Plan it"],
			["agent_thought_chunk", "Weighing it", "step-1"],
			["agent_message_chunk", "First ", "step-1"],
			["agent_message_chunk", "part", "step-1"],
			["agent_message_chunk", "Second", "step-3"],
		]);
		expect(items).toEqual([
			{ user: "Plan it" },
			{ block: "thinking", messageId: "step-1", text: "Weighing it" },
			{ block: "text", messageId: "step-1", text: "First part" },
			{ block: "text", messageId: "step-3", text: "Second" },
		]);
	});

	test("without agy's ids a run of chunks of one kind is one block, its message id its position's", () => {
		const items = replayed([
			["user_message_chunk", "Plan it"],
			["agent_message_chunk", "First "],
			["agent_message_chunk", "part"],
			["agent_thought_chunk", "Weighing it"],
		]);
		expect(items).toEqual([
			{ user: "Plan it" },
			{ block: "text", messageId: "message-1", text: "First part" },
			{ block: "thinking", messageId: "message-2", text: "Weighing it" },
		]);
	});

	test("an id the contract could not carry reads as none", () => {
		const items = replayed([
			["agent_message_chunk", "empty id", ""],
			["agent_message_chunk", "long id", "x".repeat(MAX_ID_CHARS + 1)],
		]);
		expect(items).toEqual([{ block: "text", messageId: "message-0", text: "empty idlong id" }]);
	});
});
