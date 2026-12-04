/**
 * Adapter README D18 against the real CLI: a call another client refused in its own words, and one a hook refused,
 * read `denied` in history as they do live. The words are not the CLI's, so only the denial the transcript stored
 * (`getSessionMessages`' `tool_result_meta`: `non_execution_kind`, `refused_by`) can say so.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_CODE_MAPPING } from "../../../backends/claude-code/mapping";
import type { ToolOutcome, TranscriptItem } from "../../../contract";
import { type ClaudeHome, createClaudeHome } from "../../helpers/claude-home";
import { expectNoOrphans } from "../spike/rig/orphans";
import { startSpike } from "../spike/rig/session";
import { createStoreWorld, type StoreWorld } from "./helpers/store-world";

expectNoOrphans();

const CLI_TEST_MS = 60_000;
const OTHER_CLIENT_WORDS = "Blocked from the team dashboard.";
const HOOK_WORDS = "Writing to secrets is against policy.";
const sessionId = randomUUID();
let home: ClaudeHome;
let world: StoreWorld;
let escapes: string[] = [];
const live = new Map<string, ToolOutcome>();
let items: TranscriptItem[] = [];
const ids = { client: "", hook: "" };

/** A PreToolUse hook that refuses a Write to `secrets.txt`, in the user's settings of the temp home. */
function refusingHook(claude: ClaudeHome): void {
	const output = JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: HOOK_WORDS,
		},
	});
	const hook = { type: "command", command: `grep -q secrets.txt && echo '${output}' || true` };
	writeFileSync(
		join(claude.configDir, "settings.json"),
		JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Write", hooks: [hook] }] } }),
	);
}

beforeAll(async () => {
	home = createClaudeHome();
	refusingHook(home);
	const spike = startSpike({
		home,
		permissionMode: "default",
		options: {
			sessionId,
			canUseTool: async () => ({ behavior: "deny", message: OTHER_CLIENT_WORDS }),
		},
		turns: [
			{ toolCalls: [{ name: "Write", args: { file_path: "notes.txt", content: "hi\n" } }] },
			{ toolCalls: [{ name: "Write", args: { file_path: "secrets.txt", content: "key\n" } }] },
			{ text: ["done"] },
		],
	});
	try {
		spike.send("write both");
		await spike.waitFor((m) => m.type === "result", { timeoutMs: 40_000 });
	} finally {
		await spike.close();
	}
	escapes = spike.server.escapes();
	const mapper = CLAUDE_CODE_MAPPING.createMapper({
		sessionId,
		paths: { cwd: home.projectDir, home: home.homeDir },
		ownedPrompt: () => false,
	});
	for (const message of spike.messages) {
		for (const { event } of mapper.map(message))
			if (event.type === "tool_finished") live.set(event.toolCallId, event.outcome);
		if (message.type !== "assistant") continue;
		for (const block of message.message.content) {
			if (block.type !== "tool_use") continue;
			if (JSON.stringify(block.input).includes("secrets.txt")) ids.hook = block.id;
			else ids.client = block.id;
		}
	}
	world = await createStoreWorld(home);
	const page = await world.store.transcript(sessionId, { limit: 100 }, world.live);
	if (page.status !== "accepted") throw new Error(page.rejection.message);
	items = page.page.items;
}, CLI_TEST_MS);

afterAll(async () => {
	await world?.dispose();
	home?.cleanup();
});

function historyOutcome(toolCallId: string): ToolOutcome | undefined {
	const item = items.find((entry) => entry.kind === "tool_result" && entry.toolCallId === toolCallId);
	return item?.kind === "tool_result" ? item.outcome : undefined;
}

describe("a call refused in words that are not the CLI's", () => {
	test("by another client's canUseTool reads denied live and in history", () => {
		expect(escapes).toEqual([]);
		expect(live.get(ids.client)).toBe("denied");
		expect(historyOutcome(ids.client)).toBe("denied");
	});

	test("by a PreToolUse hook reads denied live and in history, with the hook's words as its error", () => {
		expect(live.get(ids.hook)).toBe("denied");
		expect(historyOutcome(ids.hook)).toBe("denied");
		const item = items.find((entry) => entry.kind === "tool_result" && entry.toolCallId === ids.hook);
		expect(item?.kind === "tool_result" && item.result.error).toContain(HOOK_WORDS);
	});
});
