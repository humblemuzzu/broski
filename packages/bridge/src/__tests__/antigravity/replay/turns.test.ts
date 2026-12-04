/**
 * agy's recorded turns played to the production host (`host-rig.ts`): what the phone sees of agy's chunks, tool calls,
 * usage, title, settings and commands, and of a compaction; every stream held to the contract's stream rules, and
 * every record the host sends agy the one the bridge sent in the recording. What the model chose (its words, the
 * title, a tool's arguments, the token counts) is held to what agy wrote in the recording (`recorded.ts`), so the tests
 * pass on any recording of the scenarios.
 */

import { describe, expect, test } from "bun:test";
import { basename } from "node:path";
import type { AgentEvent } from "../../../contract";
import { eventually } from "../../helpers/workspace-rig";
import { OK_PROMPT } from "../live/runs";
import { updateOf } from "../live/wire-log";
import { hostedReplay, type Phone } from "./host-rig";
import { chunkText, fillOf, promptOf, promptUsage, settingOf, textArgument, titleOf, toolInput } from "./recorded";

const allow: Phone = { reply: () => ({ kind: "tool_permission", optionId: "allow", grantIds: [] }) };
const deny: Phone = { reply: () => ({ kind: "tool_permission", optionId: "deny", grantIds: [] }) };

function blocks(events: readonly AgentEvent[]): Array<{ kind: string; text: string; messageId: string }> {
	return events.flatMap((event) => {
		if (event.type !== "block_started") return [];
		const finished = events.find((other) => other.type === "block_finished" && other.blockId === event.blockId);
		const text = finished?.type === "block_finished" ? finished.text : "";
		return [{ kind: event.kind, text, messageId: event.messageId }];
	});
}

/** The text of the run's blocks of `kind`, run together. */
function shownText(events: readonly AgentEvent[], kind: "text" | "thinking"): string {
	return blocks(events)
		.filter((block) => block.kind === kind)
		.map((block) => block.text)
		.join("");
}

/** Each tool row as the phone sees it: how it started, the kinds of its updates, and how it finished. */
function tools(events: readonly AgentEvent[]) {
	return events.flatMap((event) => {
		if (event.type !== "tool_started") return [];
		const ofThis = (other: AgentEvent) => "toolCallId" in other && other.toolCallId === event.toolCallId;
		const updates = events.flatMap((other) =>
			other.type === "tool_updated" && ofThis(other) ? [other.update.kind] : [],
		);
		const end = events.find((other) => other.type === "tool_finished" && ofThis(other));
		const { name, title, input } = event;
		return [
			{
				name,
				title,
				input,
				updates,
				...(end?.type === "tool_finished" && { outcome: end.outcome, result: end.result }),
			},
		];
	});
}

describe("agy's recorded turns, on the bridge's host", () => {
	const answered = [
		{ scenario: "plain-turn", kinds: ["text"], attachments: [] },
		{ scenario: "thinking", kinds: ["thinking", "text"], attachments: [] },
		{
			scenario: "image-turn",
			kinds: ["text"],
			attachments: [{ kind: "image_ref", id: expect.any(String), mimeType: "image/png" }],
		},
	];

	for (const turn of answered) {
		test(`${turn.scenario}: agy's chunks are one message's blocks, with the settings, usage, title and commands agy sent`, async () => {
			const rig = await hostedReplay(turn.scenario);
			await rig.asRecorded();
			const { front } = rig;
			const events = rig.events();
			expect(events.filter((event) => event.type === "user_message")).toEqual([
				expect.objectContaining({ text: promptOf(front), attachments: turn.attachments }),
			]);
			const shown = blocks(events);
			expect(shown.map((block) => block.kind)).toEqual(turn.kinds);
			expect(shownText(events, "text")).toBe(chunkText(front, "agent_message_chunk"));
			expect(shownText(events, "thinking")).toBe(chunkText(front, "agent_thought_chunk"));
			expect(new Set(shown.map((block) => block.messageId)).size).toBe(1);
			const modelId = settingOf(front, "model");
			const thinking = settingOf(front, "thought_level");
			expect(events.filter((event) => event.type === "model_changed").at(-1)).toEqual({
				type: "model_changed",
				modelId,
				thinking,
			});
			const fill = fillOf(front);
			const { inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, totalTokens } = promptUsage(front);
			expect(totalTokens).toBe(inputTokens + outputTokens + cachedReadTokens);
			const snapshot = rig.host.snapshot();
			expect(snapshot).toMatchObject({
				modelId,
				thinking,
				modes: [{ axis: "mode", value: settingOf(front, "mode") }],
				usage: {
					contextTokens: fill.used,
					contextWindow: fill.size,
					cache: { confidence: "exact", cachedTokens: cachedReadTokens },
				},
				lastOutcome: { kind: "completed" },
			});
			expect(snapshot.usage?.cache?.promptTokens).toBe(inputTokens + cachedReadTokens);
			expect(rig.host.summary().title).toEqual({ text: titleOf(front), source: "generated" });
			expect(rig.commands.at(-1)).toContain("compact");
			expect(rig.host.commandList()?.map((command) => command.name)).toEqual(rig.commands.at(-1));
			expect(rig.catalog).toContainEqual({ type: "catalog_invalidated", scope: "commands" });
		});
	}

	test("a command agy ran shows its row, its output and the exit code agy sent; a denied one fails in agy's words", async () => {
		const ran = await hostedReplay("permission-allow", allow);
		await ran.asRecorded();
		const { inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, totalTokens } = promptUsage(ran.front);
		expect(cachedReadTokens).toBeGreaterThan(0);
		expect(totalTokens).toBe(inputTokens + outputTokens + cachedReadTokens);
		expect(ran.host.snapshot().usage?.cache).toMatchObject({
			cachedTokens: cachedReadTokens,
			promptTokens: inputTokens + cachedReadTokens,
		});
		const command = toolInput(ran.front, "run_command");
		expect(tools(ran.events())).toEqual([
			{
				name: "run_command",
				title: textArgument(command, "CommandLine"),
				input: command,
				updates: ["output_replaced"],
				outcome: "completed",
				result: {
					content: [{ kind: "text", text: expect.stringContaining("Command exited with code 0.") }],
					fileChanges: [],
					exitCode: 0,
				},
			},
		]);
		const refused = await hostedReplay("permission-deny", deny);
		await refused.asRecorded();
		const [denied] = tools(refused.events());
		expect(denied?.outcome).toBe("failed");
		const deniedCommand = textArgument(toolInput(refused.front, "run_command"), "CommandLine");
		expect(denied?.result?.error).toStartWith("permission check failed");
		expect(denied?.result?.error).toContain(`"${deniedCommand}"`);
		expect(denied?.result?.error).toContain("user denied permission");
		expect(denied?.result?.exitCode).toBeUndefined();
		expect(refused.host.snapshot().lastOutcome).toEqual({ kind: "completed" });
	});

	test("a file agy wrote and then edited is titled by its name, each call finishing with its diff", async () => {
		const rig = await hostedReplay("tool-edit-diff", allow);
		await rig.asRecorded();
		const written = toolInput(rig.front, "write_file");
		const edited = toolInput(rig.front, "edit_file");
		const path = textArgument(written, "Path");
		expect(textArgument(edited, "Path")).toBe(path);
		expect(tools(rig.events())).toEqual([
			{
				name: "write_file",
				title: basename(path),
				input: written,
				updates: ["file_changes"],
				outcome: "completed",
				result: {
					content: [],
					fileChanges: [
						{
							path,
							change: "added",
							diff: expect.stringContaining(`+${textArgument(written, "Content")}`),
							additions: 1,
							deletions: 0,
						},
					],
				},
			},
			{
				name: "edit_file",
				title: basename(path),
				input: edited,
				updates: ["file_changes"],
				outcome: "completed",
				result: {
					content: [],
					fileChanges: [
						{
							path,
							change: "modified",
							diff: expect.stringContaining(
								`-${textArgument(edited, "Target")}\n+${textArgument(edited, "Replacement")}`,
							),
							additions: 1,
							deletions: 1,
						},
					],
				},
			},
		]);
		expect(shownText(rig.events(), "text")).toBe(chunkText(rig.front, "agent_message_chunk"));
	});

	test("every recorded turn is in the host's history as the phone saw it live, after what a load replayed", async () => {
		const played = [
			{ scenario: "plain-turn" },
			{ scenario: "thinking" },
			{ scenario: "image-turn" },
			{ scenario: "tool-edit-diff", phone: allow },
			{ scenario: "permission-deny", phone: deny },
			{ scenario: "cancel-with-pending-ask" },
		];
		for (const { scenario, phone } of played) {
			const rig = await hostedReplay(scenario, phone);
			await rig.asRecorded();
			expect(rig.shown()).toHaveLength(1);
			expect(rig.host.transcript()).toEqual(rig.shown().flat());
		}
		const loaded = await hostedReplay("compact", { compacts: true });
		const replayed = loaded.host.transcript();
		expect(replayed.map((item) => item.kind)).toEqual(["user_message", "block"]);
		await loaded.asRecorded();
		expect(loaded.host.transcript()).toEqual([
			...replayed,
			{
				kind: "compaction",
				id: expect.any(String),
				at: expect.any(Number),
				trigger: "manual",
				tokensBefore: fillOf(loaded.front, "session/prompt").used,
			},
		]);
	});

	test("a second prompt while agy streams is refused busy, and agy is sent the first prompt alone", async () => {
		const rig = await hostedReplay("mid-turn-second-prompt");
		await rig.play((frame) => updateOf(frame)?.sessionUpdate === "agent_message_chunk");
		expect(rig.events().filter((event) => event.type === "block_delta")).toHaveLength(1);
		const second = rig.host.prompt({
			clientRequestId: crypto.randomUUID(),
			mode: "start",
			text: OK_PROMPT,
			attachments: [],
		});
		expect(second).toMatchObject({ status: "rejected", rejection: { code: "busy" } });
		await rig.asRecorded();
		expect(blocks(rig.events()).map((block) => block.text)).toEqual([chunkText(rig.front, "agent_message_chunk")]);
		expect(rig.host.snapshot().lastOutcome).toEqual({ kind: "completed" });
	});

	test("a prompt sent as agy has just loaded the session waits for agy to settle the load, then goes as recorded", async () => {
		const quietMs = 150;
		const rig = await hostedReplay("compact", { compacts: true }, { quietMs, longestMs: 5_000 });
		const frames = rig.front.frames;
		const prompt = frames.findIndex((frame) => frame.from === "client" && frame.message.method === "session/prompt");
		await rig.play((frame) => frame === frames[prompt - 1]);
		expect(rig.unmatched()).toEqual([]);
		const started = performance.now();
		expect(rig.host.compact(undefined)).toEqual({ status: "accepted" });
		expect(rig.events().at(-1)).toEqual({ type: "compaction_started", trigger: "manual" });
		await Bun.sleep(0);
		expect(rig.unmatched()).toEqual([]);
		const { id: _recordedId, ...sent } = frames[prompt]?.message ?? {};
		await eventually(() => rig.unmatched()[0], "the held prompt to go", 2_000);
		expect(performance.now() - started).toBeGreaterThanOrEqual(quietMs - 5);
		expect(rig.unmatched()).toEqual([{ ...sent, id: expect.any(Number) }]);
		await rig.asRecorded();
		expect(rig.events().at(-1)).toMatchObject({ type: "compaction_finished", outcome: { kind: "completed" } });
	});

	test("the phone's compaction of a loaded session is agy's /compact turn, shown as a compaction from the fill before it", async () => {
		const rig = await hostedReplay("compact", { compacts: true });
		await rig.asRecorded();
		const events = rig.events();
		expect(events.map((event) => event.type).filter((type) => type !== "usage_updated")).toEqual([
			"model_changed",
			"compaction_started",
			"compaction_finished",
		]);
		expect(events[0]?.type).toBe("usage_updated");
		expect(events.at(-1)).toEqual({
			type: "compaction_finished",
			outcome: { kind: "completed", tokensBefore: fillOf(rig.front, "session/prompt").used },
		});
		expect(rig.host.summary().title).toEqual({ text: titleOf(rig.front), source: "generated" });
		expect(rig.host.snapshot().compaction).toBeUndefined();
	});
});
