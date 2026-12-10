/**
 * Permission asks through `canUseTool` (adapter README D15, D16), recorded as frame fixtures for the mapping:
 * a Write allowed and denied, an AskUserQuestion answered, a callback that throws, and a call in auto mode, whose
 * safety check never runs against the scripted endpoint, refused unchecked or asked (`askWhenAutoModeCannotCheck`).
 */

import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import type { CanUseTool, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ScriptedTurn } from "../../helpers/scripted-anthropic-server";
import { expectNoOrphans } from "./rig/orphans";
import { isIdle, type SpikeOptions, startSpike } from "./rig/session";

expectNoOrphans();

const CLI_TEST_MS = 30_000;
const WRITE_TURNS: ScriptedTurn[] = [
	{ toolCalls: [{ name: "Write", args: { file_path: "notes.txt", content: "hi\n" } }] },
	{ text: ["Done."] },
];
const QUESTION = "Which color?";
const ASK_TURNS = [
	{
		toolCalls: [
			{
				name: "AskUserQuestion",
				args: {
					questions: [
						{
							question: QUESTION,
							header: "Color",
							multiSelect: false,
							options: [
								{ label: "Red", description: "warm" },
								{ label: "Blue", description: "cool" },
							],
						},
					],
				},
			},
		],
	},
	{ text: ["Blue it is."] },
];

/** A call auto mode sends to its safety check, which makes no request of the network; it makes `repo` in the project. */
const GIT_INIT_TURNS: ScriptedTurn[] = [
	{ toolCalls: [{ name: "Bash", args: { command: "git init repo", description: "Start a repository" } }] },
	{ text: ["Done."] },
];

type Ask = { name: string; input: Record<string, unknown>; options: Omit<Parameters<CanUseTool>[2], "signal"> };
type Launch = Pick<SpikeOptions, "permissionMode"> & { askWhenAutoModeCannotCheck?: boolean };

function toolResultText(messages: readonly SDKMessage[]): string {
	const result = messages.find((m) => m.type === "user" && m.tool_use_result !== undefined);
	return JSON.stringify(result?.type === "user" ? result.message.content : null);
}

async function runAsk(
	turns: ScriptedTurn[],
	answer: CanUseTool,
	scenario: string | null,
	{ permissionMode, askWhenAutoModeCannotCheck }: Launch = { permissionMode: "default" },
) {
	const asks: Ask[] = [];
	const spike = startSpike({
		permissionMode,
		turns,
		options: {
			...(askWhenAutoModeCannotCheck !== undefined && { askWhenAutoModeCannotCheck }),
			canUseTool: async (name, input, options) => {
				const { signal: _signal, ...rest } = options;
				asks.push({ name, input, options: rest });
				return answer(name, input, options);
			},
		},
	});
	try {
		spike.send("go");
		await spike.waitFor((m) => m.type === "result");
		await spike.waitFor(isIdle, { after: spike.messages.findIndex((m) => m.type === "result") });
		if (scenario) spike.record(scenario);
		const files = readdirSync(spike.home.projectDir);
		return { asks, messages: [...spike.messages], files, wrote: files.includes("notes.txt") };
	} finally {
		await spike.close();
	}
}

describe("permission asks", () => {
	test(
		"allow: the Write runs; the ask carried a session setMode suggestion and the file name as description",
		async () => {
			const run = await runAsk(
				WRITE_TURNS,
				async (_name, input) => ({ behavior: "allow", updatedInput: input }),
				"permission-allow",
			);
			expect(run.asks).toHaveLength(1);
			expect(run.asks[0]?.options).toMatchObject({
				displayName: "Write",
				description: "notes.txt",
				suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
				toolUseID: expect.any(String),
				requestId: expect.any(String),
			});
			expect(run.wrote).toBe(true);
			const states = run.messages.flatMap((m) =>
				m.type === "system" && m.subtype === "session_state_changed" ? [m.state] : [],
			);
			expect(states).toEqual(["running", "requires_action", "running", "idle"]);
		},
		CLI_TEST_MS,
	);

	test(
		"deny: the model gets an error tool result with the message and the turn goes on",
		async () => {
			const run = await runAsk(
				WRITE_TURNS,
				async () => ({ behavior: "deny", message: "Not that file." }),
				"permission-deny",
			);
			expect(run.wrote).toBe(false);
			expect(toolResultText(run.messages)).toContain("Not that file.");
			expect(run.messages.find((m) => m.type === "result")).toMatchObject({
				subtype: "success",
				terminal_reason: "completed",
			});
		},
		CLI_TEST_MS,
	);

	test(
		"AskUserQuestion: reaches canUseTool with requiresUserInteraction; answers keyed by question text",
		async () => {
			const run = await runAsk(
				ASK_TURNS,
				async (_name, input) => ({ behavior: "allow", updatedInput: { ...input, answers: { [QUESTION]: "Blue" } } }),
				"ask-user-question",
			);
			expect(run.asks[0]).toMatchObject({ name: "AskUserQuestion", options: { requiresUserInteraction: true } });
			const result = run.messages.find((m) => m.type === "user" && m.tool_use_result !== undefined);
			expect(result?.type === "user" && result.tool_use_result).toMatchObject({ answers: { [QUESTION]: "Blue" } });
			expect(toolResultText(run.messages)).toContain("Blue");
		},
		CLI_TEST_MS,
	);

	test(
		"a canUseTool that throws is a denial carrying the error text; the CLI neither hangs nor exits",
		async () => {
			const run = await runAsk(
				WRITE_TURNS,
				async () => {
					throw new Error("callback exploded");
				},
				null,
			);
			expect(run.wrote).toBe(false);
			expect(toolResultText(run.messages)).toContain("Tool permission request failed: Error: callback exploded");
			expect(run.messages.find((m) => m.type === "result")).toMatchObject({ subtype: "success" });
		},
		CLI_TEST_MS,
	);
});

describe("auto mode with no safety check", () => {
	test(
		"refuses the call unasked: the turn ends a success with is_error, its reply as result, the call marked unchecked",
		async () => {
			const run = await runAsk(GIT_INIT_TURNS, async () => ({ behavior: "allow" }), "auto-mode-unchecked", {
				permissionMode: "auto",
			});
			expect(run.asks).toEqual([]);
			expect(run.files).not.toContain("repo");
			expect(run.messages.find((m) => m.type === "result")).toMatchObject({
				subtype: "success",
				is_error: true,
				terminal_reason: "completed",
				result: "Done.",
				permission_denials: [{ tool_name: "Bash", auto_mode_unchecked: "no_check_in_session" }],
				errors: [expect.stringContaining("so they did not run: Bash")],
			});
		},
		CLI_TEST_MS,
	);

	test(
		"askWhenAutoModeCannotCheck: the call reaches canUseTool marked autoModeUnchecked, offering no grant, and an allow runs it",
		async () => {
			const run = await runAsk(
				GIT_INIT_TURNS,
				async (_name, input) => ({ behavior: "allow", updatedInput: input }),
				"auto-mode-ask",
				{ permissionMode: "auto", askWhenAutoModeCannotCheck: true },
			);
			expect(run.asks).toHaveLength(1);
			expect(run.asks[0]?.options).toMatchObject({
				autoModeUnchecked: true,
				suppressAlwaysAllowRule: true,
				defaultToNo: true,
				requiresUserInteraction: true,
			});
			expect(run.asks[0]?.options.suggestions ?? []).toEqual([]);
			expect(run.files).toContain("repo");
			expect(run.messages.find((m) => m.type === "result")).toMatchObject({ is_error: false, permission_denials: [] });
		},
		CLI_TEST_MS,
	);
});
