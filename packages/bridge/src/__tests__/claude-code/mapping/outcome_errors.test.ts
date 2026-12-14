/**
 * A `success` result with `is_error` (adapter README D8): its error text is the CLI's `errors` where it gave any, and a
 * turn whose calls auto mode refused unchecked is `completed` with a warning naming them (CLI 2.1.341, recorded in
 * `fixtures/frames/auto-mode-unchecked.jsonl`).
 */

import { describe, expect, test } from "bun:test";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { turnOutcome, uncheckedNotice } from "../../../backends/claude-code/mapping/outcome";
import { RunOutcome } from "../../../contract";
import { success } from "./frames";

const SAID =
	"Auto mode could not check some actions Claude tried, so they did not run: Bash. To run them, use another permission mode.";

/** A result with members its public type leaves out, as the CLI sends them. */
function onWire(base: SDKResultMessage, extra: object): SDKResultMessage {
	return JSON.parse(JSON.stringify({ ...base, ...extra }));
}

/** A turn whose Bash call auto mode refused without its safety check. */
function uncheckedResult(extra: Parameters<typeof success>[0] = {}): SDKResultMessage {
	return success({
		is_error: true,
		terminal_reason: "completed",
		result: "Done.",
		permission_denials: [
			{
				tool_name: "Bash",
				tool_use_id: "toolu_1",
				tool_input: { command: "git init repo", description: "Start a repository" },
				auto_mode_unchecked: "no_check_in_session",
			},
		],
		...extra,
	});
}

function outcome(result: SDKResultMessage): RunOutcome {
	const mapped = turnOutcome(result);
	expect(RunOutcome.safeParse(mapped).success).toBe(true);
	return mapped;
}

describe("a success with is_error", () => {
	test("its errors are its error text, never the model's reply", () => {
		const said = onWire(success({ is_error: true, terminal_reason: undefined, result: "Done." }), {
			errors: ["  ", "The turn could not be saved"],
		});
		expect(outcome(said)).toEqual({
			kind: "error",
			error: { code: "unknown", message: "The turn could not be saved" },
		});
		const none = onWire(success({ is_error: true, terminal_reason: undefined, result: "boom" }), { errors: [] });
		expect(outcome(none)).toEqual({ kind: "error", error: { code: "unknown", message: "boom" } });
	});

	test("calls auto mode refused unchecked leave the turn completed, and a warning names them in the CLI's words", () => {
		const refused = onWire(uncheckedResult(), { errors: [`${SAID} [auto_mode_unchecked]`] });
		expect(outcome(refused)).toEqual({ kind: "completed" });
		expect(uncheckedNotice(refused)).toEqual([{ type: "notice", level: "warning", text: SAID }]);
		const silent = uncheckedResult();
		expect(outcome(silent)).toEqual({ kind: "completed" });
		expect(uncheckedNotice(silent).map((notice) => notice.text)).toEqual([
			"Auto mode could not check some actions Claude tried, so they did not run. To run them, use another permission mode.",
		]);
		expect(uncheckedNotice(success({ is_error: false }))).toEqual([]);
	});

	test("an API failure is still an error with its own text, whatever auto mode refused", () => {
		const failed = onWire(
			uncheckedResult({ terminal_reason: "api_error", api_error_status: 529, result: "Overloaded" }),
			{ errors: [`${SAID} [auto_mode_unchecked]`] },
		);
		expect(outcome(failed)).toEqual({ kind: "error", error: { code: "server", message: "Overloaded" } });
		expect(uncheckedNotice(failed)).toEqual([{ type: "notice", level: "warning", text: SAID }]);
	});

	test("nobody_to_ask leaves the turn completed with the CLI's warning sentence", () => {
		const nobody = onWire(
			uncheckedResult({
				permission_denials: [
					{
						tool_name: "Bash",
						tool_use_id: "toolu_1",
						tool_input: { command: "git init repo" },
						auto_mode_unchecked: "nobody_to_ask",
					},
				],
			}),
			{ errors: [`${SAID} [auto_mode_unchecked]`] },
		);
		expect(outcome(nobody)).toEqual({ kind: "completed" });
		expect(uncheckedNotice(nobody)).toEqual([{ type: "notice", level: "warning", text: SAID }]);
	});
});
