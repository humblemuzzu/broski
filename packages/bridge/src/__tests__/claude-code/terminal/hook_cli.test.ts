/**
 * The installed hook, driven by the real CLI: its request, our answer, and what the CLI does with each (adapter README
 * D29). The CLI's `canUseTool` stands for the terminal's own prompt: the CLI shows it at once and the hook races it, so
 * a test that wants the hook to win leaves the prompt unanswered, and one that wants the terminal to win answers it.
 */

import { describe, expect, test } from "bun:test";
import { failureOutcome } from "../../../backends/claude-code/mapping/tool-outcome";
import { urlAllowedBy } from "../../../backends/claude-code/terminal/allowed-urls";
import { personAsk } from "../../../backends/claude-code/terminal/hook-person-asks";
import { humanDenial } from "../../../backends/claude-code/ui/denial";
import { expectNoOrphans } from "../spike/rig/orphans";
import { CLI_TEST_MS, QUESTION, run, TOKEN } from "./hook-cli-rig";

expectNoOrphans();

describe("the PermissionRequest hook the installer writes, in the real CLI", () => {
	test.concurrent(
		"an allow from the phone runs the tool and withdraws the terminal's prompt; the token came in a header",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }));
			expect(outcome.wrote).toBe(true);
			expect(outcome.promptWithdrawn).toBe(true);
			expect(outcome.promptAnswered).toBe(false);
			expect(outcome.authorization).toEqual([`Bearer ${TOKEN}`]);
			expect(outcome.asks).toEqual([
				expect.objectContaining({
					hook_event_name: "PermissionRequest",
					tool_name: "Write",
					tool_input: expect.objectContaining({ content: "hi\n" }),
					session_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
				}),
			]);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"AskUserQuestion answered from the phone: the CLI takes the answers in place of its own card",
		async () => {
			const context = { id: "i-1", runId: undefined, createdAt: 0, toolCallId: undefined };
			const outcome = await run(
				async (ask) =>
					personAsk(ask, context)?.decide({
						kind: "questions",
						answers: [{ questionId: "0", selected: ["Redis"] }],
					})?.decision,
				{ turns: QUESTION },
			);
			expect(outcome.asks).toEqual([expect.objectContaining({ tool_name: "AskUserQuestion" })]);
			expect(outcome.promptWithdrawn).toBe(true);
			expect(outcome.promptAnswered).toBe(false);
			expect(outcome.toolResult).toContain("Which store?");
			expect(outcome.toolResult).toContain("Redis");
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"an allow given after Bun's 10 s request idle timeout still reaches the CLI over the production listener",
		async () => {
			const outcome = await run(async (_ask, signal) => {
				await Bun.sleep(14_000);
				return signal.aborted ? undefined : { behavior: "allow" };
			});
			expect(outcome.requestDroppedAt).toBeUndefined();
			expect(outcome.hookRequests).toBe(1);
			expect(outcome.wrote).toBe(true);
			expect(outcome.promptAnswered).toBe(false);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a list whose port wildcard covers our URL lets the CLI call the hook, as allowed-urls.ts reads it",
		async () => {
			const pattern = "https://127.0.0.1:*/cc-terminal-hook";
			const outcome = await run(async () => ({ behavior: "allow" }), { pinned: [pattern] });
			expect(outcome.hookRequests).toBe(1);
			expect(outcome.wrote).toBe(true);
			expect(urlAllowedBy("https://127.0.0.1:2/cc-terminal-hook", pattern)).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"the bridge's own loopback certificate (platform.ts) is one the CLI calls the hook over",
		async () => {
			const outcome = await run(async () => ({ behavior: "allow" }), { bridgeCert: true });
			expect(outcome.hookRequests).toBe(1);
			expect(outcome.wrote).toBe(true);
			expect(outcome.promptAnswered).toBe(false);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a deny from the phone stops the tool and the model is told the reason",
		async () => {
			const message = humanDenial("not from my phone");
			const outcome = await run(async () => ({ behavior: "deny", message }));
			expect(outcome.wrote).toBe(false);
			expect(outcome.promptWithdrawn).toBe(true);
			const [block] = JSON.parse(outcome.toolResult);
			expect(failureOutcome(typeof block.content === "string" ? block.content : block.content[0].text)).toBe("denied");
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"a deny that interrupts ends the whole run, not just the tool",
		async () => {
			const outcome = await run(async () => ({ behavior: "deny", message: "stop", interrupt: true }));
			expect(outcome.wrote).toBe(false);
			expect(outcome.terminalReasons).toEqual([expect.stringMatching(/^aborted/)]);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"no decision leaves the tool to the terminal: its prompt stays up and its answer rules",
		async () => {
			const outcome = await run(async () => undefined, { terminal: { answersAfterMs: 400, behavior: "allow" } });
			expect(outcome.promptAnswered).toBe(true);
			expect(outcome.promptWithdrawn).toBe(false);
			expect(outcome.wrote).toBe(true);
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"an ask nobody answers is held while the terminal's person decides; the CLI leaves the request open after they do",
		async () => {
			const outcome = await run(
				(_ask, signal) =>
					new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
				{ terminal: { answersAfterMs: 1_500, behavior: "deny" } },
			);
			expect(outcome.promptAnswered).toBe(true);
			expect(outcome.wrote).toBe(false);
			expect(outcome.toolResult).toContain("the terminal said no");
			expect(
				outcome.requestDroppedAt,
				"the CLI does not drop the hook request when the terminal answers: only the transcript tells the bridge",
			).toBeUndefined();
		},
		CLI_TEST_MS,
	);

	test.concurrent(
		"the CLI's own hook timeout is the only end of an unanswered ask; the terminal's prompt is there throughout",
		async () => {
			const outcome = await run(
				(_ask, signal) =>
					new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
				{ timeoutSeconds: 2, terminal: { answersAfterMs: 3_500, behavior: "allow" } },
			);
			expect(outcome.hookRequests).toBe(1);
			expect(outcome.requestDroppedAt).toBeDefined();
			expect((outcome.requestDroppedAt ?? 0) - outcome.startedAt).toBeGreaterThanOrEqual(1_900);
			expect(outcome.promptShown).toBe(true);
			expect(outcome.promptWithdrawn).toBe(false);
			expect(outcome.wrote).toBe(true);
		},
		CLI_TEST_MS,
	);
});
